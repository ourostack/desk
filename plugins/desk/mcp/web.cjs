// Desk's browser: the desk-web MCP server.
//
// browser_context opens one of two browsers and closes it again:
//   fresh  an empty throwaway profile in a private temp folder;
//   mine   a private copy of the person's own Edge (or Chrome) profile, so their sign-ins work.
// Each runs headless with its own user-data folder. Fresh uses the legacy CLI; mine uses
// the owned native producer in web-auth.cjs. Both use playwright-core over a pipe, not a debugging
// port. So by itself Desk never focuses a window, never attaches to, closes or changes the person's running
// browser, and never touches another agent's browser. Closing a context ends its own processes and deletes its folder.
//
// browser_command runs a legacy fresh command or a validated, protected native mine command.
//
// playwright-core is installed with npm into Desk's state folder on the first open.

"use strict";

var childProcess = require("child_process");
var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var browserDiscovery = require("./web-browser-discovery.cjs");
var launch = require("./web-launch.cjs");
var authBrowser = require("./web-auth.cjs");

var PLAYWRIGHT_VERSION = "1.63.0";
var BROWSER_TOOL_NAMES = ["browser_context", "browser_command"];
var unknownToolMessage = require("./src/tool-refusal.cjs").unknownToolMessage;
var ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
var PREFIX = "desk-browser-";
var PROFILE_POLICY = 1;
var AUTH_PROFILE_POLICY = 2;
var safeErrors = new WeakMap();
var INTERNAL_FAILURE = Object.freeze({
  message: "Call the browser tool again: Desk's browser hit an unexpected problem: BROWSER_INTERNAL_FAILURE.",
  code: "browser_internal_failure"
});
// Each context folder is its own Playwright CLI workspace, so one fixed session name per folder is enough.
var SESSION = "desk";
// Playwright commands that reach past this context's own browser: what each does, and what an agent may want instead.
var REACHES = {
  "kill-all": "kill-all stops every Playwright browser on this machine, including ones other sessions are using. To stop only this one, use browser_context action \"close\".",
  attach: "attach connects this context to a browser that is already running, which may be another session's or the person's own, and later commands act on it. For a browser of your own, use browser_context action \"open\".",
  "open --profile": "open --profile starts a browser on that profile folder itself, not on a copy, so it can change a profile another browser is using. For a copy of the person's sign-ins, use browser_context action \"open\" with browser \"mine\"."
};
// Options the Playwright CLI takes no value for, beside the ones its own help.json lists (program.js adds these).
var CLI_SWITCHES = ["all", "g", "help", "json", "raw", "version"];
// How long a note given before an open counts as read: every chat on this server shares it.
var OPEN_NOTE_MS = 600000;
// Keep authorized sessions in Cookies and Local Storage, not saved passwords in Login Data.
var PASSWORD_STORE = /^Login Data(?:$|[ .-])/i;
// Parts of a profile that are large caches, belong to extensions, or would reopen the person's own tabs.
var SKIP = ["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "GrShaderCache", "ShaderCache", "CacheStorage",
  "ScriptCache", "Extensions", "Extension Scripts", "Extension State", "Extension Rules", "Local Extension Settings",
  "Sync Extension Settings", "File System", "Shared Dictionary", "IndexedDB", "WebStorage", "load_statistics.db",
  "WebAssistDatabase", "Sessions", "Current Session", "Current Tabs", "Last Session", "Last Tabs"];
var BROWSERS = { msedge: { name: "Microsoft Edge", short: "Edge" }, chrome: { name: "Google Chrome", short: "Chrome" } };

function plain(message, code) {
  var error = Object.assign(new Error(message), { plain: true });
  safeErrors.set(error, Object.freeze({ message: message, code: code || "browser_failure" }));
  return error;
}

function safeErrorData(error) {
  if (!error || typeof error !== "object") return undefined;
  return safeErrors.get(error) || authBrowser.safeFailure(error);
}

function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (error) {
    return false;
  }
}

// Desk's state folder for the browser: $DESK_BROWSER_STATE_DIR, else $XDG_STATE_HOME/ouroboros-skills/desk/browser, else ~/.local/state/ouroboros-skills/desk/browser.
function stateDir(env, homeDir) {
  if (env.DESK_BROWSER_STATE_DIR) return env.DESK_BROWSER_STATE_DIR;
  return path.join(env.XDG_STATE_HOME || path.join(homeDir, ".local", "state"), "ouroboros-skills", "desk", "browser");
}

// Screenshots the agent asked for are kept here, one folder per Desk process, outside every context folder, so closing a context keeps them.
// Folders older than a week are removed when a later Desk process starts.
var EVIDENCE_ID = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-\d+$/;
var EVIDENCE_DAYS = 7;
var PICTURE = /\.(?:png|jpe?g)$/i;

function evidenceDir(s) {
  return path.join(s.stateRoot, "evidence", s.evidenceId);
}

function pruneEvidence(s) {
  var root = path.join(s.stateRoot, "evidence");
  if (!fs.existsSync(root)) return;
  fs.readdirSync(root).forEach(function (name) {
    if (!EVIDENCE_ID.test(name) || name === s.evidenceId) return;
    var folder = path.join(root, name);
    if (Date.now() - fs.statSync(folder).mtimeMs > EVIDENCE_DAYS * 86400000) removeDir(folder);
  });
}

// The picture files directly in a folder, by name.
function pictures(folder) {
  return fs.readdirSync(folder).filter(function (name) { return PICTURE.test(name); });
}

// The npm that ships with a Node install: lib/node_modules/npm next to bin/node on macOS and Linux, node_modules\npm beside node.exe on Windows. Both the path as found and its real path are tried, because a version manager or Homebrew may link node from elsewhere.
function npmCli(node, platform, fileExists) {
  var real = node;
  try {
    real = fs.realpathSync(node);
  } catch (error) {
    // keep the path as given
  }
  var candidates = [node, real].map(function (file) {
    return platform === "win32"
      ? path.win32.join(path.win32.dirname(file), "node_modules", "npm", "bin", "npm-cli.js")
      : path.join(path.dirname(file), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  });
  return browserDiscovery.firstExisting(candidates, fileExists);
}

// Where each browser keeps its profiles.
function profileRoot(channel, platform, env, homeDir) {
  var chrome = channel === "chrome";
  if (platform === "win32") {
    var local = env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local");
    return chrome ? path.win32.join(local, "Google", "Chrome", "User Data") : path.win32.join(local, "Microsoft", "Edge", "User Data");
  }
  if (platform === "darwin") return path.join(homeDir, "Library", "Application Support", chrome ? "Google/Chrome" : "Microsoft Edge");
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), chrome ? "google-chrome" : "microsoft-edge");
}

var DEFAULT_IDLE_MS = 300000;

// How long an open browser may sit unused before it is closed: DESK_WEB_IDLE_MS, 0 for never. A headless Edge holds 100-350 MB.
function idleMs(env, given) {
  var text = given !== undefined ? given : env.DESK_WEB_IDLE_MS;
  if (text === undefined || String(text).trim() === "") return DEFAULT_IDLE_MS;
  var value = Number(text);
  return isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_IDLE_MS;
}

function settings(o) {
  var env = o.env || process.env;
  var homeDir = o.homeDir || os.homedir();
  var platform = o.platform || process.platform;
  var fileExists = o.exists || exists;
  var node = o.node || process.execPath;
  return {
    env: env, homeDir: homeDir, platform: platform, fileExists: fileExists, node: node,
    npmCli: o.npmCli === undefined ? npmCli(node, platform, fileExists) : o.npmCli,
    tmpDir: o.tmpDir || os.tmpdir(),
    pluginRoot: o.pluginRoot || path.resolve(__dirname, ".."),
    stateRoot: stateDir(env, homeDir),
    profileRoots: o.profileRoots || {},
    installMs: o.installMs || 180000,
    openMs: o.openMs || 120000,
    firstOpenMs: o.firstOpenMs || 90000,
    retryMinMs: o.retryMinMs || 30000,
    commandMs: o.commandMs || 120000,
    // What ["open-app"] hands a held app link to.
    opener: { platform: platform, env: env, spawn: o.openerSpawn || childProcess.spawn, waitMs: o.openerWaitMs || 5000 },
    authDriver: o.authDriver,
    windowsIdentityReader: o.windowsIdentityReader || function () { return readWindowsIdentity(env); },
    runtimeStateReader: o.runtimeStateReader || function () {
      return { execArgv: process.execArgv, inspectorActive: Boolean(require("node:inspector").url()) };
    },
    contexts: {},
    idleClosed: {},
    // Kinds of browser whose opening was held to say something first.
    openNoted: {},
    aliases: {},
    idleMs: idleMs(env, o.idleMs),
    evidenceId: new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid,
    exitWaitMs: o.exitWaitMs || 5000,
    killGraceMs: o.killGraceMs || 2000,
    closeMs: o.closeMs || 40000,
    recordMs: o.recordMs || 15000,
    processTable: o.processTable || function () {
      return readProcessTable(platform, env);
    }
  };
}

// The installed browser to drive: Edge first, then Chrome. For mine, only one whose profile folder exists.
function chooseBrowser(s, mine) {
  var channels = ["msedge", "chrome"];
  for (var i = 0; i < channels.length; i++) {
    var channel = channels[i];
    var selected = browserDiscovery.channelBrowserSelection(channel, s.platform, s.env, s.fileExists);
    if (!selected.executablePath) continue;
    var root = s.profileRoots[channel] || profileRoot(channel, s.platform, s.env, s.homeDir);
    if (mine) {
      try {
        if (!fs.statSync(path.join(root, "Local State")).isFile()) continue;
      } catch (error) {
        if (permissionDenied(error)) throw copyPermissionError(BROWSERS[channel].name);
        continue;
      }
    }
    return { channel: channel, executablePath: selected.executablePath, profileRoot: root };
  }
  if (mine) throw plain("Desk could not find your own Edge or Chrome profile on this computer. Use a fresh browser instead (browser: \"fresh\").");
  throw plain("Desk needs Microsoft Edge or Google Chrome to open a browser, and found neither. Install one, then try again.");
}

function sanitizeNativeCode(error) {
  var code = error && typeof error.code === "string" ? error.code : "";
  return /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : "UNKNOWN";
}

var COPY_FAILURES = {
  policy_violation: "is not a regular file or folder",
  identity_mismatch: "kept changing while Desk copied it",
  concurrent_write: "kept changing while Desk copied it",
  filesystem_error: "gave a read error"
};

