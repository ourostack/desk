"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { removeWithRetry } = require("../plugins/desk/mcp/src/util/remove-retry.js");
const { readProcessStartSync, runForTextSync, windowsPowerShellPath } = require("../plugins/desk/mcp/src/readiness/process-start.js");

const marker = ".skill-eval-runner.json";
const removing = ".removing";
const maxRecordBytes = 4096;

const knownStart = /^(?:linux:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:\d+|darwin:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z|win32:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/u;

function validStart(start) {
  return typeof start === "string" && knownStart.test(start);
}

function processStart(pid) {
  const start = readProcessStartSync(pid);
  return validStart(start) ? start : null;
}

function markScratch(directory, isolated) {
  const start = processStart(process.pid);
  if (start === null) return;
  const pending = path.join(directory, `${marker}.tmp`);
  try {
    fs.writeFileSync(pending, JSON.stringify({ pid: process.pid, start, isolated }), { flag: "wx", mode: 0o600 });
    /* istanbul ignore next -- macOS only: the macOS checks job runs the walls. */
    if (isolated && process.platform === "darwin" && require("node:child_process").spawnSync("/bin/chmod", ["-N", pending]).status !== 0) return fs.unlinkSync(pending);
    fs.renameSync(pending, path.join(directory, marker));
  } catch (error) {
    fs.rmSync(pending, { force: true });
    throw error;
  }
}

/** A temp folder for this process alone. It goes when the process ends, or at a later run's start if the process was stopped. */
function processScratch(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.once("exit", () => removeMarked(directory, { recursive: true, force: true }));
  markScratch(directory, false);
  return directory;
}

function contains(directory, target) {
  const relative = path.relative(directory, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/** Everything in a scratch folder but its owner record. */
function contents(directory) {
  return fs.readdirSync(directory).filter((name) => name !== marker).map((name) => path.join(directory, name));
}

// The owner record goes last, so a removal stopped partway leaves a folder the next run still recognises. Deleting the record and then
// the empty folder can be stopped between the two, so by then the folder has a name that says it only needs an rmdir.
function removeMarked(directory, options, mayRemove = () => true) {
  const emptied = `${directory}${removing}`;
  if (!fs.existsSync(directory) && fs.existsSync(emptied)) {
    if (mayRemove(emptied)) fs.rmSync(emptied, options);
    return;
  }
  if (!mayRemove(directory)) return;
  if (!fs.existsSync(path.join(directory, marker))) return fs.rmSync(directory, options);
  for (const entry of contents(directory)) fs.rmSync(entry, options);
  fs.renameSync(directory, emptied);
  fs.unlinkSync(path.join(emptied, marker));
  fs.rmdirSync(emptied);
}

function removeEmptied(directory) {
  if (!directory.endsWith(removing)) return false;
  try {
    fs.rmdirSync(directory);
    return true;
  } catch {
    return false;
  }
}

function ownedScratch(directory, folder, file) {
  if (process.platform !== "win32") {
    const uid = BigInt(process.getuid());
    return folder.uid === uid && file.uid === uid;
  }
  /* istanbul ignore next -- Windows ownership is exercised by the Windows suite. */
  {
    const literal = (value) => `'${value.replaceAll("'", "''")}'`;
    const script = `$ErrorActionPreference = 'Stop'
      $self = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $folder = [IO.Directory]::GetAccessControl(${literal(directory)}, 'Owner').GetOwner([Security.Principal.SecurityIdentifier])
      $file = [IO.File]::GetAccessControl(${literal(path.join(directory, marker))}, 'Owner').GetOwner([Security.Principal.SecurityIdentifier])
      if ($folder -eq $self -and $file -eq $self) { 'owned' }`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const result = runForTextSync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { timeout: 30_000, env: process.env });
    return result?.trim() === "owned";
  }
}

function windowsRecordRetry() {
  let retries = 0;
  return async (operation) => {
    for (;;) {
      try {
        return operation();
      } catch (error) {
        if (error.code !== "EBUSY" || retries >= 2) throw error;
        retries += 1;
        await new Promise((resolve) => setTimeout(resolve, 100 * retries));
      }
    }
  };
}

function sameEntry(a, b) {
  return a !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function sameRecord(a, b) {
  return sameEntry(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Some Windows builds report dev 0 for a stat by name but the real volume for a stat of an open handle.
function sameOpenRecord(open, named) {
  const volume = open.dev === named.dev || open.dev === 0n || named.dev === 0n;
  return volume && open.ino === named.ino && open.size === named.size && open.mtimeNs === named.mtimeNs && open.ctimeNs === named.ctimeNs;
}

function scratchEntry(target) {
  return fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
}

function readWindowsRecord(fd) {
  // Published records are small. Require EOF instead of accepting the prefix of an oversized or growing record.
  const bytes = Buffer.allocUnsafe(maxRecordBytes + 1);
  let offset = 0;
  // A byte-range lock can interrupt a read after some bytes. Each attempt starts at offset zero on the same record.
  while (offset < bytes.length) {
    const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (count === 0) return bytes.toString("utf8", 0, offset);
    offset += count;
  }
  return null;
}

async function readOwnedRecord(directory, keep) {
  const recordPath = path.join(directory, marker);
  const folder = scratchEntry(directory);
  const file = scratchEntry(recordPath);
  if (!folder?.isDirectory() || !file?.isFile()) return null;
  const retry = process.platform === "win32" ? windowsRecordRetry() : null;
  const stillNamed = () => sameRecord(scratchEntry(recordPath), file) && sameEntry(scratchEntry(directory), folder);
  // Read only after checking ownership of the folder and the open record.
  const fd = retry === null ? null : await retry(() => fs.openSync(recordPath, "r"));
  try {
    if (!ownedScratch(directory, folder, file)) return null;
    if (fd !== null && (!sameOpenRecord(fs.fstatSync(fd, { bigint: true }), file) || !stillNamed())) return null;
    if (keep !== null && contains(fs.realpathSync(directory), fs.realpathSync(keep))) return null;
    const text = fd === null ? fs.readFileSync(recordPath, "utf8") : await retry(() => readWindowsRecord(fd));
    if (text === null) return null;
    if (fd !== null && !stillNamed()) return null;
    return { folder, file, record: JSON.parse(text) };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// Only complete, owned records are eligible. An unreadable identity or a permission refusal is not evidence of death.
async function removeAbandoned(root, { stop, removeIsolated, keep = null, startOf = processStart, kill = process.kill } = {}) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("skill-eval-")) continue;
    const directory = path.join(root, entry.name);
    if (removeEmptied(directory)) continue;
    try {
      const owned = await readOwnedRecord(directory, keep);
      if (owned === null) continue;
      const { folder, file, record } = owned;
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || !validStart(record.start) || typeof record.isolated !== "boolean") continue;
      let dead = false;
      try {
        kill(record.pid, 0);
        const start = startOf(record.pid);
        // Only identities from the same operating system can show a reused pid.
        dead = validStart(start) && start.split(":", 1)[0] === record.start.split(":", 1)[0] && start !== record.start;
      } catch (error) {
        dead = error.code === "ESRCH";
      }
      if (!dead) continue;
      const mayRemove = (target) => {
        if (!sameEntry(scratchEntry(target), folder)) return false;
        const current = scratchEntry(path.join(target, marker));
        return sameRecord(current, file) || (target !== directory && current === undefined && fs.readdirSync(target).length === 0);
      };
      if (!mayRemove(directory)) continue;
      await stop(directory, record.isolated);
      if (record.isolated) {
        if (mayRemove(directory)) removeIsolated(directory);
      } else {
        suiteScratch(directory).removeSuite(mayRemove);
      }
    } catch (error) {
      if (!error.syscall && !(error instanceof SyntaxError)) throw error;
    }
  }
}

// Remove cases promptly, but never spend another case's runtime budget waiting out a busy file.
function suiteScratch(root) {
  const deferred = new Set();
  function removeCase(directory) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      if (!error.syscall) throw error;
      deferred.add(directory);
    }
  }
  function removeRemaining(directory, options, mayRemove) {
    for (const child of deferred) {
      fs.rmSync(child, options);
      deferred.delete(child);
    }
    removeMarked(directory, options, mayRemove);
  }
  function removeSuite(mayRemove) {
    // One retry budget for the entire suite, not a fresh budget at every level of a recursive fs.rm.
    try {
      removeWithRetry(root, { recursive: true, force: true, remove: (directory, options) => removeRemaining(directory, options, mayRemove) });
    } catch (error) {
      // A final filesystem refusal leaves scratch in the temp folder, not a failed evaluation.
      if (!error.syscall) throw error;
    }
  }
  return { removeCase, removeSuite };
}

module.exports = { contents, markScratch, processScratch, removeAbandoned, removeMarked, suiteScratch };
