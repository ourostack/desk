"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { removeWithRetry } = require("../plugins/desk/mcp/src/util/remove-retry.js");
const { readProcessStartSync } = require("../plugins/desk/mcp/src/readiness/process-start.js");

const marker = ".skill-eval-runner.json";

function validStart(start) {
  if (typeof start !== "string") return false;
  if (process.platform === "linux") return /^linux:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:\d+$/u.test(start);
  if (process.platform === "darwin") return /^darwin:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/u.test(start);
  return false;
}

function processStart(pid) {
  const start = readProcessStartSync(pid);
  return validStart(start) ? start : null;
}

function markScratch(directory, isolated) {
  const start = processStart(process.pid);
  if (start === null) return;
  const pending = path.join(directory, `${marker}.tmp`);
  let published = false;
  try {
    fs.writeFileSync(pending, JSON.stringify({ pid: process.pid, start, isolated }), { flag: "wx", mode: 0o600 });
    if (isolated && process.platform === "darwin" && require("node:child_process").spawnSync("/bin/chmod", ["-N", pending]).status !== 0) return;
    fs.renameSync(pending, path.join(directory, marker));
    published = true;
  } finally {
    if (!published) try { fs.unlinkSync(pending); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function contains(directory, target) {
  const relative = path.relative(directory, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

// Only complete, owned records are eligible. An unreadable identity or a permission refusal is not evidence of death.
async function removeAbandoned(root, { stop, removeIsolated, keep = null, startOf = processStart, kill = process.kill } = {}) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("skill-eval-")) continue;
    const directory = path.join(root, entry.name);
    try {
      const folder = fs.lstatSync(directory);
      const file = fs.lstatSync(path.join(directory, marker));
      if (!folder.isDirectory() || !file.isFile() || folder.uid !== process.getuid() || file.uid !== process.getuid()) continue;
      if (keep !== null && contains(fs.realpathSync(directory), fs.realpathSync(keep))) continue;
      const record = JSON.parse(fs.readFileSync(path.join(directory, marker), "utf8"));
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || !validStart(record.start) || typeof record.isolated !== "boolean") continue;
      let dead = false;
      try {
        kill(record.pid, 0);
        const start = startOf(record.pid);
        dead = validStart(start) && start !== record.start;
      } catch (error) {
        dead = error.code === "ESRCH";
      }
      if (!dead) continue;
      await stop(directory, record.isolated);
      const current = fs.lstatSync(directory);
      if (current.dev !== folder.dev || current.ino !== folder.ino) continue;
      if (record.isolated) removeIsolated(directory);
      else suiteScratch(directory).removeSuite();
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
  function removeRemaining(directory, options) {
    for (const child of deferred) {
      fs.rmSync(child, options);
      deferred.delete(child);
    }
    fs.rmSync(directory, options);
  }
  function removeSuite() {
    // One retry budget for the entire suite, not a fresh budget at every level of a recursive fs.rm.
    try {
      removeWithRetry(root, { recursive: true, force: true, remove: removeRemaining });
    } catch (error) {
      // A final filesystem refusal leaves scratch in the temp folder, not a failed evaluation.
      if (!error.syscall) throw error;
    }
  }
  return { removeCase, removeSuite };
}

module.exports = { markScratch, removeAbandoned, suiteScratch };