function copyPolicyError(diagnostic) {
  var what = diagnostic.nativeCode === "PASSWORD_STORE" ? "is a link to a saved-password file, which Desk leaves out" : COPY_FAILURES[diagnostic.category];
  var detail = diagnostic.role + " / " + diagnostic.stage + " / " + diagnostic.category + " / " + diagnostic.nativeCode;
  var message = `COPY_SOURCE_POLICY: A profile file or folder this browser needs ${what}: diagnostic ${detail}. No authenticated copy was opened.`;
  var error = Object.assign(new Error(message), { plain: true });
  safeErrors.set(error, Object.freeze({
    message: message,
    code: "COPY_SOURCE_POLICY",
    diagnostic: Object.freeze({
      role: diagnostic.role,
      stage: diagnostic.stage,
      category: diagnostic.category,
      nativeCode: diagnostic.nativeCode
    })
  }));
  return error;
}

function permissionDenied(error) {
  return !!error && (error.code === "EPERM" || error.code === "EACCES");
}

function copyPermissionError(app) {
  return plain("COPY_SOURCE_PERMISSION: The operating system blocked reading your " + (app || "browser") + " profile" +
    ". The access refusal does not identify the exact permission or policy responsible." +
    (process.platform === "darwin" ? " The operator or administrator can review the host app's file-access settings in System Settings > Privacy & Security; Full Disk Access may be relevant, but is not a guaranteed fix." :
      " The operator or administrator can review the host process's profile-folder access and system policy.") +
    " Desk cannot grant OS access. Retry only after an authorized repair; do not switch identity or transport, or control the person's browser or desktop as a fallback." +
    " No authenticated copy was opened.", "COPY_SOURCE_PERMISSION");
}

function copyDestinationError() {
  return plain("COPY_DESTINATION_FAILED: The private profile destination could not be written completely. No authenticated copy was opened.", "COPY_DESTINATION_FAILED");
}

// Whether the file system gave a number that says which file this is.
function identified(stat) {
  return typeof stat.ino === "bigint" && stat.ino > 0n && typeof stat.dev === "bigint" && stat.dev >= 0n;
}

function sameFile(a, b) {
  return !identified(a) || !identified(b) || (a.dev === b.dev && a.ino === b.ino);
}

function sourceError(error, role, stage) {
  if (safeErrors.has(error)) return error;
  var failure = copyPolicyError({ role: role, stage: stage, category: "filesystem_error", nativeCode: sanitizeNativeCode(error) });
  if (permissionDenied(error)) failure.permissionDenied = true;
  if (error && error.code === "ENOENT") failure.concurrentWrite = failure.missing = true;
  if (error && error.code === "EBUSY" && stage === "open") failure.locked = true;
  return failure;
}

// The real path of a profile file or folder, with where a link leads added to `seen`. Null when it leads to a saved-password
// file: those are left out by name, and a link must not bring one in under another name.
function followLink(file, role, label, seen) {
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) return file;
    var real = fs.realpathSync(file);
    var store = PASSWORD_STORE.test(path.basename(real));
    seen.links[label] = label + " is a link to " + real + (store ? ", a saved-password file, so Desk left it out" : "");
    return store ? null : real;
  } catch (error) {
    throw sourceError(error, role, "lstat");
  }
}

// `seen` is given for the files a signed-in copy needs: other names (hard links) and an unusable file number are recorded there.
// Without it, such a file is refused, and the caller leaves it out.
function readProfileFile(file, role, label, seen) {
  var fd;
  var bytes;
  function changed(category, nativeCode) {
    return Object.assign(copyPolicyError({ role: role, stage: "fstat", category: category, nativeCode: nativeCode }), { concurrentWrite: true });
  }
  var stage = "lstat";
  try {
    var before = fs.lstatSync(file, { bigint: true });
    if (!before.isFile() || (!seen && (before.nlink !== 1n || !identified(before)))) {
      throw copyPolicyError({ role: role, stage: "lstat", category: "policy_violation", nativeCode: "NOT_REGULAR_FILE" });
    }
    stage = "open";
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    stage = "fstat";
    var opened = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(before, opened)) throw changed("identity_mismatch", "IDENTITY_CHANGED");
    stage = "read";
    bytes = fs.readFileSync(fd);
    stage = "fstat";
    var after = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(opened, after) || !sameFile(after, fs.lstatSync(file, { bigint: true }))) {
      throw changed("identity_mismatch", "IDENTITY_CHANGED");
    }
    if (opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) {
      throw changed("concurrent_write", "CONCURRENT_WRITE");
    }
    if (seen && after.nlink > 1n) seen.links[label] = (seen.links[label] ? seen.links[label] + "; that file" : label) + " is a hard link, one file with " + after.nlink + " names, and the file system does not say where the others are";
    if (seen && !(identified(before) && identified(opened) && identified(after))) seen.unchecked[label] = true;
    return bytes;
  } catch (error) {
    if (bytes) bytes.fill(0);
    throw sourceError(error, role, stage);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (error) {
        if (bytes) bytes.fill(0);
        throw copyPolicyError({ role: role, stage: "close", category: "filesystem_error", nativeCode: sanitizeNativeCode(error) });
      }
    }
  }
}

// Lists the encrypted cookies in a copied cookie file that the opened browser should still have: not expired, not kept only
// for one browser session, not partitioned by site. Null when the file is not a cookie database this Node can open.
// Desk never decrypts them. That needs the browser's keychain key, and asking macOS for it can put a password box on a
// screen nobody is at. The copied browser reads its own key without asking, so carriedCookies() checks what it loaded.
function encryptedCookies(file) {
  try {
    // Discard any copied -shm index so SQLite rebuilds it cleanly from the copied Cookies and Cookies-wal bytes.
    fs.rmSync(file + "-shm", { force: true });
    var db = new (require("node:sqlite").DatabaseSync)(file);
    try {
      var columns = db.prepare("SELECT name FROM pragma_table_info('cookies')").all().map(function (column) { return column.name; });
      var keep = ["length(encrypted_value) > 0"];
      // expires_utc counts microseconds from 1601.
      if (columns.indexOf("expires_utc") >= 0) keep.push("expires_utc > (unixepoch() + 11644473600) * 1000000");
      if (columns.indexOf("top_frame_site_key") >= 0) keep.push("top_frame_site_key = ''");
      return db.prepare("SELECT host_key AS domain, name FROM cookies WHERE " + keep.join(" AND ")).all();
    } finally {
      db.close();
    }
  } catch (error) {
    return null;
  }
}

// How many of the copied encrypted cookies the opened browser did not load; undefined when it loaded them all.
async function carriedCookies(context, expected) {
  if (!expected) return undefined;
  var loaded = new Set((await context.cookies()).map(function (cookie) { return cookie.domain + "\n" + cookie.name; }));
  var missing = expected.filter(function (cookie) { return !loaded.has(cookie.domain + "\n" + cookie.name); }).length;
  return missing ? { encrypted: expected.length, unreadable: missing } : undefined;
}

var COOKIE_GROUP_SUFFIXES = ["", "-wal", "-shm", "-journal"];
var COOKIE_GROUP_FILE = /^(?:Network\/)?Cookies(?:-(?:wal|shm|journal))?$/;

function cookieGroupStamp(dir, base) {
  return COOKIE_GROUP_SUFFIXES.map(function (suffix) {
    try {
      var st = fs.statSync(path.join(dir, base + suffix), { bigint: true });
      return suffix + ":" + st.dev + ":" + st.ino + ":" + st.size + ":" + st.mtimeNs;
    } catch (error) {
      return suffix + ":missing";
    }
  }).join("|");
}

function copyProfileFile(src, dst, app, role, label, seen) {
  var bytes;
  try { bytes = readProfileFile(src, role, label, seen); } catch (error) {
    if (!seen) return false;
    if (error.permissionDenied) throw copyPermissionError(app);
    throw error;
  }
  try { fs.writeFileSync(dst, bytes, { mode: 384 }); }
  catch (error) { throw copyDestinationError(); }
  finally { bytes.fill(0); }
  return true;
}

// Copies Cookies and its SQLite companion files (-wal, -shm, -journal) as one coherent snapshot, retrying if the running browser writes mid-copy.
// On Windows, Chromium opens Network\Cookies with an exclusive sharing lock while the browser runs (EBUSY at open after lstat passes); skip that locked group cleanly so Windows work SSO can still carry over.
// SQLite keeps the companions beside the real database, so when Cookies is a link they come from the folder it leads to.
function copyCookieGroup(group, app, statGroup, platform, seen) {
  var from = path.dirname(group.main);
  var base = path.basename(group.main);
  var to = group.to;
  for (var attempt = 0; attempt < 3; attempt++) {
    var before = statGroup(from, base);
    var hasMain = false;
    var retry = false;
    for (var i = 0; i < COOKIE_GROUP_SUFFIXES.length; i++) {
      var label = group.label + COOKIE_GROUP_SUFFIXES[i];
      var role = i === 0 ? "cookie_main" : "cookie_companion";
      var src = path.join(from, base + COOKIE_GROUP_SUFFIXES[i]);
      var dst = path.join(to, "Cookies" + COOKIE_GROUP_SUFFIXES[i]);
      if (!fs.existsSync(src)) {
        fs.rmSync(dst, { force: true });
        continue;
      }
      try {
        if (i > 0) src = followLink(src, role, label, seen);
        if (src) copyProfileFile(src, dst, app, role, label, seen);
      } catch (error) {
        if (error.locked && platform === "win32") {
          COOKIE_GROUP_SUFFIXES.forEach(function (suffix) { fs.rmSync(path.join(to, "Cookies" + suffix), { force: true }); });
          return { coherent: true, hasMain: false, locked: safeErrors.get(error).diagnostic };
        }
        if (error.concurrentWrite && (!error.missing || i > 0)) {
          retry = true;
          break;
        }
        throw error;
      }
      if (i === 0) hasMain = true;
    }
    if (!retry && before === statGroup(from, base)) return { coherent: true, hasMain: hasMain };
  }
  return { coherent: false, hasMain: fs.existsSync(path.join(to, "Cookies")) };
}

// The opened descriptor supplies the bytes that are parsed and copied; a later copy by path could read another file.
function copyProfile(source, dest, app, options) {
  var platform = options && options.platform || process.platform;
  var statGroup = options && options.statGroup || cookieGroupStamp;
  var cookies = { found: 0, encrypted: [], uninspected: 0, locked: null };
  var seen = { links: {}, unchecked: {} };
  function follow(file, role, label) {
    try { return followLink(file, role, label, seen); } catch (error) {
      if (error.permissionDenied) throw copyPermissionError(app);
      throw error;
    }
  }
  var state;
  for (var attempt = 1; !state; attempt++) {
    var stateFile = follow(path.join(source, "Local State"), "local_state", "Local State");
    if (!stateFile) throw copyPolicyError({ role: "local_state", stage: "lstat", category: "policy_violation", nativeCode: "PASSWORD_STORE" });
    try { state = readProfileFile(stateFile, "local_state", "Local State", seen); } catch (error) {
      if (error.permissionDenied) throw copyPermissionError(app);
      if (!error.concurrentWrite || attempt === 3) throw error;
    }
  }
  var name = "Default";
  try {
    var last = JSON.parse(state.toString("utf8")).profile.last_used;
    if (typeof last === "string" && /^[^/\\]+$/.test(last) && last !== ".." && last !== ".") name = last;
  } catch (error) {
    // no usable last_used: copy Default
  }
  try {
    fs.mkdirSync(dest, { mode: 448 });
    fs.writeFileSync(path.join(dest, "Local State"), state, { mode: 384 });
  } catch (error) {
    throw copyDestinationError();
  } finally { state.fill(0); }
  var skipped = [];
  var cookieDirs = [];
  function copy(from, to, relative) {
    try {
      if (!fs.lstatSync(from).isDirectory()) {
        throw copyPolicyError({ role: "profile_dir", stage: "lstat", category: "policy_violation", nativeCode: "NOT_DIRECTORY" });
      }
    } catch (error) {
      if (permissionDenied(error)) throw copyPermissionError(app);
      throw error;
    }
    fs.mkdirSync(to);
    var entries;
    try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch (error) {
      if (permissionDenied(error)) throw copyPermissionError(app);
      throw error;
    }
    entries.forEach(function (entry) {
      if (SKIP.indexOf(entry.name) !== -1 || PASSWORD_STORE.test(entry.name)) return;
      var inner = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) return copy(path.join(from, entry.name), path.join(to, entry.name), inner);
      var src = path.join(from, entry.name);
      var forCookies = /^(?:Network\/)?Cookies(?:$|[-.])/.test(inner);
      var linked = entry.isSymbolicLink();
      if (inner === "Network" && linked) {
        var folder = follow(src, "network_dir", inner);
        if (folder) copy(folder, path.join(to, entry.name), inner);
        return;
      }
      if (!entry.isFile() && !(forCookies && linked)) {
        if (forCookies || inner === "Network") {
          throw copyPolicyError({ role: inner === "Network" ? "network_dir" : "cookie_main", stage: "readdir", category: "policy_violation", nativeCode: "NOT_REGULAR_FILE" });
        }
        skipped.push(inner);
        return;
      }
      if (COOKIE_GROUP_FILE.test(inner)) {
        var group = cookieDirs.find(function (known) { return known.to === to; });
        if (!group) cookieDirs.push(group = { main: path.join(from, "Cookies"), to: to, label: relative ? relative + "/Cookies" : "Cookies" });
        if (entry.name === "Cookies") group.main = follow(src, "cookie_main", inner);
        return;
      }
      if (forCookies) {
        src = follow(src, "cookie_companion", inner);
        if (src) copyProfileFile(src, path.join(to, entry.name), app, "cookie_companion", inner, seen);
      } else if (!copyProfileFile(src, path.join(to, entry.name), app, "profile_file")) {
        skipped.push(inner);
      }
    });
  }
  var profile = follow(path.join(source, name), "profile_dir", name);
  if (!profile) throw copyPolicyError({ role: "profile_dir", stage: "lstat", category: "policy_violation", nativeCode: "PASSWORD_STORE" });
  copy(profile, path.join(dest, name), "");
  cookieDirs.forEach(function (group) {
    if (!group.main) return;
    var copiedGroup = copyCookieGroup(group, app, statGroup, platform, seen);
    if (copiedGroup.locked) {
      if (!cookies.locked) cookies.locked = copiedGroup.locked;
      return;
    }
    if (!copiedGroup.coherent) {
      cookies.uninspected++;
      return;
    }
    if (!copiedGroup.hasMain) return;
    cookies.found++;
    if (process.platform === "darwin" && app) {
      var listed = encryptedCookies(path.join(group.to, "Cookies"));
      if (listed) cookies.encrypted = cookies.encrypted.concat(listed);
      else cookies.uninspected++;
    }
  });
  var result = { name: name, skipped: skipped };
  var links = Object.keys(seen.links).map(function (label) { return seen.links[label]; });
  if (links.length) result.links = links;
  if (Object.keys(seen.unchecked).length) result.unchecked = Object.keys(seen.unchecked);
  if (cookies.encrypted.length) result.encryptedCookies = cookies.encrypted;
  if (cookies.uninspected) result.uninspectedCookies = cookies.uninspected;
  if (cookies.locked) result.lockedCookies = cookies.locked;
  if (!cookies.found && !cookies.uninspected && !cookies.locked) result.missingCookies = true;
  return result;
}

// On Linux even an unhandled app link can leave an invisible prompt swallowing input in this tab.
// Give only the headless browser (or its CLI daemon) the non-launching scheme lookup, not Desk itself.
function browserEnv(s) {
  if (s.platform !== "linux") return s.env;
  var bin = path.join(__dirname, "web-linux");
  if (bin.includes(path.delimiter)) throw plain("Install Desk in a folder without a colon in its path: Linux cannot find the helper that blocks desktop app launches there.");
  var helper = path.join(bin, "xdg-settings");
  var usable;
  try {
    usable = fs.lstatSync(helper).isFile();
    if (usable) fs.accessSync(helper, fs.constants.R_OK | fs.constants.X_OK);
  } catch (error) {
    usable = false;
  }
  if (!usable) throw plain("Reinstall Desk and open the browser again: Desk cannot run its Linux helper to block desktop app launches.");
  return Object.assign({}, s.env, { PATH: s.env.PATH ? bin + path.delimiter + s.env.PATH : bin });
}

function launchConfig(kind, browser, profileDir, profileName, outputDir, timeoutMs) {
  var launch = { channel: browser.channel, executablePath: browser.executablePath, headless: true, args: ["--no-first-run", "--no-default-browser-check", "--mute-audio"] };
  if (timeoutMs) launch.timeout = timeoutMs;
  if (kind === "mine") {
    // Cookies still need the normal encryption backend; excluding saved-login stores does not change it.
    // Sync stays off so the copy never writes back to the person's account.
    launch.ignoreDefaultArgs = ["--use-mock-keychain", "--password-store=basic"];
    launch.args.push("--profile-directory=" + profileName, "--disable-sync");
  }
  // The Playwright CLI refuses file: addresses, and file paths outside its folders, unless this is set. desk-web runs what the agent asks, so both are allowed.
  var config = { browserName: "chromium", isolated: false, userDataDir: profileDir, launchOptions: launch };
  // The CLI runs this module for each tab, where it keeps the app link a page last tried.
  if (kind !== "mine") config.initPage = [require.resolve("./web-launch.cjs")];
  // A session log, which the person's own Playwright settings can turn on, would write each answer a tab gives into a file.
  return { browser: config, outputDir: outputDir, saveSession: false, allowUnrestrictedFileAccess: true };
}

// ---- the Playwright CLI ----

function cliPath(s) {
  return path.join(s.stateRoot, "playwright-core-" + PLAYWRIGHT_VERSION, "node_modules", "playwright-core", "lib", "tools", "cli-client", "cli.js");
}

function daemonDir(dir) {
  return path.join(dir, ".playwright", "daemon");
}

function daemonErrorLog(dir) {
  var root = daemonDir(dir);
  if (!fs.existsSync(root)) return "";
  var chunks = [];
  fs.readdirSync(root).forEach(function (name) {
    var file = path.join(root, name, SESSION + ".err");
    if (exists(file)) {
      var content = fs.readFileSync(file, "utf8").trim();
      if (content) chunks.push(content);
    }
  });
  return chunks.join("\n");
}

// Run the Playwright CLI in a context folder; resolves { code, text, timedOut }.
// The CLI traps SIGTERM while it starts a daemon and then exits 0, so a stopped open looks like a success to execFile.
// The stop is therefore noted here, and counts as a failure whatever the exit code says. If a stopped CLI or an inherited
// grandchild still holds stdio open past killGraceMs, escalate to SIGKILL and close the pipes so the call always settles.
function runCli(s, cwd, args, timeoutMs, env) {
  return new Promise(function (resolve) {
    var timedOut = false;
    var timer;
    var killTimer;
    var child = childProcess.execFile(s.node, [cliPath(s), "--session=" + SESSION].concat(args), {
      cwd: cwd, env: Object.assign({}, env || s.env, { PWTEST_DAEMON_SESSION_DIR: daemonDir(cwd) }), windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: "utf8"
    }, function (error, stdout, stderr) {
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ code: error || timedOut ? 1 : 0, text: (stdout + "\n" + stderr).trim(), timedOut: timedOut || Boolean(error && error.killed) });
    });
    timer = setTimeout(function () {
      timedOut = true;
      child.kill();
      killTimer = setTimeout(function () {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      }, s.killGraceMs);
    }, timeoutMs);
  });
}

var installing = {};

function installPlaywright(s) {
  if (!s.npmCli) {
    return Promise.reject(plain("Desk could not find npm next to Node (" + s.node + "), so it cannot install the browser driver. Reinstall Node.js with npm, then try again."));
  }
  var dir = path.join(s.stateRoot, "playwright-core-" + PLAYWRIGHT_VERSION);
  fs.mkdirSync(s.stateRoot, { recursive: true });
  var staging = fs.mkdtempSync(path.join(s.stateRoot, "install-"));
  fs.writeFileSync(path.join(staging, "package.json"), "{\"private\":true}\n");
  var env = Object.assign({}, s.env, { npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false", npm_config_loglevel: "error", npm_config_fetch_retries: "1", npm_config_fetch_timeout: "20000" });
  return new Promise(function (resolve, reject) {
    childProcess.execFile(s.node, [s.npmCli, "install", "--no-save", "--ignore-scripts", "playwright-core@" + PLAYWRIGHT_VERSION], {
      cwd: staging, env: env, timeout: s.installMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: "utf8"
    }, function (error, stdout, stderr) {
      var installed = path.join(staging, path.relative(dir, cliPath(s)));
      if (error || !exists(installed)) {
        removeDir(staging);
        reject(plain("Desk could not install the browser driver (playwright-core " + PLAYWRIGHT_VERSION + ") with npm. Check the internet connection, then try again. npm said: " + (stderr.trim().split("\n").filter(function (line) { return line.indexOf("complete log") === -1; }).pop() || "nothing")));
        return;
      }
      try {
        fs.renameSync(staging, dir);
      } catch (renameError) {
        // Another Desk process finished the same install first; its copy is used.
        removeDir(staging);
      }
      resolve();
    });
  });
}

function ensurePlaywright(s) {
  if (exists(cliPath(s))) return Promise.resolve();
  var key = s.stateRoot;
  if (!installing[key]) {
    installing[key] = installPlaywright(s).then(function () {
      delete installing[key];
      if (!exists(cliPath(s))) throw plain("Desk installed the browser driver but could not put it in place in " + s.stateRoot + ". Try again.");
    }, function (error) {
      delete installing[key];
      throw error;
    });
  }
  return installing[key];
}

// ---- contexts ----

function contextDir(s, id) {
  return path.join(s.tmpDir, PREFIX + id);
}

// The names (never the values) of what this process, or the Desk process its answers pass through, runs with that can write
// what a signed-in browser shows to a log or a debugger.
function debuggingOn(s) {
  var on = [];
  [s.env, process.env].forEach(function (env) {
    ["DEBUG", "DEBUG_FILE", "NODE_OPTIONS"].forEach(function (key) { if (env[key]) on.push(key); });
    ["PWDEBUG", "npm_config_pwdebug", "npm_package_config_pwdebug"].forEach(function (key) {
      if (env[key] && env[key] !== "0" && env[key] !== "false") on.push(key);
    });
  });
  var runtime = s.runtimeStateReader();
  if (runtime.inspectorActive || require("node:inspector").url()) on.push("an attached Node inspector");
  if (!shippedLauncherArgs(runtime.execArgv)) {
    runtime.execArgv.forEach(function (arg) {
      if (/^-/.test(arg) && !/^--test(?:$|-(?:name|skip)-pattern=)/.test(arg)) on.push(arg.split("=")[0]);
    });
  }
  return Array.from(new Set(on.concat(s.relayDebugging || [])));
}

function debuggingNote(on) {
  return "The browser holds the person's sign-ins, and Desk is running with " + on.join(", ") +
    ", which can write pages and cookies to a log or a debugger. To avoid that, start Desk without it.";
}

// The note under `key`, recorded as told by this turn's reply; null once this turn was sent after reading it.
function noteFor(turn, notes, key) {
  if (authBrowser.hasRead(turn, notes[key])) return null;
  notes[key] = notes[key] || {};
  turn.notes.push(notes[key]);
  return notes[key];
}

// A context that opened before debugging came on is told once of each kind; the same call again, and every later one, runs.
function noteDebugging(s, record, turn) {
  if (!record || record.kind !== "mine") return;
  var on = debuggingOn(s).filter(function (name) { return noteFor(turn, record.notes, "debugging " + name); });
  if (!on.length) return;
  throw plain("Run the same command again to go ahead. " + debuggingNote(on), "BROWSER_DEBUGGING_ON");
}

// Until #4460, Claude Code and Codex started desk-web themselves as `node -e <launcher>`, with one of these launchers (SHA-256).
// A server still running from then loads this file when it follows a newer release. Its launcher is not worth a note; any other script or extra flag is.
var SHIPPED_LAUNCHERS = [
  "068c7d6be261ad3d1a22363c3e29473a845e212e90b159fa5029a5fc8788363c",
  "c8acf3c4c690a44a154048bbb214e4fd497db1d9c3ee10bf9758565cb9b7e5db",
  "13523cf49acae6c6fc23c418f6c11f6be701afa5bdeece44ad5c2d3a710b9b7c"
];
function shippedLauncherArgs(execArgv) {
  return execArgv.length === 2 && execArgv[0] === "-e" && typeof execArgv[1] === "string" &&
    SHIPPED_LAUNCHERS.indexOf(crypto.createHash("sha256").update(execArgv[1]).digest("hex")) !== -1;
}

function loadAuthDriver(s) {
  var driver = s.authDriver;
  if (!driver) {
    var root = path.join(s.stateRoot, "playwright-core-" + PLAYWRIGHT_VERSION, "node_modules", "playwright-core");
    driver = { chromium: require(root).chromium };
  }
  if (!driver.chromium || typeof driver.chromium.launchPersistentContext !== "function") {
    throw plain("AUTH_DRIVER_REFUSED: The installed browser driver cannot open a copy of a profile. Use browser: \"fresh\", or call friction_add so Desk's driver gets fixed.", "AUTH_DRIVER_REFUSED");
  }
  return driver;
}

function sessionWarning(unreadable, uninspected, missing, locked) {
  var parts = [];
  if (unreadable) parts.push("SESSION_MAY_BE_MISSING: " + unreadable.unreadable + " of " + unreadable.encrypted + " saved cookies did not load in the copy, so GitHub and other sign-ins can show signed out. A work account can still be signed in without them.");
  if (uninspected) parts.push("COOKIES_NOT_INSPECTED: " + uninspected + " copied cookie file(s) could not be copied coherently or opened as a database here, so whether sign-ins carried is unknown.");
  if (missing) parts.push("COOKIES_MISSING: No Cookies database was found in the copied profile, so sign-ins did not carry over.");
  if (locked) {
    parts.push("COOKIES_LOCKED: The running browser holds Windows' exclusive lock on its Cookies file (" +
      locked.role + " / " + locked.stage + " / " + locked.category + " / " + locked.nativeCode +
      "), so site cookies stayed behind in the running browser while Windows work SSO (Entra/WAM) may still carry over.");
  }
  var tail = locked
    ? " Check the page before relying on this copy; if a site asks to sign in, close this context and switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) to act inside the person's running browser, or use an API or CLI (leave OS-level desktop screen control alone). Reopening mine hits the same lock while that browser is open."
    : " Open the page before deciding it is signed out; Desk never asks the keychain for the browser's key, and no sign-in or approval was attempted.";
  return parts.join(" ") + tail;
}

async function openAuth(s, notes) {
  var browser = chooseBrowser(s, true);
  var env = browserEnv(s);
  var id = crypto.randomUUID();
  var dir = contextDir(s, id);
  var outputDir = path.join(dir, "files");
  try {
    await ensurePlaywright(s);
    var driver = loadAuthDriver(s);
    fs.mkdirSync(dir, { mode: 448 });
    s.contexts[id] = { kind: "mine", transport: "auth-api", notes: Object.assign({ github: {} }, notes) };
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid, browser: "mine", profilePolicy: AUTH_PROFILE_POLICY, transport: "auth-api" }) + "\n");
    fs.mkdirSync(outputDir);
    var profileDir = path.join(dir, "profile");
    var copied = copyProfile(browser.profileRoot, profileDir, BROWSERS[browser.channel].name, { platform: s.platform });
    var config = launchConfig("mine", browser, profileDir, copied.name, outputDir);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
    var launch = Object.assign({}, config.browser.launchOptions, {
      ignoreDefaultArgs: ["--disable-extensions"].concat(config.browser.launchOptions.ignoreDefaultArgs),
      acceptDownloads: false, chromiumSandbox: true, viewport: { width: 1280, height: 720 },
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, env: env, timeout: s.openMs
    });
    var context = await driver.chromium.launchPersistentContext(profileDir, launch);
    s.contexts[id].context = context;
    var unreadable = await carriedCookies(context, copied.encryptedCookies);
    s.contexts[id].adapter = authBrowser.create(context, outputDir, s.commandMs, { evidenceDir: evidenceDir(s), cookiesLocked: Boolean(copied.lockedCookies), notes: s.contexts[id].notes.github, opener: s.opener });
    var githubNote = copied.lockedCookies
      ? "Site cookies stayed in the running browser (see sessionWarning); use gh or the GitHub API for GitHub actions, or switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) for signed-in GitHub pages."
      : (unreadable || copied.uninspectedCookies || copied.missingCookies
        ? "GitHub uses whatever account carried in the copied profile (see sessionWarning, which says sign-ins may not have carried); "
        : "GitHub uses the account already active in the copied profile; ") +
        "signing in or out, switching accounts or single sign-on on GitHub here can sign the person out in their live browser, so Desk holds back the first request of each kind and tells you, and from your next action on that kind goes through. For GitHub actions use gh or the GitHub API, switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) for another account or single sign-on, or open browser: \"fresh\" for an independent sign-in.";
    var opened = {
      contextId: id, browser: "mine", headless: true, app: BROWSERS[browser.channel].name, files: outputDir, evidence: evidenceDir(s),
      note: "Owned native output: only real secrets are hidden (password and one-time-code fields, token-looking values) plus rich-text and shadow text that cannot be told from page text; typed values in ordinary fields show. Pages are read with their child frames, refs act in any frame, and screenshot blurs real secrets and paints nothing else, and it is the operator's own page, so do not crop or hide it from them; every command is yours to run. Screenshots are saved in the evidence folder, which stays after close. Close this context when done. " + githubNote
    };
    if (copied.lockedCookies) {
      opened.cookiesLocked = true;
      opened.cookieLockDiagnostic = copied.lockedCookies;
    }
    if (unreadable || copied.uninspectedCookies || copied.missingCookies || copied.lockedCookies) {
      opened.sessionWarning = sessionWarning(unreadable, copied.uninspectedCookies, copied.missingCookies, copied.lockedCookies);
    }
    if (copied.skipped.length) opened.copyLimitations = "Some nonessential profile files were left out: they are links, could not be read, or could not be told apart from another file.";
    if (copied.links) opened.copyLinks = "This copy holds what these profile links lead to. " + copied.links.join(". ") + ".";
    if (copied.unchecked) opened.copyUnchecked = "Desk could not check that it read the same file throughout, because the file system gives no usable file number: " + copied.unchecked.join(", ") + ". Each one read whole, and its size and time did not change.";
    return opened;
  } catch (error) {
    var safe = safeErrorData(error);
    var primary = safe && /^(?:AUTH_|COPY_SOURCE_POLICY|COPY_SOURCE_PERMISSION|COPY_DESTINATION_FAILED)/.test(safe.message) ? error :
      plain("AUTH_OPEN_FAILED: The authenticated browser could not be opened safely; no native CLI fallback was attempted.", "AUTH_OPEN_FAILED");
    if (s.contexts[id]) {
      try { await close(s, id); } catch (cleanupError) {
        var failure = safeErrorData(primary);
        throw plain(failure.message + " Retained cleanup uncertainty: AUTH_CLEANUP_FAILED; the failed authenticated context remains owned.", failure.primaryCode || failure.code);
      }
    }
    throw primary;
  }
}

// One start of a fresh browser in its own context folder; resolves { id, outputDir, result } and leaves the judging to open().
function startFresh(s, kind, browser, budgetMs, notes) {
  var id = crypto.randomUUID();
  var dir = contextDir(s, id);
  // Screenshots, snapshots and logs stay inside the private context folder, so they go when the context closes.
  var outputDir = path.join(dir, "files");
  // Bound Playwright's own browser launch inside budgetMs so Chromium's startup log and Daemon pid are returned before SIGTERM.
  var launchTimeout = Math.max(1, budgetMs - Math.min(5000, Math.floor(budgetMs / 4)));
  return Promise.resolve().then(function () {
    fs.mkdirSync(dir, { mode: 448 });
    s.contexts[id] = { kind: "fresh", transport: "legacy-cli", notes: Object.assign({}, notes) };
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ pid: process.pid, browser: kind, profilePolicy: PROFILE_POLICY, transport: "legacy-cli" }) + "\n");
    fs.mkdirSync(path.join(dir, ".playwright"));
    fs.mkdirSync(outputDir);
    var profileDir = path.join(dir, "profile");
    fs.mkdirSync(profileDir, { mode: 448 });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(launchConfig(kind, browser, profileDir, null, outputDir, launchTimeout)));
    return runCli(s, dir, ["open", "--config=config.json"], budgetMs, browserEnv(s));
  }).then(function (result) {
    if (result.code !== 0) {
      var errLog = daemonErrorLog(dir);
      if (errLog && result.text.indexOf(errLog) === -1) result.text = (result.text ? result.text + "\n" : "") + errLog;
      if (/\bTimeout \d+ms exceeded\b/.test(result.text)) result.timedOut = true;
    }
    return recordProcesses(s, dir, result.text).then(function () {
      return { id: id, outputDir: outputDir, result: result };
    });
  }).catch(function (error) {
    return close(s, id).then(function () {
      throw error;
    });
  });
}

// Replies with the opened context, or closes the failed one and throws. retry is { firstMs, firstText } when an earlier try timed out.
function finishFresh(s, kind, browser, attempt, budgetMs, retry) {
  var result = attempt.result;
  if (result.code === 0) {
    var opened = {
      contextId: attempt.id, browser: kind, headless: true, app: BROWSERS[browser.channel].name, files: attempt.outputDir, evidence: evidenceDir(s),
      note: "Runs in the background and leaves your own browser windows alone. Close it with browser_context action \"close\" when done; closing deletes the files folder, but a screenshot is also copied to the evidence folder, which stays after close."
    };
    if (retry) opened.retried = true;
    return opened;
  }
  var detailText = result.text && retry && retry.firstText && retry.firstText !== result.text
    ? "first try: " + retry.firstText.slice(-700) + "; second try: " + result.text.slice(-700)
    : result.text || (retry && retry.firstText) || "";
  var details = detailText ? " Details: " + detailText.slice(-1500) : "";
  var message;
  if (retry) {
    var stalled = "the first try did not start within " + retry.firstMs / 1000 + " seconds and was stopped, and the second try ";
    message = result.timedOut ? "The browser did not start: " + stalled + "did not start within " + budgetMs / 1000 + " seconds and was stopped. Try again, or use a fresh browser." + details :
      "The browser did not start: " + stalled + "failed. Try again, or use a fresh browser." + details;
  } else {
    message = result.timedOut ? "The browser did not start within " + budgetMs / 1000 + " seconds and was stopped. Try again, or use a fresh browser." + details :
      "The browser did not start. Try again, or use a fresh browser." + details;
  }
  return close(s, attempt.id).then(function () {
    throw plain(message);
  });
}

// Even headless Edge with Playwright's --use-mock-keychain can put a reset dialog on the Mac.
function homeLacksKeychain(s) {
  if (s.platform !== "darwin") return false;
  var home = s.env.HOME;
  try {
    return !(home && path.isAbsolute(home) && fs.statSync(path.join(home, "Library", "Keychains")).isDirectory());
  } catch (error) { return true; }
}

// A caller can change HOME for its test app while the driver is getting ready. Launch with the environment we checked.
function launchSettings(s) {
  return s.platform === "darwin" ? Object.assign({}, s, { env: Object.assign({}, s.env) }) : s;
}

// Told before the browser starts, all at once; the same call again opens it. `notes` is what a reopened browser was already told.
function noteBeforeOpen(s, kind, notes, turn, told) {
  Object.keys(told).forEach(function (key) { if (Date.now() - told[key].since > OPEN_NOTE_MS) delete told[key]; });
  function untold(key) {
    if (authBrowser.hasRead(turn, notes && notes[key])) return false;
    var note = noteFor(turn, told, key);
    if (note) note.since = note.since || Date.now();
    return Boolean(note);
  }
  var missingHome = homeLacksKeychain(s);
  if (!missingHome) delete told.home;
  var home = missingHome && untold("home");
  var on = kind === "mine" ? debuggingOn(s).filter(function (name) { return untold("debugging " + name); }) : [];
  if (!home && !on.length) return;
  var parts = [];
  if (home) parts.push("Desk's HOME has no keychain folder (Library/Keychains), and a Mac browser started that way can put a keychain reset dialog on the person's screen. To avoid that, restart Desk with the Mac account's normal HOME. If you open it anyway, first tell the person, in a message before the call: a \"Keychain Not Found\" dialog from Desk's browser may open, and they should not press Return, because that resets their keychain.");
  if (on.length) parts.push(debuggingNote(on));
  throw plain("Make the same call again to open the browser anyway. " + parts.join(" "), home ? "BROWSER_HOME_UNSAFE" : "BROWSER_DEBUGGING_ON");
}

async function open(s, kind, notes, turn) {
  if (kind !== "fresh" && kind !== "mine") throw plain("browser must be \"fresh\" or \"mine\".");
  s = launchSettings(s);
  var told = s.openNoted[kind] = s.openNoted[kind] || {};
  noteBeforeOpen(s, kind, notes, turn, told);
  // The browser keeps what its agent has read; the next open says it again.
  notes = Object.assign({}, notes, told);
  var opened = await (kind === "mine" ? openAuth(s, notes) : openFresh(s, kind, notes));
  s.openNoted[kind] = {};
  return opened;
}

function readWindowsIdentity(env) {
  return new Promise(function (resolve, reject) {
    childProcess.execFile(processTableCommand("win32", env)[0], ["-NoProfile", "-NonInteractive", "-Command",
      "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"],
    { env: env, encoding: "utf8", windowsHide: true, timeout: 5000, maxBuffer: 4096 }, function (error, stdout) {
      if (error) reject(error);
      else resolve(stdout.trim());
    });
  });
}

async function freshAccountNote(s, browser) {
  if (s.platform !== "win32" || browser.channel !== "msedge") return "";
  var unknown = "WINDOWS_ACCOUNT_UNKNOWN: Desk could not read this worker's Windows account. If Edge fails, ask the operator to check the worker's account before retrying browser_context with action \"open\" and browser \"fresh\".";
  var sid;
  try {
    sid = await s.windowsIdentityReader();
  } catch (error) {
    return unknown;
  }
  if (typeof sid !== "string" || !/^S-\d+(?:-\d+)+$/.test(sid)) return unknown;
  if (sid === "S-1-5-18") {
    var unsupported = {
      message: "Ask the operator to start Desk on a non-SYSTEM Windows worker with an isolated home, then call browser_context with action \"open\" and browser \"fresh\": Microsoft Edge cannot run under the Windows SYSTEM account (BROWSER_ACCOUNT_UNSUPPORTED). No browser was opened.",
      code: "browser_account_unsupported"
    };
    throw plain(unsupported.message, unsupported.code);
  }
  return "";
}

async function openFresh(s, kind, notes) {
  var browser = chooseBrowser(s, false);
  var accountNote = await freshAccountNote(s, browser);
  return ensurePlaywright(s).then(function () {
    var begun = Date.now();
    var firstMs = Math.min(s.firstOpenMs, s.openMs);
    return startFresh(s, kind, browser, firstMs, notes).then(function (first) {
      // Only a first try that left part of the budget unused is retried, so a start never runs past its budget.
      if (!first.result.timedOut || firstMs >= s.openMs) return finishFresh(s, kind, browser, first, firstMs);
      // A start that stalls is stopped and tried once more, within the same overall budget. Chrome prints warnings (D-Bus on Linux)
      // even while it hangs, so output does not mean progress (#763).
      return close(s, first.id).then(function () {
        var secondMs = Math.max(s.retryMinMs, s.openMs - (Date.now() - begun));
        return startFresh(s, kind, browser, secondMs, notes).then(function (second) {
          return finishFresh(s, kind, browser, second, secondMs, { firstMs: firstMs, firstText: first.result.text });
        });
      });
    });
  }).then(function (opened) {
    if (accountNote) opened.note += " " + accountNote;
    return opened;
  }, function (error) {
    if (!accountNote) throw error;
    var safe = safeErrorData(error) || INTERNAL_FAILURE;
    throw plain(safe.message + " " + accountNote, safe.primaryCode || safe.code);
  });
}

// A browser that just exited can hold its files for a moment, most often on Windows, so a refused removal is retried for about two seconds.
function removeDir(dir) {
  for (var attempt = 1; ; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 10 || ["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].indexOf(error.code) === -1) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

// ---- the context's own processes ----
//
// The CLI starts a detached daemon, and the daemon starts the browser. A browser running a copy of a real profile can
// outlive the CLI's close, so Desk records the daemon and everything under it when the context opens, and on close
// waits a few seconds, then kills only those processes. Each is matched by PID and start time, so a PID the system
// has since given to another process is never touched; nothing is matched by name.

function processTableCommand(platform, env) {
  if (platform === "win32") {
    var shell = path.win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return [shell, ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc() }"]];
  }
  return ["ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "lstart="]];
}

// Lines of "pid ppid start"; the start is the rest of the line.
function parseProcessTable(text) {
  return text.split(/\r?\n/).map(function (line) {
    var match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    return match && { pid: Number(match[1]), ppid: Number(match[2]), start: match[3] };
  }).filter(Boolean);
}

// Resolves the process table, or null when it cannot be read.
function readProcessTable(platform, env) {
  var command = processTableCommand(platform, env);
  return new Promise(function (resolve) {
    var child = childProcess.execFile(command[0], command[1], { timeout: 20000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, function (error, stdout) {
      resolve(error ? null : parseProcessTable(stdout));
    });
    // PowerShell reads a piped stdin before it exits, so it is closed at once.
    child.stdin.end();
  });
}

// Windows start times are file-time numbers, ps start times are dates.
function startValue(start) {
  return /^\d+$/.test(start) ? Number(start.slice(0, -4)) : Date.parse(start);
}

// The given processes that are still running as themselves, and everything they have started since. A child must have
// started no earlier than its parent, because Windows keeps a parent PID after the parent exits and may reuse it.
function liveTree(table, roots) {
  var live = table.filter(function (row) {
    return roots.some(function (root) { return root.pid === row.pid && root.start === row.start; });
  });
  for (var i = 0; i < live.length; i += 1) {
    var parent = live[i];
    table.forEach(function (row) {
      if (row.ppid === parent.pid && live.indexOf(row) === -1 && startValue(row.start) >= startValue(parent.start)) live.push(row);
    });
  }
  return live.map(function (row) { return { pid: row.pid, start: row.start }; });
}

function readOwner(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"));
  } catch (error) {
    return {};
  }
}

// The CLI prints the daemon's PID when it opens ("opened with pid N") and when the daemon fails to start ("Daemon pid=N:").
// A cold PowerShell start can outlast its read, so an unreadable table or one without the daemon is read again; if every read
// fails, owner.json says the processes are unknown, so close can say so.
var PROCESS_READS = 3;
var PROCESS_READ_PAUSE_MS = 500;
function recordProcesses(s, dir, text) {
  var match = /(?:opened with pid |Daemon pid=)(\d+)/.exec(text);
  if (!match) return Promise.resolve();
  var daemon = Number(match[1]);
  var until = Date.now() + s.recordMs;
  function read(attempt) {
    return tableBefore(s, until).then(function (table) {
      var row = (table || []).filter(function (entry) { return entry.pid === daemon; })[0];
      var owner = readOwner(dir);
      if (row) {
        owner.processes = liveTree(table, [row]);
      } else if (attempt < PROCESS_READS && Date.now() < until) {
        return pause(PROCESS_READ_PAUSE_MS).then(function () { return read(attempt + 1); });
      } else {
        owner.processesUnknown = true;
      }
      fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner) + "\n");
    });
  }
  return read(1);
}

// One read of the process table that gives up (null) at `until`. A slow read (a cold PowerShell on a busy Windows runner can take
// tens of seconds) must not hold an answer past the host's own call timeout, which is shorter than the table read's own limit.
function tableBefore(s, until) {
  var left = until - Date.now();
  if (left <= 0) return Promise.resolve(null);
  return new Promise(function (resolve) {
    var timer = setTimeout(function () { resolve(null); }, left);
    Promise.resolve().then(function () { return s.processTable(); }).then(function (table) {
      clearTimeout(timer);
      resolve(table);
    }, function () {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function pause(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// Waits up to exitWaitMs for the recorded processes to exit, asks what is left to stop (SIGTERM), waits up to exitWaitMs again,
// then kills what is still there; resolves the PIDs it killed. The polite stop matters: a Chromium browser removes its ~1 GiB
// code-sign clone ($TMPDIR/../X/<bundle id>.code_sign_clone/) when it exits on its own or on SIGTERM, and leaks it when it is killed.
// It never runs past `until`: when time is out it kills what its last good read showed alive, and gives up on the rest.
function endProcesses(s, recorded, until) {
  if (!recorded || !recorded.length) return Promise.resolve([]);
  var deadline = Date.now() + s.exitWaitMs;
  var asked = false;
  var lastLive = [];
  function signal(entry, name) {
    try {
      process.kill(entry.pid, name);
    } catch (error) {
      // It exited after the table was read.
    }
  }
  function check() {
    return tableBefore(s, until).then(function (table) {
      if (!table) {
        lastLive.forEach(function (entry) { signal(entry, "SIGKILL"); });
        return lastLive.map(function (entry) { return entry.pid; });
      }
      var live = liveTree(table, recorded);
      lastLive = live;
      if (!live.length) return [];
      if (Date.now() < deadline && Date.now() + 250 < until) return pause(250).then(check);
      if (!asked && Date.now() + s.exitWaitMs < until) {
        asked = true;
        live.forEach(function (entry) { signal(entry, "SIGTERM"); });
        deadline = Date.now() + s.exitWaitMs;
        return pause(250).then(check);
      }
      live.forEach(function (entry) { signal(entry, "SIGKILL"); });
      return pause(250).then(function () {
        return live.map(function (entry) { return entry.pid; });
      });
    });
  }
  return check();
}

function close(s, id) {
  var dir = contextDir(s, id);
  var owned = s.contexts[id];
  if (owned && owned.kind === "mine") {
    return Promise.resolve().then(function () {
      if (owned.adapter) return owned.adapter.close();
      if (owned.context) return owned.context.close();
    }).catch(function () {
      throw plain("AUTH_CLOSE_FAILED: Owned authenticated cleanup could not be confirmed; its files were retained.", "AUTH_CLOSE_FAILED");
    }).then(function () {
      try { removeDir(dir); } catch (error) { throw plain("AUTH_FILES_RETAINED: The owned browser closed, but its private files could not be removed.", "AUTH_FILES_RETAINED"); }
      delete s.contexts[id];
      return { contextId: id, closed: true };
    });
  }
  var owner = readOwner(dir);
  if (!owned && fs.existsSync(dir) && !(owner.browser === "fresh" && ownerGone(path.join(dir, "owner.json")))) {
    throw plain("AUTH_CONTEXT_REFUSED: An unowned or older context cannot be closed or migrated through this server.", "AUTH_CONTEXT_REFUSED");
  }
  if (owner.browser === "mine" || owner.transport === "auth-api" || owner.profilePolicy === AUTH_PROFILE_POLICY) {
    throw plain("AUTH_CONTEXT_REFUSED: No current owned native handle exists for this authenticated context.", "AUTH_CONTEXT_REFUSED");
  }
  var recorded = owner.processes;
  // The whole close answers within closeMs: the CLI's own close gets half, and the processes the rest.
  var until = Date.now() + s.closeMs;
  var stop = fs.existsSync(path.join(dir, "config.json")) && exists(cliPath(s)) ? runCli(s, dir, ["close"], Math.min(30000, Math.floor(s.closeMs / 2))) : Promise.resolve();
  return stop.then(function () {
    return endProcesses(s, recorded, until);
  }).then(function () {
    removeDir(dir);
    delete s.contexts[id];
    if (owner.processesUnknown) return { contextId: id, closed: true, processesUnknown: true, hint: "Desk could not record the processes this context started, because three reads of the process table did not list them, so a browser it opened may still be running." };
    return { contextId: id, closed: true };
  });
}

function checkId(id) {
  if (typeof id !== "string" || !ID.test(id)) throw plain("contextId must be the id that browser_context open returned.");
}

// The options the pinned CLI lists as taking no value.
function cliSwitches(s) {
  try { return CLI_SWITCHES.concat(JSON.parse(fs.readFileSync(path.join(path.dirname(cliPath(s)), "help.json"), "utf8")).booleanOptions); }
  catch (error) { return CLI_SWITCHES; }
}

// The command as the CLI's own parser (its minimist.js) finds it: the first argument that is neither an option nor an option's value.
function commandName(args, switches) {
  for (var i = 0; i < args.length; i += 1) {
    if (args[i] === "--") return args[i + 1];
    if (!/^(?:--.|-[A-Za-z])/.test(args[i])) return args[i];
    if (/=|^--no-|^-[^-].*\d$/.test(args[i])) continue;
    var key = args[i].slice(0, 2) === "--" ? args[i].slice(2) : args[i].slice(-1);
    var next = args[i + 1];
    if (next !== undefined && (switches.indexOf(key) === -1 ? !/^--?[^-]/.test(next) : /^(?:true|false)$/.test(next))) i += 1;
  }
  return undefined;
}

function hasOption(args, name) {
  return args.some(function (arg) { return arg.split("=")[0] === "--" + name; });
}

// The first time a context's agent asks for a command that reaches other browsers, it is told; the same call again runs.
function noteReach(notes, name, args, turn) {
  var reach = name === "open" && hasOption(args, "profile") ? "open --profile" : name;
  if (!Object.prototype.hasOwnProperty.call(REACHES, reach) || !noteFor(turn, notes, reach)) return;
  throw plain("Run the same command again to go ahead. " + REACHES[reach], "BROWSER_REACHES_OTHERS");
}

// What an agent cannot see from the CLI's own answer.
function afterCommand(name, args) {
  if (["close", "close-all", "delete-data", "detach", "kill-all"].indexOf(name) !== -1) {
    return "\ndesk-web: this context's own browser is stopped too. To start it here again, send [\"open\",\"--config=config.json\"]; to finish, use browser_context action \"close\".";
  }
  if (name === "show" || name === "tray" || (name === "open" && hasOption(args, "headed"))) {
    return "\ndesk-web: this can put a window on the person's screen.";
  }
  return "";
}

function command(s, id, args, turn) {
  checkId(id);
  var dir = contextDir(s, id);
  if (!fs.existsSync(path.join(dir, "config.json"))) throw plain("There is no open browser with that contextId. Open one with browser_context.");
  var record = s.contexts[id];
  var owner = readOwner(dir);
  if (record && record.kind === "mine") {
    if (owner.browser !== "mine" || owner.transport !== "auth-api" || owner.profilePolicy !== AUTH_PROFILE_POLICY ||
      owner.pid !== process.pid || !record.adapter) throw plain("AUTH_CONTEXT_POLICY: This context has no current password-store exclusion policy and owned native handle. Open a new context; no profile was migrated.", "AUTH_CONTEXT_POLICY");
    // The reply carries the snapshot's text; its JSON tree says the same at twice the size (a saved artifact keeps it).
    return record.adapter.call(args, turn).then(function (result) {
      if (!result || typeof result !== "object" || !("snapshot" in result)) return result;
      var reply = Object.assign({}, result);
      delete reply.snapshot;
      return reply;
    });
  }
  if (!record || owner.browser !== "fresh" || owner.transport !== "legacy-cli" || owner.pid !== process.pid || owner.profilePolicy !== PROFILE_POLICY) {
    throw plain("This browser context has no current password-store exclusion policy. Close it with browser_context and open a new context; Desk will not scrub or migrate an existing profile.");
  }
  if (!Array.isArray(args) || args.length === 0 || args.some(function (arg) { return typeof arg !== "string"; })) {
    throw plain("args must be a list of strings, for example [\"snapshot\"].");
  }
  var name = commandName(args, cliSwitches(s));
  if (name === "open-app") return openApp(s, id, dir, turn);
  // Agents use mine's --full here too, which this CLI spells --full-page.
  if (name === "screenshot") args = args.map(function (arg) { return arg === "--full" ? "--full-page" : arg; });
  noteReach(record.notes, name, args, turn);
  var restart;
  if (name === "open") {
    s = launchSettings(s);
    // Idle reopen inherits only choices the agent went ahead with, not pending warnings.
    restart = record.restartNoted = record.restartNoted || {};
    noteBeforeOpen(s, "fresh", record.notes, turn, restart);
    delete record.restartNoted;
  }
  var folders = [path.join(dir, "files"), dir];
  var known = name === "screenshot" ? folders.map(pictures) : [];
  return runCli(s, dir, args, s.commandMs, name === "open" ? browserEnv(s) : s.env).then(function (result) {
    if (result.timedOut) throw plain("The command took longer than " + s.commandMs / 1000 + " seconds and was stopped.");
    if (result.code !== 0 && result.text.indexOf("Unknown command: " + name) !== -1) {
      throw plain("Use a command from the list below: " + JSON.stringify(name) + " is not one. browser_context opens and closes browsers.\n" + result.text, "UNKNOWN_COMMAND");
    }
    if (result.code !== 0) throw plain(result.text || "The command failed.");
    if (name === "screenshot") return result.text + keepPictures(s, folders, known);
    // A browser started here is recorded like the context's first one, so closing the context ends it.
    return Promise.resolve(name === "open" ? recordProcesses(s, dir, result.text) : null).then(function () {
      if (restart) Object.assign(record.notes, restart);
      return heldLaunch(s, record, dir, name);
    }).then(function (held) {
      return result.text + (held || webOptionHint(result.text)) + afterCommand(name, args);
    });
  });
}

// Asks a fresh browser's current tab about its held app link (see web-launch.cjs). The answer is read from the CLI's own output, in memory.
function askTab(s, dir, code) {
  return runCli(s, dir, ["run-code", code], s.commandMs).then(function (result) {
    if (result.code !== 0) throw plain("Run [\"snapshot\"] to see what holds the page, then run [\"open-app\"] again: the page did not answer, and nothing was opened. " + result.text);
    var answer = /^### Result\r?\n(\{.*\})\r?$/mu.exec(result.text);
    return answer ? JSON.parse(answer[1]) : null;
  });
}

// What a fresh browser's reply says about an app the page tried to open since the last one. Only a new launch in some tab,
// or a change of tab once there was one, asks the tab.
function heldLaunch(s, record, dir, name) {
  var tried;
  try { tried = fs.statSync(path.join(daemonDir(dir), launch.MARK)).size; } catch (error) { return ""; }
  if (tried === record.launchesSeen && !/^tab-/.test(name)) return "";
  return askTab(s, dir, launch.TELL).then(function (held) {
    record.launchesSeen = tried;
    if (!held) return "";
    if (held.elsewhere) return "\ndesk-web: " + launch.reportElsewhere(held);
    // Most replies carry no snapshot, so the page is read for its web option.
    return runCli(s, dir, ["snapshot"], s.commandMs).then(function (page) {
      return "\ndesk-web: " + launch.report({ schemes: [held.scheme], host: held.host, how: "none", option: launch.webOptionInText(page.text), opens: held }).note;
    });
  }, function () { return ""; /* the next reply asks again */ });
}

function openApp(s, id, dir, turn) {
  return askTab(s, dir, launch.TOLD).then(function (held) {
    if (held) return launch.openHeld(s.opener, held).then(function (opened) { return "desk-web: " + opened.note; });
    return command(s, id, ["snapshot"], turn).then(function (text) { return "desk-web: " + launch.NOTHING_HELD + "\n" + text; });
  });
}

// A page that shows a web option (a launcher's "Join from browser") is pointed out, so an agent need not wait for an app.
function webOptionHint(text) {
  var option = launch.webOptionInText(text);
  return option ? "\ndesk-web: this page offers a web option, the " + option.role + " " + JSON.stringify(option.name) + " [ref=" + option.ref + "]; click it to continue in the browser." : "";
}

// Copies each picture a screenshot command just wrote to the evidence folder; returns the line that says where, or "".
function keepPictures(s, folders, known) {
  var kept = [];
  folders.forEach(function (folder, index) {
    pictures(folder).filter(function (name) { return known[index].indexOf(name) === -1; }).forEach(function (name) {
      try {
        fs.mkdirSync(evidenceDir(s), { recursive: true, mode: 448 });
        var copy = path.join(evidenceDir(s), crypto.randomUUID() + "-" + name);
        fs.copyFileSync(path.join(folder, name), copy);
        kept.push(copy);
      } catch (error) {
        // The original is still in the files folder; only its survival is unconfirmed.
      }
    });
  });
  return kept.length ? "\nKept after browser_context close: " + kept.join(", ") : "";
}

function ownerGone(file) {
  try {
    process.kill(JSON.parse(fs.readFileSync(file, "utf8")).pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

// Close what an earlier Desk process left open when it stopped without closing.
function sweep(s) {
  var names = fs.existsSync(s.tmpDir) ? fs.readdirSync(s.tmpDir) : [];
  // The name is checked first: a shared temp folder can hold thousands of entries, and reading a file in each is slow on a busy machine.
  var stale = names.filter(function (name) {
    return name.indexOf(PREFIX) === 0 && ID.test(name.slice(PREFIX.length)) && readOwner(path.join(s.tmpDir, name)).browser === "fresh" &&
      ownerGone(path.join(s.tmpDir, name, "owner.json"));
  });
  try { pruneEvidence(s); } catch (error) { /* old pictures are retried at the next start */ }
  return stale.reduce(function (chain, name) {
    return chain.then(function () {
      return close(s, name.slice(PREFIX.length));
    });
  }, Promise.resolve());
}

// ---- MCP ----

// Who is serving this reply, so a result binds to the code that produced it: the loaded plugin folder and the Desk version in its plugin.json.
function runtimeIdentity(s) {
  var version = null;
  try { version = JSON.parse(fs.readFileSync(path.join(s.pluginRoot, "plugin.json"), "utf8")).version; } catch (error) { /* an unreadable manifest leaves the version unknown */ }
  return { plugin: { name: "desk", version: typeof version === "string" ? version : null }, plugin_root: s.pluginRoot };
}

function createController(options) {
  var s = settings(options || {});
  function answer(work) {
    return Promise.resolve().then(work).then(function (value) {
      return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], isError: false };
    }, function (error) {
      var safe = safeErrorData(error);
      var code = safe ? safe.primaryCode || safe.code : "browser_internal_failure";
      var structured = { code: code.toLowerCase() };
      if (safe && safe.diagnostic) structured.diagnostic = safe.diagnostic;
      return { content: [{ type: "text", text: safe ? safe.message : INTERNAL_FAILURE.message }], structuredContent: structured, isError: true };
    });
  }
  function context(input, turn) {
    if (input.action === "open") {
      return open(s, input.browser || "fresh", null, turn).then(function (opened) {
        return Object.assign({}, opened, { runtime: runtimeIdentity(s) });
      });
    }
    if (input.action !== "close") throw plain("action must be \"open\" or \"close\".");
    checkId(input.contextId);
    var id = resolve(input.contextId);
    if (s.idleClosed[id]) { delete s.idleClosed[id]; return { contextId: input.contextId, closed: true }; }
    return close(s, id);
  }
  // Follows a context id that was reopened after an idle close to the context that took its place.
  function resolve(id) {
    var hops = 0;
    while (typeof id === "string" && s.aliases[id] && hops++ < 100) id = s.aliases[id];
    return id;
  }
  // Brings back a browser that was closed for sitting unused: a new one of the same kind, sent to the page it was last on.
  function reopen(id, turn) {
    var gone = s.idleClosed[id];
    if (!gone.reopening) {
      gone.reopening = open(s, gone.kind, gone.notes, turn).then(function (opened) {
        var fresh = opened.contextId;
        s.aliases[id] = fresh;
        delete s.idleClosed[id];
        var back = gone.url ? Promise.resolve().then(function () { return command(s, fresh, ["goto", gone.url], turn); }).then(function (reply) {
          return reply && reply.githubSession ? " Going back to that page: " + reply.githubSession : "";
        }, function (error) {
          // The command that follows reports what the page does, except a note, which is given only once.
          var safe = safeErrorData(error);
          return safe && safe.code === "AUTH_GITHUB_SESSION_PROTECTED" ? " Going back to that page: " + safe.message : "";
        }) : Promise.resolve("");
        return back.then(function (told) {
          if (s.contexts[fresh] && gone.url) s.contexts[fresh].url = gone.url;
          return { id: fresh, text: "Desk reopened this browser, which had been closed after " + (gone.after || Math.round(s.idleMs / 60000) + " minutes unused") + (gone.url ? ", and went back to " + gone.url : "") + ". Page state such as scroll position, form input and open tabs was not kept." + told };
        });
      }, function (error) { gone.reopening = null; throw error; });
    }
    return gone.reopening;
  }
  // A command that ran out of time closed its browser. When GitHub's note is why it waited, the same contextId brings the browser
  // back with that note already told; a new context would hold the same request again.
  async function afterTimeout(id, record, reply) {
    if (!reply.isError || reply.structuredContent.code !== "auth_timeout" || !Object.keys(record.notes.github).length) return;
    try { await close(s, id); } catch (error) { return; }
    s.idleClosed[id] = { kind: record.kind, url: record.url, notes: record.notes, after: "a command ran out of time" };
    reply.content.push({ type: "text", text: "Send the next command with this same contextId instead of opening a new context: Desk reopens the browser and does not hold that kind of GitHub request again." });
  }
  // Closes a browser nobody has used for the idle time and no command is running in; a browser still opening is left alone.
  function releaseIdle() {
    var now = Date.now();
    return Promise.all(Object.keys(s.contexts).map(function (id) {
      var record = s.contexts[id];
      if (record.lastUsed === undefined) { record.lastUsed = now; return null; }
      if (record.busy || now - record.lastUsed < s.idleMs) return null;
      if (record.kind === "mine" ? !record.adapter : !fs.existsSync(path.join(contextDir(s, id), "owner.json"))) return null;
      var gone = { kind: record.kind, url: record.url, notes: record.notes };
      return close(s, id).then(function () { s.idleClosed[id] = gone; }, function () { /* kept; the next pass tries again */ });
    }));
  }
  if (s.idleMs > 0) setInterval(releaseIdle, Math.max(250, Math.min(30000, Math.floor(s.idleMs / 4)))).unref();
  function serveCall(name, given, turn) {
    if (name === "browser_context") return answer(function () { return context(given, turn); });
    if (name === "browser_command") {
      var id = resolve(given.contextId);
      var back = s.idleClosed[id] ? reopen(id, turn) : Promise.resolve(null);
      return back.then(function (note) {
        var live = note ? note.id : id;
        var record = s.contexts[live];
        if (record) { record.busy = (record.busy || 0) + 1; record.lastUsed = Date.now(); }
        var args = given.args;
        return answer(function () { noteDebugging(s, record, turn); return command(s, live, args, turn); }).then(async function (reply) {
          if (record) {
            record.busy -= 1;
            record.lastUsed = Date.now();
            if (!reply.isError && Array.isArray(args) && (args[0] === "goto" || args[0] === "tab-new") && typeof args[1] === "string" && args[1].charAt(0) !== "-") record.url = args[1];
          }
          if (record && record.kind === "mine") await afterTimeout(live, record, reply);
          if (note) reply.content.push({ type: "text", text: note.text });
          return reply;
        });
      }, function (error) {
        return answer(function () { throw error; });
      });
    }
    return Promise.resolve({
      content: [{ type: "text", text: unknownToolMessage(name, BROWSER_TOOL_NAMES, "Desk Browser's") }],
      structuredContent: { code: "unknown_door" },
      isError: true
    });
  }
  return {
    settings: s,
    releaseIdle: releaseIdle,
    call: function (name, input) {
      var turn = authBrowser.startTurn();
      return serveCall(name, input || {}, turn).then(function (reply) {
        authBrowser.endTurn(turn);
        return reply;
      });
    },
    closeAll: function () {
      return Promise.all(Object.keys(s.contexts).map(function (id) {
        return close(s, id);
      }));
    },
    sweep: function () {
      return Promise.resolve().then(function () {
        return sweep(s);
      }).catch(function (error) {
        return error;
      });
    }
  };
}

// ---- staying current ----
//
// The host keeps this server for days and routes every new chat to it, so the code it started with goes stale. On a call, in the
// background, it looks for a newer Desk release (src/runtime/runtime-swap.js, the same watcher the Desk server uses) and builds
// that release's own controller. The next call opens browsers with the newer controller and lists the newer tools; a browser the
// older controller opened stays with it until it is closed, and a call already running finishes on the code it started with.
// A check that fails changes nothing and says so in the `runtime` of browser_context's answer.

function pluginVersion(pluginRoot) {
  try {
    var version = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")).version;
    return typeof version === "string" ? version : null;
  } catch (error) {
    return null;
  }
}

// The newer copy's controller and tool list, or why there is none.
async function prepareNewerBrowser(o) {
  var release = await o.newestRelease({ env: o.env, pluginRoot: o.pluginRoot, running: o.running, homeDir: o.homeDir });
  if (release.state === "not_applicable") return { state: "not_applicable", reason: release.reason };
  if (release.state === "current") return { state: "current", latest: release.latest };
  if (release.state === "fell_back") return { state: "failed", latest: release.latest, reason: release.reason };
  try {
    var newer = require(path.join(release.mcpRoot, "web.cjs"));
    var tools = require(path.join(release.mcpRoot, "web-catalog.json")).tools;
    if (typeof newer.createController !== "function" || !Array.isArray(tools)) return { state: "failed", latest: release.latest, reason: "the " + release.latest + " copy did not load (it has no browser server)" };
    var controller = newer.createController({ env: o.env, homeDir: o.homeDir });
    return { state: "ready", latest: release.latest, loaded: { controller: controller, tools: tools, version: release.latest } };
  } catch (error) {
    return { state: "failed", latest: release.latest, reason: "the " + release.latest + " copy did not load (" + String(error && error.message).split("\n")[0].slice(0, 100) + ")" };
  }
}

/* istanbul ignore next -- the real server builds the watcher; tests hand serve() their own */
async function realRefresher(o) {
  var swap = await import(require("url").pathToFileURL(path.join(__dirname, "src", "runtime", "runtime-swap.js")).href);
  var ensure = (await import(require("url").pathToFileURL(path.join(__dirname, "src", "runtime", "newest-release.js")).href)).ensureNewestRelease;
  var env = o.env || process.env;
  return {
    refresher: swap.createRuntimeRefresher({
      env: env,
      log: function (line) { process.stderr.write("[desk-web] " + line + "\n"); },
      prepare: function (input) {
        return prepareNewerBrowser({ env: env, homeDir: os.homedir(), pluginRoot: path.resolve(__dirname, ".."), running: input.running, newestRelease: ensure });
      }
    })
  };
}

// options: stdin, stdout, signals (an emitter of SIGINT/SIGTERM/SIGHUP), exit, plus the controller's own settings, and
// `refresher` ({ refresher }, as realRefresher builds it) or `refresherFactory` to keep the server current.
function serve(o) {
  var stdin = o.stdin;
  var controller = createController(o);
  // Newest last. A browser stays with the controller that opened it.
  var controllers = [controller];
  var tools = require("./web-catalog.json").tools;
  var pending = [];
  var buffered = "";
  var relayDebugging = [];
  var refresh = o.refresher || null;
  var wanted = o.refresherFactory || null;
  function version() {
    return pluginVersion(controllers[controllers.length - 1].settings.pluginRoot);
  }
  function ownerOf(input) {
    var id = input && input.contextId;
    for (var i = controllers.length - 1; i >= 0; i--) if (typeof id === "string" && (controllers[i].settings.contexts[id] || controllers[i].settings.idleClosed[id] || controllers[i].settings.aliases[id])) return controllers[i];
    return controllers[controllers.length - 1];
  }
  function keepCurrent(opening) {
    if (!refresh && wanted) {
      var factory = wanted;
      wanted = null;
      factory().then(function (made) { refresh = made; keepCurrent(opening); }, function () { /* the server keeps what it has */ });
      return;
    }
    if (!refresh) return;
    var watcher = refresh.refresher;
    watcher.poke({ running: version(), soon: opening });
    var next = watcher.ready ? watcher.take() : null;
    if (next) {
      var from = version();
      controllers.push(next.loaded.controller);
      tools = next.loaded.tools;
      watcher.swapped({ from: from, to: next.loaded.version });
    }
  }
  function dress(name, input, body) {
    if (!refresh || name !== "browser_context" || !input || input.action !== "open" || body.isError) return body;
    try {
      var parsed = JSON.parse(body.content[0].text);
      if (parsed && typeof parsed === "object" && parsed.runtime) {
        parsed.runtime = Object.assign({}, parsed.runtime, refresh.refresher.describe());
        return Object.assign({}, body, { content: [{ type: "text", text: JSON.stringify(parsed) }] });
      }
    } catch (error) { /* the answer is the browser's own, unchanged */ }
    return body;
  }
  function send(id, body) {
    o.stdout.write(JSON.stringify(Object.assign({ jsonrpc: "2.0", id: id }, body)) + "\n");
  }
  // The sweep reads the disk on this thread, so it waits until the host has its tool list: a busy machine can take longer over it than a
  // host allows for the handshake. A call that comes first starts it, and it picks what to close before that call can open anything.
  var swept = null;
  function sweepOnce() {
    if (!swept) swept = controller.sweep();
    return swept;
  }
  function handle(line) {
    var message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      send(null, { error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!message) return;
    var params = message.params || {};
    // browser-front.cjs says what the process it runs in has on.
    if (message.method === "notifications/desk/relay" && Array.isArray(params.debugging)) relayDebugging = params.debugging.map(String);
    if (message.id === undefined) return;
    if (message.method === "initialize") {
      send(message.id, { result: { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desk-web", version: "2.0.0" } } });
    } else if (message.method === "ping") {
      send(message.id, { result: {} });
    } else if (message.method === "tools/list") {
      send(message.id, { result: { tools: tools } });
      setImmediate(sweepOnce);
    } else if (message.method === "tools/call") {
      sweepOnce();
      var input = params.arguments;
      keepCurrent(params.name === "browser_context" && input && input.action === "open");
      var served = ownerOf(input);
      served.settings.relayDebugging = relayDebugging;
      pending.push(served.call(params.name, input).then(function (body) {
        send(message.id, { result: dress(params.name, input, body) });
      }));
    } else {
      send(message.id, { error: { code: -32601, message: "Method not found: " + message.method } });
    }
  }
  // Desk or the host can be gone before a slow call ends. Its answer is then lost, and the browsers still have to be closed.
  o.stdout.on("error", function () {});
  return new Promise(function (resolve) {
    var finishing = null;
    function finish() {
      if (!finishing) {
        finishing = Promise.all(pending.concat([sweepOnce()])).then(function () {
          return Promise.all(controllers.map(function (each) { return each.closeAll(); }));
        });
      }
      return finishing;
    }
    function stop() {
      o.exit(0);
    }
    ["SIGINT", "SIGTERM", "SIGHUP"].forEach(function (signal) {
      o.signals.once(signal, function () {
        finish().then(stop, stop);
      });
    });
    stdin.setEncoding("utf8");
    stdin.on("data", function (chunk) {
      buffered += chunk;
      var lines = buffered.split("\n");
      buffered = lines.pop();
      lines.forEach(function (line) {
        if (line.trim()) handle(line);
      });
    });
    stdin.on("end", function () {
      finish().then(resolve, resolve);
    });
    stdin.resume();
  });
}

module.exports = {
  BROWSER_TOOL_NAMES: BROWSER_TOOL_NAMES,
  PLAYWRIGHT_VERSION: PLAYWRIGHT_VERSION,
  npmCli: npmCli,
  profileRoot: profileRoot,
  copyProfile: copyProfile,
  sessionWarning: sessionWarning,
  processTableCommand: processTableCommand,
  parseProcessTable: parseProcessTable,
  readProcessTable: readProcessTable,
  liveTree: liveTree,
  createController: createController,
  prepareNewerBrowser: prepareNewerBrowser,
  serve: serve,
  run: run
};

/* istanbul ignore next -- the hosts start this with the real process; tests call serve() with their own streams */
function run() {
  var real = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, signals: process, exit: function (code) { process.exit(code); } };
  real.stderr.on("error", function () {});
  real.refresherFactory = function () { return realRefresher(real); };
  return serve(real);
}

/* istanbul ignore next -- Copilot starts this file directly */
if (require.main === module) run();
