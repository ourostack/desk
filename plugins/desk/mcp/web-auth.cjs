"use strict";

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var launch = require("./web-launch.cjs");
var addressOf = launch.addressOf;
var externalScheme = launch.externalScheme;
var isMainNavigation = launch.isMainNavigation;
var sso = require("./web-sso.cjs");
var githubSession = require("./web-github-session.cjs");
var failures = new WeakMap();
// Each read's look (see lookOf), for telling what an action or a wait changed. Never part of a reply.
var looks = new WeakMap();
// Whether a read showed a visible password or one-time-code input, kept apart from snapshot JSON artifacts.
var authPrompts = new WeakMap();

var STYLES = ["display", "visibility", "-webkit-user-modify"];
var TARGET_WAIT_MS = 2000;
var SNAPSHOT_ATTEMPTS = 5;
var SNAPSHOT_SETTLE_MS = 250;
// Refs from this many of the latest reads stay usable: an agent often reads twice (find, then find again) before it
// acts. Every action re-resolves its ref against the page as it is now, so an older ref acts only on its own node.
var REF_READS = 3;
var NAVIGATIONS = ["goto", "go-back", "go-forward", "reload"];
// Commands that only look at the page: a GitHub request that runs meanwhile is the page's own, not something the agent asked for.
var LOOKS = ["snapshot", "find", "wait", "screenshot", "tab-list", "console", "open-app"];
// wait: a bare wait pauses this long; no wait outlasts half the command time or a minute; text is looked for this often.
var WAIT_DEFAULT_MS = 2000;
var WAIT_MAX_MS = 60000;
var WAIT_POLL_MS = 1000;
// A wait for text gives up early once the page has been still this long: no request started or ended and no line of it changed.
var STUCK_MS = 10000;
// A command that acts on the page then reports whether it changed what the last read showed.
var ACTS = ["click", "dblclick", "hover", "check", "uncheck", "select", "press", "fill", "type", "resize", "mousewheel", "wait"].concat(NAVIGATIONS);
// Evidence for a page that never became ready (a screenshot, and the diagnosis of its requests) is given this long at most.
var EVIDENCE_MS = 5000;
// What a reply keeps back from a command's time for the evidence it sends, so a late poll cannot end past the command.
var REPLY_MARGIN_MS = 200;
// After a page tries to open an app, desk-web waits up to WEB_PATH_WAIT_MS for it to move on by itself or show a web
// option, reading it every WEB_PATH_POLL_MS, before it says so; and up to LAUNCH_GRACE_MS after a load for a launch that a page's timer starts a moment late,
// but only on a page that already shows a web option. A navigation waits up to LOAD_GRACE_MS for the load event: a
// launcher that points the page at an app address (Zoom, Teams) can keep it from ever firing, so a navigation returns
// once the response commits and the load is given that long, or LAUNCH_SETTLE_MS once a launch is refused.
var WEB_PATH_WAIT_MS = 3500;
var WEB_PATH_POLL_MS = 400;
var LAUNCH_GRACE_MS = 700;
var LOAD_GRACE_MS = 8000;
var LAUNCH_SETTLE_MS = 500;
// The latest requests a page's recorder keeps.
var RECENT = 200;
var RESOURCE_TYPES = ["document", "script", "stylesheet", "image", "font", "xhr", "fetch", "websocket", "media"];
// Identity providers a page is sent to in order to sign in: a page on one of them is waiting on a sign-in redirect.
var SIGN_IN_HOSTS = ["login.microsoftonline.com", "login.live.com", "login.windows.net", "login.microsoft.com", "accounts.google.com"];
var SIGN_IN_SUFFIXES = [".okta.com", ".auth0.com", ".onelogin.com", ".duosecurity.com"];
var NON_IDP_LABEL = /^(?:www|docs|developer|developers|community|manage|support|status|help|admin(?:-|$))/iu;
var SIGN_IN_PATH = /^\/(?:oauth2?\/authorize|saml2?\/(?:sso|login)|login|signin|sign-in|log-in)(?:\/|$)/iu;
// Mine is the person's own signed-in profile, so no hint here sends the agent to another profile, a fresh browser or a desktop app.
var RELOAD_THEN_WAIT = "run [\"reload\"], then [\"wait\",\"<text you expect>\"]; if it fails the same way, work from another page of the same site, or report what you saw";
// A ref's action shares one deadline of this long, or half the command time if less. Playwright then fails a stalled
// action before the command's own bound closes the context.
var ACTION_MAX_MS = 30000;
// A page this small whose words read as an error is usually a transient error page, worth one reload.
var ERROR_PAGE_CHARS = 20000;
// Text an agent reads in one reply: hosts set aside larger tool output in a file the agent may never open.
var TEXT_BUDGET = 24000;
// One text longer than this reads cut short, so a single long paragraph cannot crowd out the rest of the page.
var LINE_CHARS = 4000;
// A page title is cut to this many characters in a reply.
var TITLE_CHARS = 200;
var ERROR_PAGE = /\b(?:oops|something went wrong|unknown error|an error occurred|try again later)\b/i;
// A large store product page has about 18,000 nodes and 250,000 native values.
var MAX_NODES = 100000;
var MAX_VALUES = 2000000;
var RETRIED = ["AUTH_SNAPSHOT_INVALIDATED"];
var EDITS = ["type", "fill", "press"];
var EDITABLE = ["read-write", "read-write-plaintext-only"];
// Runs in the page: whether a field or editing host now holds the text (all of it for fill, some of it for type).
var HOLDS = function (node, input) {
  var flat = function (value) { return String(value || "").replace(/\s+/g, " ").trim(); };
  var current = flat(node.isContentEditable || typeof node.value !== "string" ? node.innerText : node.value);
  return input[1] === "fill" ? current === flat(input[0]) : current.indexOf(flat(input[0])) !== -1;
};
// Runs in the page: whether keys typed now reach the node (it, or an element inside it, has its document's focus and
// that document has the window's).
var FOCUSED = function (node) {
  var doc = node.ownerDocument;
  var active = doc.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
  var inside = false;
  for (var at = active; at && !inside; at = at.getRootNode().host) inside = at === node || node.contains(at);
  return doc.hasFocus() && inside;
};
var EMBEDDED = new Set(["IFRAME", "FRAME", "FENCEDFRAME", "PORTAL", "OBJECT", "EMBED"]);
var EXCLUDED = new Set(["HEAD", "SCRIPT", "STYLE", "TEMPLATE", "META", "LINK", "NOSCRIPT"]);
var ROLES = { INPUT: "textbox", TEXTAREA: "textbox", BUTTON: "button", A: "link", SELECT: "combobox", OPTION: "option", FORM: "form", H1: "heading", H2: "heading", H3: "heading" };
var ARITY = {
  snapshot: [1, 2], find: [2, 2], goto: [2, 2], "go-back": [1, 1], "go-forward": [1, 1], reload: [1, 1],
  click: [2, 2], dblclick: [2, 2], fill: [3, 3], type: [3, 3], press: [2, 3], select: [3, 3], wait: [1, 3],
  check: [2, 2], uncheck: [2, 2], hover: [2, 2], "tab-list": [1, 1], "tab-new": [1, 1],
  "tab-close": [1, 2], "tab-select": [2, 2], resize: [3, 3], mousewheel: [3, 3], screenshot: [1, 3], "open-app": [1, 1],
  eval: [2, 3], "run-code": [2, 2], console: [1, 2], keydown: [2, 2], keyup: [2, 2], mousemove: [3, 3], mousedown: [1, 2], mouseup: [1, 2],
  upload: [3, 64], "dialog-accept": [1, 2], "dialog-dismiss": [1, 1],
  "localstorage-list": [1, 1], "localstorage-get": [2, 2], "localstorage-set": [3, 3], "localstorage-delete": [2, 2], "localstorage-clear": [1, 1],
  "sessionstorage-list": [1, 1], "sessionstorage-get": [2, 2], "sessionstorage-set": [3, 3], "sessionstorage-delete": [2, 2], "sessionstorage-clear": [1, 1]
};
// The commands that act on the page itself and need no read of it first.
var RAW = ["eval", "run-code", "console", "keydown", "keyup", "mousemove", "mousedown", "mouseup", "upload", "dialog-accept", "dialog-dismiss",
  "localstorage-list", "localstorage-get", "localstorage-set", "localstorage-delete", "localstorage-clear",
  "sessionstorage-list", "sessionstorage-get", "sessionstorage-set", "sessionstorage-delete", "sessionstorage-clear"];
// Runs in the page: what an eval script's value comes to, [value, element]: a function is called with the element, anything else is the answer.
var CALL = function (given) { return typeof given[0] === "function" ? given[0](given[1]) : given[0]; };
// Runs in the page: one localStorage or sessionStorage operation, [kind, operation, key, value].
var STORE = function (input) {
  var store = input[0] === "local" ? window.localStorage : window.sessionStorage;
  if (input[1] === "list") {
    var all = {};
    for (var i = 0; i < store.length; i++) all[store.key(i)] = store.getItem(store.key(i));
    return all;
  }
  if (input[1] === "get") return store.getItem(input[2]);
  if (input[1] === "set") store.setItem(input[2], input[3]);
  if (input[1] === "delete") store.removeItem(input[2]);
  if (input[1] === "clear") store.clear();
  return null;
};
// A ref is bound this many times when the page keeps moving it between the read and the browser's confirmation.
var BIND_ATTEMPTS = 3;
// Mine is the operator's own workspace, so a snapshot or screenshot hides only real secrets: a password field, a
// one-time-code field, or a value that looks like a token. A screenshot blurs them (never a filled box), in every frame.
var BLUR_SECRETS = "input[type=password], input[autocomplete~=one-time-code], [data-desk-blur] { filter: blur(8px) !important; }";
// Runs in each frame to mark the token-looking values the stylesheet cannot select; the marks are removed after the picture.
function markTokens(on) {
  var found = 0;
  document.querySelectorAll(on ? "input, textarea" : "[data-desk-blur]").forEach(function (field) {
    if (!on) { field.removeAttribute("data-desk-blur"); return; }
    if (/^[\w.+=~%-]{32,}$/u.test(field.value) && /\d/u.test(field.value) && /[A-Za-z]/u.test(field.value)) { field.setAttribute("data-desk-blur", ""); found++; }
  });
  return found;
}

var COMMANDS = "snapshot [--interactive | --save] / find <text> / goto <url> / go-back / go-forward / reload / wait [<seconds> | <text> | --gone <text>] / " +
  "click, dblclick, hover, check or uncheck <ref> / fill or type <ref> <text> / press [<ref>] <key> / select <ref> <value> / " +
  "mousewheel <dx> <dy> / resize <width> <height> / screenshot [<ref>] [--full] / tab-list / tab-new / tab-select <index> / tab-close [<index>] / " +
  "eval <function or expression> [<ref>] / run-code <async function of page> / console [<level>] / keydown or keyup <key> / mousemove <x> <y> / " +
  "mousedown or mouseup [<button>] / upload <ref> <file>... / dialog-accept [<text>] / dialog-dismiss / " +
  "localstorage-list|get|set|delete|clear and sessionstorage-list|get|set|delete|clear [<key> [<value>]]";
var SNAPSHOT_LOOK = "run [\"snapshot\"] to see the page as it is now";
var SNAPSHOT_AGAIN = "act on a ref from that snapshot";
var REPEATS = "if the same refusal repeats, open a new context with browser_context";
var CHANGING = "the page was changing while it was read";
// Each failure's parts: what probably happened, how to look further, and how to keep working. An agent may run any command
// and any page script: these are only things that went wrong.
var FAILURES = {
  AUTH_COMMAND_UNKNOWN: { thing: "browser command", probably: "mine has no command by that name", look: "the commands mine runs are " + COMMANDS, keepWorking: "run one of them, or use eval or run-code for anything they do not cover" },
  AUTH_SCRIPT_FAILED: { thing: "browser script", probably: "the script you ran threw an error or did not finish", look: "the error the script gave follows, and " + SNAPSHOT_LOOK, keepWorking: "fix the script and run it again; this context is still open" },
  AUTH_ARGUMENTS_REFUSED: { thing: "browser command", probably: "the arguments do not fit that command", look: "check them against the commands mine runs: " + COMMANDS + ". A wait is 1 to 60 seconds (or 100 to 60000 ms), or up to 200 characters of text", keepWorking: "run the command again with corrected arguments" },
  AUTH_TARGET_REFUSED: { thing: "browser element", probably: "that ref is not from one of the last " + REF_READS + " reads of this tab, or its element has gone", look: SNAPSHOT_LOOK, keepWorking: SNAPSHOT_AGAIN },
  AUTH_SNAPSHOT_INVALIDATED: { thing: "browser element", probably: "the page replaced that element, or navigated, since it was read", look: SNAPSHOT_LOOK, keepWorking: SNAPSHOT_AGAIN + "; while a page loads, use [\"wait\",\"<text you expect>\"]" },
  AUTH_FRAME_COVERAGE_REFUSED: { thing: "browser page", probably: CHANGING + ", so one of its frames was left out of the read", look: "run [\"wait\",\"2\"] (or wait for text you expect) so the page settles", keepWorking: "then try again; if it repeats, open the frame's own page with goto" },
  AUTH_FOCUS_MOVED: { thing: "browser element", probably: "something else on the page took the keyboard focus, so typing stopped before the next key, and the field may hold part of the text", look: SNAPSHOT_LOOK + ", and check the field", keepWorking: "then type into the field's ref again" },
  AUTH_ACTION_FAILED: { thing: "browser element", probably: "the action on that ref did not complete", look: SNAPSHOT_LOOK + ", and check the ref is the control you mean and is enabled", keepWorking: SNAPSHOT_AGAIN + "; for a key, use a name such as Enter, Tab or Control+a" },
  AUTH_ACTION_COVERED: { thing: "browser element", probably: "something else on the page is probably covering that control, such as a tooltip, menu or hover card", look: "run [\"find\",\"<text>\"] to see what covers it", keepWorking: "this context is still open; press [\"press\",\"Escape\"] or click what covers it, then act on a fresh ref from [\"snapshot\"]" },
  AUTH_ACTION_NOT_READY: { thing: "browser element", probably: "that control was not ready: probably hidden, still moving, or disabled", look: SNAPSHOT_LOOK + " to see whether it is visible and enabled", keepWorking: "this context is still open; if the page is still changing, run [\"wait\",\"2\"] first, then act on a fresh ref" },
  AUTH_ACTION_TIMEOUT: { thing: "browser element", probably: "that control did not respond in time", look: SNAPSHOT_LOOK, keepWorking: "this context is still open; act on a fresh ref from it, and if the page keeps stalling, run [\"wait\",\"2\"] first" },
  AUTH_TARGET_KIND_REFUSED: { thing: "browser element", probably: "that element cannot be acted on in mine", look: SNAPSHOT_LOOK, keepWorking: SNAPSHOT_AGAIN + ", choosing its labelled parent or another control" },
  AUTH_OUTPUT_TOO_LARGE: { thing: "browser page", probably: "the page is too large to read whole", look: "a narrower page, such as a single item or chat, is small enough to read", keepWorking: "go to it with goto, or close panels you do not need" },
  AUTH_DOCUMENT_REFUSED: { thing: "browser page", probably: "this page is not an ordinary HTML document mine can read", look: "the page's HTML address is the form mine can read", keepWorking: "go to that address with goto, or use [\"screenshot\"]" },
  AUTH_SCREENSHOT_FAILED: { thing: "browser page", probably: "the screenshot did not finish", look: "run [\"wait\",\"2\"]", keepWorking: "then try again; for one part of the page, pass a ref from a snapshot" },
  AUTH_TAB_ACTION_FAILED: { thing: "browser tab", probably: "the tab action did not finish safely", look: "run [\"tab-list\"] to see the tabs", keepWorking: "then try again" },
  AUTH_TAB_REFUSED: { thing: "browser tab", probably: "there is no such open tab", look: "run [\"tab-list\"] to see the open tabs", keepWorking: "use an index from it with tab-select or tab-close" },
  AUTH_TIMEOUT: { thing: "browser command", probably: "the command ran out of time (often a page that kept loading, or a control that never became clickable), so this context was closed", look: "open a new context with browser_context, then [\"snapshot\"]", keepWorking: "start again from the page you were on; keep waits under a minute" },
  AUTH_TIMEOUT_CLOSE_FAILED: { thing: "browser context", probably: "the command ran out of time and its context did not close cleanly", look: "call desk_doctor to see Desk's runtime state", keepWorking: "open a new context with browser_context" },
  AUTH_CONTEXT_REFUSED: { thing: "browser context", probably: "this context, or its selected tab, is closed", look: "run [\"tab-list\"] to see whether any tabs are open", keepWorking: "if tabs are open, select one with tab-select; otherwise open a new context with browser_context" },
  AUTH_READER_REFUSED: { thing: "browser tab", probably: "the tab was replaced or closed", look: "run [\"tab-list\"] to see the open tabs", keepWorking: "select a tab, then run [\"snapshot\"]" },
  AUTH_READER_SETUP_FAILED: { thing: "browser tab", probably: "the tab was not ready to be read yet", look: "run [\"wait\",\"2\"]", keepWorking: "then run [\"snapshot\"]; if it repeats, open a new context with browser_context" },
  AUTH_READER_CLEANUP_FAILED: { thing: "browser tab", probably: "the tab's reader was not released cleanly, so its cleanup is not confirmed", look: "call desk_doctor to see Desk's runtime state", keepWorking: "open a new context with browser_context" },
  AUTH_NATIVE_DATA_INVALID: { thing: "browser page", probably: "the browser returned page data that fails mine's checks", look: SNAPSHOT_LOOK, keepWorking: REPEATS },
  AUTH_HANDLE_CLEANUP_FAILED: { thing: "browser element", probably: "an element handle was not released, so its cleanup is not confirmed", look: "call desk_doctor to see Desk's runtime state", keepWorking: "close the context with browser_context, then open a new one" },
  AUTH_STAGE_IDENTITY_REFUSED: { thing: "browser output", probably: "the staged output file changed before mine read it, so mine refused it", look: "call desk_doctor to see Desk's runtime state", keepWorking: "run the command again" },
  AUTH_STAGE_CLOSE_FAILED: { thing: "browser output", probably: "the staged output file was not closed cleanly", look: "call desk_doctor to see Desk's runtime state", keepWorking: "run the command again" },
  AUTH_SNAPSHOT_FAILED: { thing: "browser page", probably: "the snapshot did not finish safely", look: SNAPSHOT_LOOK, keepWorking: REPEATS },
  AUTH_ARTIFACT_CLEANUP_FAILED: { thing: "browser output", probably: "a temporary output file was kept because it was not removed", look: "call desk_doctor to see Desk's runtime state", keepWorking: "close the context with browser_context and open a new one" },
  AUTH_OPERATION_FAILED: { thing: "browser command", probably: "the command did not finish safely", look: SNAPSHOT_LOOK, keepWorking: REPEATS },
  AUTH_CLOSE_FAILED: { thing: "browser context", probably: "the browser's cleanup is not confirmed, so its files were kept", look: "call desk_doctor to see Desk's runtime state", keepWorking: "if it repeats, report it with desk_doctor" }
};
var GENERAL_FAILURE = { thing: "browser command", probably: "mine did not complete this command safely", look: SNAPSHOT_LOOK, keepWorking: REPEATS };
var CLEANUP_MARK = "; retained cleanup uncertainty: ";

// The same rules as Ouro AX's errorLine (desk-failure.js uses it for the other Desk failures). This file loads synchronously
// and cannot import that ESM kit, so the rules are written here.
function sentence(text) {
  return text.trim().replace(/[.\s]+$/, "");
}

// The code leads the line, so callers can match it. `code` may carry retained cleanup codes after CLEANUP_MARK.
function fail(code, applied, detail) {
  var codes = String(code).split(CLEANUP_MARK);
  var primary = codes[0];
  var entry = FAILURES[primary] || GENERAL_FAILURE;
  var probably = entry.probably +
    (applied ? ", and the action may have applied and its output was refused" : "") +
    (codes.length > 1 ? " (retained cleanup uncertainty: " + codes.slice(1).join(", ") + ")" : "");
  var problem = probably + "; to look further, " + entry.look + "; to file a bug with its evidence, call friction_add with {\"error_code\":\"" +
    primary.toLowerCase() + "\"}; " + entry.keepWorking;
  var detailNote = detail ? " The script said: " + String(detail).slice(0, 1000) : "";
  var message = (primary + ": desk-web: " + entry.thing + ": " + sentence(problem) + "." + detailNote).replace(/\s*[\r\n]+\s*/g, " ");
  var error = new Error(message);
  error.plain = true;
  error.authCode = code;
  failures.set(error, Object.freeze({ code: code, primaryCode: primary, message: message }));
  return error;
}

// A note counts as read by a call that arrived after the reply carrying it went out. Calls sent together all arrive first,
// so none of them is "the same call again". Every server call is one turn; `notes` are the ones its reply carries.
var moment = 0;
function startTurn() {
  return { at: ++moment, notes: [] };
}
function endTurn(turn) {
  moment++;
  turn.notes.forEach(function (note) { note.sent = note.sent || moment; });
}
function hasRead(turn, note) {
  return Boolean(note && note.sent < turn.at);
}

// What an agent is told when GitHub requests that touch the shared session were held back. `held` lists each { kind, address }.
function githubNote(held) {
  function every(key) { return Array.from(new Set(held.map(function (request) { return request[key]; }))); }
  var kinds = every("kind").join(" or ");
  return "Run that step again only if it was meant to " + kinds + ": Desk held back its GitHub request. Everything else the step did has already happened, " +
    "so running it again does that a second time. This browser is a copy of the person's and shares their live GitHub session, so a request to " + kinds +
    " here can sign them out in their own browser. Held back: " + every("address").join(", ") +
    ". From your next action in this browser on, requests to " + kinds + " go through, including ones a page makes by itself. To leave their session alone, use gh or the GitHub API, " +
    "the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) for another account or single sign-on, or browser: \"fresh\" for a sign-in of its own.";
}

function heldGitHub(note) {
  var error = Object.assign(new Error(note), { plain: true, authCode: "AUTH_GITHUB_SESSION_PROTECTED" });
  failures.set(error, Object.freeze({ code: "AUTH_GITHUB_SESSION_PROTECTED", message: note }));
  return error;
}

function knownFailure(error) {
  return error && typeof error === "object" && failures.has(error);
}

function safeFailure(error) {
  return error && typeof error === "object" ? failures.get(error) : undefined;
}

// Playwright's wording for why an action could not run. Only these fixed substrings are matched: its text can carry page
// content, so it is never returned.
function actionTimeoutFailure(error) {
  var text = String(error.message);
  var code = text.indexOf("intercepts pointer events") !== -1 ? "AUTH_ACTION_COVERED" :
    /not visible|not stable|not enabled|disabled/.test(text) ? "AUTH_ACTION_NOT_READY" : "AUTH_ACTION_TIMEOUT";
  return fail(code, true);
}

function sameStage(expected, current) {
  return expected && current.isFile() && expected.dev === current.dev && expected.ino === current.ino &&
    current.nlink === 1n && typeof current.dev === "bigint" && current.dev >= 0n &&
    typeof current.ino === "bigint" && current.ino > 0n;
}

function requireTrue(value, code) {
  if (!value) throw fail(code || "AUTH_NATIVE_DATA_INVALID");
}

function dataOnly(value, budget) {
  budget = budget || { nodes: 0, chars: 0, active: new WeakSet() };
  requireTrue(++budget.nodes <= MAX_VALUES, "AUTH_OUTPUT_TOO_LARGE");
  if (typeof value === "string") {
    budget.chars += value.length;
    requireTrue(value.length <= 1048576 && budget.chars <= 16777216, "AUTH_OUTPUT_TOO_LARGE");
    return;
  }
  if (typeof value === "number") { requireTrue(Number.isFinite(value)); return; }
  if (value === null || typeof value === "boolean" || value === undefined) return;
  requireTrue(typeof value === "object");
  var prototype = Object.getPrototypeOf(value);
  requireTrue(prototype === null || prototype === Object.prototype || (Array.isArray(value) && prototype === Array.prototype));
  requireTrue(!budget.active.has(value));
  budget.active.add(value);
  try {
    if (Array.isArray(value)) {
      requireTrue(value.length <= MAX_VALUES);
      for (var i = 0; i < value.length; i++) requireTrue(Object.prototype.hasOwnProperty.call(value, i));
    }
    Object.values(Object.getOwnPropertyDescriptors(value)).forEach(function (descriptor) {
      requireTrue(Object.prototype.hasOwnProperty.call(descriptor, "value"));
      dataOnly(descriptor.value, budget);
    });
  } finally { budget.active.delete(value); }
}

function integer(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

// What an element is, for re-resolving a ref on a page that kept changing elsewhere: its name, its attributes other
// than presentation (class, style), and its subtree's element names and text, the page's shadow roots included. Child
// frames and template content are never read, and the hash never leaves the process.
var PRESENTATION = ["class", "style"];
function fingerprint(raw) {
  var hash = crypto.createHash("sha256");
  (function walk(node) {
    var attrs = node.attributes || [];
    var kept = [];
    for (var i = 0; i + 1 < attrs.length; i += 2) if (PRESENTATION.indexOf(attrs[i]) === -1) kept.push(attrs[i], attrs[i + 1]);
    hash.update(JSON.stringify([node.nodeType, node.nodeName, node.nodeType === 3 ? node.nodeValue : "", kept]));
    if (EMBEDDED.has(node.nodeName)) return;
    (node.children || []).forEach(walk);
    (node.shadowRoots || []).forEach(function (root) { if (root.shadowRootType !== "user-agent") walk(root); });
    hash.update(")");
  })(raw);
  return hash.digest("hex");
}

// The DOM as the browser names it (DOM.getDocument with pierce), for the CSS path each ref binds by. A same-process
// child frame's document is walked from its owner, with paths from that document's own root; `chain` lists the frame
// owners between the read's top document and a node, outermost first.
function inspect(root) {
  dataOnly(root);
  var nodes = new Map();
  var controls = new Set();
  var closedIn = [];
  function walk(node, parent, cssPath, shadow, doc, chain, reach) {
    requireTrue(node && integer(node.backendNodeId, 1, Number.MAX_SAFE_INTEGER) && !nodes.has(node.backendNodeId));
    requireTrue(integer(node.nodeType, 1, 12) && typeof node.nodeName === "string");
    var frame = EMBEDDED.has(node.nodeName);
    requireTrue(frame || !node.contentDocument, "AUTH_FRAME_COVERAGE_REFUSED");
    var children = node.children || [];
    requireTrue(Array.isArray(children));
    if (node.childNodeCount !== undefined) requireTrue(node.childNodeCount === children.length);
    var entry = { id: node.backendNodeId, type: node.nodeType, name: node.nodeName, parent: parent, path: cssPath, shadow: shadow,
      raw: node, doc: doc, chain: chain, reach: reach && !shadow };
    nodes.set(entry.id, entry);
    if (entry.name === "INPUT" || entry.name === "TEXTAREA") controls.add(entry.id);
    if (frame) {
      if (typeof node.frameId === "string" && node.frameId) entry.frameId = node.frameId;
      // A frame owner's fallback content is never rendered; the document it shows is read in its place.
      if (node.contentDocument) {
        var inner = node.contentDocument;
        requireTrue(inner && inner.nodeType === 9, "AUTH_FRAME_COVERAGE_REFUSED");
        walk(inner, entry.id, "", false, inner.backendNodeId, chain.concat([entry.id]), entry.reach && Boolean(cssPath));
      }
      return;
    }
    var ordinal = new Map();
    children.forEach(function (child) {
      var childPath = cssPath;
      if (child.nodeType === 1) {
        var tag = child.nodeName.toLowerCase();
        requireTrue(/^[a-z][a-z0-9-]*$/.test(tag), "AUTH_TARGET_KIND_REFUSED");
        ordinal.set(tag, (ordinal.get(tag) || 0) + 1);
        childPath = (cssPath ? cssPath + " > " : "") + tag + ":nth-of-type(" + ordinal.get(tag) + ")";
      }
      walk(child, entry.id, childPath, shadow, doc, chain, reach);
    });
    (node.shadowRoots || []).forEach(function (shadowRoot) {
      // Browser-internal trees (form controls, media controls, details, SVG use) are absent from
      // DOMSnapshot, so they are never rendered; control values come from the native value fields.
      if (shadowRoot.shadowRootType === "user-agent") return;
      // A closed root reads like an open one (its text redacted, no refs), but a picture's blur cannot reach into it.
      if (shadowRoot.shadowRootType !== "open") closedIn.push(entry.name.toLowerCase());
      entry.host = true;
      walk(shadowRoot, entry.id, undefined, true, doc, chain, reach);
    });
    // Template content is inert, excluded from rendering and absent from DOMSnapshot; only its fragment is recorded.
    if (node.templateContent) inert(node.templateContent, entry.id);
  }
  function inert(fragment, parent) {
    requireTrue(fragment && integer(fragment.backendNodeId, 1, Number.MAX_SAFE_INTEGER) && !nodes.has(fragment.backendNodeId));
    requireTrue(fragment.nodeType === 11);
    nodes.set(fragment.backendNodeId, { id: fragment.backendNodeId, type: 11, name: fragment.nodeName, parent: parent, shadow: false });
  }
  requireTrue(root && root.nodeType === 9, "AUTH_DOCUMENT_REFUSED");
  walk(root, 0, "", false, root.backendNodeId, [], true);
  return { root: root.backendNodeId, nodes: nodes, controls: controls, closedIn: closedIn };
}

// Unrendered (display: none) nodes have no layout row, so no computed style. -webkit-user-modify is inherited
// and only contenteditable changes it in markup, so they take their nearest styled ancestor's mode.
function editingMode(styled, css, attrs, parentMode) {
  if (styled) return css.length === STYLES.length ? css[2] : "unknown";
  var editable = attrs.has("contenteditable") ? attrs.get("contenteditable").toLowerCase() : undefined;
  return editable === "false" ? "read-only" : editable !== undefined ? "read-write" : parentMode || "unknown";
}

// A document whose root element has no layout has not rendered: nothing in it is on screen, and each node takes no mode
// of its own, so each would read as redacted. Only a root that lays out its children (display: contents keeps their
// boxes) can have a laid-out descendant, so one anywhere means the page did render.
function unrenderedDocument(document) {
  var root = document.children.find(function (child) { return child.type === 1; });
  return Boolean(root) && root.css.length !== 3 && !laidOut(root);
}
function laidOut(row) { return row.css.length === 3 || row.children.some(laidOut); }

// Whether a native input asks for an authentication secret (password or one-time code).
function authControl(attrs) {
  var type = (attrs.get("type") || "").toLowerCase();
  return type === "password" || /(?:^|\s)one-time-code(?:\s|$)/iu.test(attrs.get("autocomplete") || "");
}

// Whether an auth input is an interactive sign-in prompt (excluding readonly/disabled secret displays, autofill decoys, and new-password forms).
function signInControl(attrs) {
  return authControl(attrs) &&
    !attrs.has("disabled") &&
    !attrs.has("readonly") &&
    (attrs.get("aria-hidden") || "").toLowerCase() !== "true" &&
    !/(?:^|\s)new-password(?:\s|$)/iu.test(attrs.get("autocomplete") || "");
}

// Whether a native control holds a real secret: a password, a one-time code, or a token-looking value.
function secretControl(value, attrs) {
  return authControl(attrs) || (/^[\w.+=~%-]{32,}$/u.test(value) && /\d/u.test(value) && /[A-Za-z]/u.test(value));
}

// One DOMSnapshot capture is one instant of the page: every value and every text in it are from the same moment, so a
// read needs nothing but the capture to protect what it shows. The DOM read (`scope`) only names the paths refs bind
// by; a node one read has and the other lacks (the page changed between them) is shown without a ref, or not at all.
// `outside` holds the captures of out-of-process child frames, each with its own DOM read and frame id; each is shown
// inside the frame owner whose frame id it carries. Every value typed anywhere in the page is scrubbed everywhere.
function prepare(packet, scope, frameId, nextRef, outside) {
  var secrets = new Set();
  var budget = { rows: 0 };
  // Whitespace alone protects nothing and would blank every space in the page.
  function secret(value) { if (value && /\S/u.test(value)) secrets.add(value); }
  var main = rowsOf(packet, scope, frameId, undefined, secret, budget);
  var linked = new Map();
  var reads = [];
  (outside || []).forEach(function (frame) {
    requireTrue(frame && typeof frame.frameId === "string" && frame.scope, "AUTH_FRAME_COVERAGE_REFUSED");
    // Two captures claiming one frame contradict each other: neither is shown, and both are still scrubbed.
    var read = rowsOf(frame.packet, frame.scope, frame.frameId, frame.key, secret, budget);
    reads.push(read);
    linked.set(frame.frameId, linked.has(frame.frameId) ? null : read);
  });
  // The document root must be the one the DOM read named; otherwise the page navigated between the two reads.
  requireTrue(main.rows[0].id === scope.root, "AUTH_SNAPSHOT_INVALIDATED");
  [main].concat(Array.from(linked.values()).filter(Boolean)).forEach(function (read) {
    read.rows.forEach(function (row) {
      if (!row.frame || row.content || row.framed) return;
      var owner = read.scope.nodes.get(row.id);
      var inner = owner && owner.frameId ? linked.get(owner.frameId) : undefined;
      if (inner && !inner.claimed) { inner.claimed = true; row.content = inner.rows[0]; }
    });
  });
  function scrub(value) {
    var matches = [];
    secrets.forEach(function (secret) {
      var index = value.indexOf(secret);
      while (index !== -1) {
        requireTrue(matches.length < 200000, "AUTH_OUTPUT_TOO_LARGE");
        matches.push([index, index + secret.length]);
        index = value.indexOf(secret, index + 1);
      }
    });
    if (!matches.length) return value;
    matches.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
    var result = "";
    var copied = 0;
    var start = matches[0][0];
    var end = matches[0][1];
    matches.slice(1).forEach(function (match) {
      if (match[0] <= end) { end = Math.max(end, match[1]); return; }
      result += value.slice(copied, start) + "[redacted]";
      copied = end;
      start = match[0];
      end = match[1];
    });
    return result + value.slice(copied, start) + "[redacted]" + value.slice(end);
  }
  var targets = [];
  var frames = 0;
  var authPrompt = false;
  function render(row) {
    if (row.excluded) return null;
    // Only what the page renders is read: text with no layout, or hidden, is not on screen (Teams keeps a hidden
    // "Oops, unknown error!" template in its DOM that would read as a failure).
    if (row.type === 3) return shown(row) || listed(row) ? { role: "text", text: row.opaque ? "[redacted]" : scrub(row.value) } : null;
    if (row.type !== 1 && row.type !== 9) return null;
    if (row.type === 9 && unrenderedDocument(row)) return { role: "document", visible: false, children: [{ role: "text", text: "[not rendered]" }] };
    var node = { role: ROLES[row.name] || (row.type === 9 ? "document" : "generic"), children: [] };
    var visible = shown(row);
    node.visible = visible;
    if (row.authField && visible) authPrompt = true;
    if (!row.opaque && row.attrs.has("aria-label")) node.name = scrub(row.attrs.get("aria-label"));
    if (row.name === "INPUT" && !row.shadow && row.attrs.has("aria-label") && row.css[2] === "read-only" && !(row.parent && row.parent.opaque)) {
      node.name = scrub(row.attrs.get("aria-label"));
    }
    // A rich-text editor's host (Teams' composer) is a textbox an agent can find by its author label; what was typed
    // in it stays redacted, and so does a label that repeats it.
    if (row.type === 1 && !row.shadow && EDITABLE.indexOf(row.modify) !== -1 && !(row.parent && EDITABLE.indexOf(row.parent.modify) !== -1)) {
      node.role = "textbox";
      if (row.attrs.has("aria-label")) node.name = scrub(row.attrs.get("aria-label"));
    }
    var inspected = row.read.scope.nodes.get(row.id);
    if (nextRef && row.type === 1 && visible && !row.shadow && inspected && inspected.path && inspected.reach && inspected.doc === row.doc) {
      node.ref = "e" + nextRef();
      // Keys typed into a node inside a rich-text editor go to its editing host: the outermost editable ancestor.
      var host = row;
      while (EDITABLE.indexOf(host.modify) !== -1 && host.parent && !host.parent.shadow && EDITABLE.indexOf(host.parent.modify) !== -1) host = host.parent;
      targets.push({ ref: node.ref, path: inspected.path, id: row.id, host: EDITABLE.indexOf(row.modify) !== -1 ? host.id : row.id, key: row.read.key });
    }
    if (row.frame) {
      node.role = "frame";
      if (node.name === undefined && !row.opaque && row.attrs.has("title")) node.name = scrub(row.attrs.get("title"));
      var inner = row.content ? render(row.content) : null;
      if (inner) node.children.push(inner);
      else frames++;
    } else if (row.name === "INPUT" || row.name === "TEXTAREA") {
      node.children.push({ role: "text", text: row.opaque ? "[redacted]" : scrub(row.typed || "") });
    } else {
      row.children.forEach(function (child) {
        var rendered = render(child);
        if (rendered) node.children.push(rendered);
      });
      if (row.opaque && !node.children.length) node.children.push({ role: "text", text: "[redacted]" });
    }
    // An element that is not on screen and holds nothing that is is left out (display: contents keeps its shown
    // children); a hidden control or private region still shows as redacted.
    if (row.type === 1 && !visible && !row.frame && !node.children.length && !listed(row)) return null;
    return node;
  }
  function shown(row) { return row.css.length === 3 && row.css[0] !== "none" && ["hidden", "collapse"].indexOf(row.css[1]) === -1; }
  // A dropdown's options (and a list box's option text) have no layout of their own, yet they are what a shown select
  // offers; only an option styled away is left out.
  function listed(row) {
    if (row.css.length === 3 || !row.parent) return false;
    var up = row.parent;
    while (up.parent && ["OPTION", "OPTGROUP"].indexOf(up.name) !== -1 && (up.css.length !== 3 || shown(up))) up = up.parent;
    return up.name === "SELECT" && shown(up);
  }
  try {
    var tree = render(main.rows[0]);
    dataOnly(tree);
    var top = packet.documents[0];
    var title = packet.strings[top.title];
    var place = packet.strings[top.documentURL];
    return {
      tree: tree, targets: targets, frames: frames, place: place, unrendered: unrenderedDocument(main.rows[0]), authPrompt: authPrompt,
      page: { url: pageAddress(place), title: typeof title === "string" ? scrub(title).replace(/\s+/gu, " ").trim().slice(0, TITLE_CHARS) : "" }
    };
  } finally {
    secrets.clear();
  }
}

// Every document of one capture as rows, checked against the native contract, with each value that may have been
// typed handed to `secret` before anything is rendered. Same-process child documents hang from their frame owners.
function rowsOf(packet, scope, frameId, key, secret, budget) {
  dataOnly(packet);
  requireTrue(Array.isArray(packet.documents) && packet.documents.length >= 1, "AUTH_DOCUMENT_REFUSED");
  requireTrue(Array.isArray(packet.strings));
  var strings = packet.strings;
  var read = { scope: scope, key: key, rows: [] };
  function text(index, empty) {
    requireTrue(integer(index, empty === false ? 0 : -1, strings.length - 1));
    if (index === -1) return "";
    requireTrue(typeof strings[index] === "string");
    return strings[index];
  }
  requireTrue(text(packet.documents[0].frameId, false) === frameId, "AUTH_DOCUMENT_REFUSED");
  function sparse(field, size) {
    requireTrue(field && Array.isArray(field.index));
    requireTrue(Array.isArray(field.value) && field.index.length === field.value.length);
    var result = new Map();
    field.index.forEach(function (index, offset) {
      requireTrue(integer(index, 0, size - 1) && !result.has(index));
      result.set(index, text(field.value[offset]));
    });
    return result;
  }
  function attributesOf(attributes) {
    requireTrue(Array.isArray(attributes) && attributes.length % 2 === 0);
    var attrs = new Map();
    for (var a = 0; a < attributes.length; a += 2) {
      var name = text(attributes[a], false);
      requireTrue(!attrs.has(name));
      attrs.set(name, text(attributes[a + 1]));
    }
    return attrs;
  }
  function styles(layout, size) {
    requireTrue(layout && Array.isArray(layout.nodeIndex) && Array.isArray(layout.styles) &&
      layout.nodeIndex.length === layout.styles.length);
    var result = new Map();
    layout.nodeIndex.forEach(function (index, offset) {
      requireTrue(integer(index, 0, size - 1));
      var row = layout.styles[offset];
      requireTrue(Array.isArray(row) && (row.length === 0 || row.length === STYLES.length));
      var values = row.map(function (value) { return text(value); });
      // One node can own several layout objects (inline continuations, anonymous wrappers); their styles must agree.
      if (result.has(index)) requireTrue(JSON.stringify(result.get(index)) === JSON.stringify(values));
      else result.set(index, values);
    });
    return result;
  }
  var ids = new Set();
  var documents = packet.documents.map(function (document, d) {
    // A child document that breaks the native contract cannot be scrubbed, so nothing of the page is shown.
    var coverage = d === 0 ? "AUTH_NATIVE_DATA_INVALID" : "AUTH_FRAME_COVERAGE_REFUSED";
    var table = document && document.nodes;
    requireTrue(table && Array.isArray(table.nodeType), coverage);
    var count = table.nodeType.length;
    budget.rows += count;
    requireTrue(count > 0 && count <= MAX_NODES && budget.rows <= MAX_NODES * 4, count > 0 ? "AUTH_OUTPUT_TOO_LARGE" : coverage);
    ["parentIndex", "nodeName", "nodeValue", "backendNodeId", "attributes"].forEach(function (name) {
      requireTrue(Array.isArray(table[name]) && table[name].length === count, coverage);
    });
    var input = sparse(table.inputValue, count);
    var textarea = sparse(table.textValue, count);
    var shadows = sparse(table.shadowRootType, count);
    var owners = table.contentDocumentIndex;
    requireTrue(owners && Array.isArray(owners.index) && Array.isArray(owners.value) &&
      owners.index.length === owners.value.length, "AUTH_FRAME_COVERAGE_REFUSED");
    var style = styles(document.layout, count);
    var rows = [];
    for (var i = 0; i < count; i++) {
      var id = table.backendNodeId[i];
      requireTrue(integer(id, 1, Number.MAX_SAFE_INTEGER) && !ids.has(id));
      ids.add(id);
      requireTrue(integer(table.nodeType[i], 1, 12) && integer(table.parentIndex[i], i === 0 ? -1 : 0, i - 1), coverage);
      var name = text(table.nodeName[i], false);
      var parent = i === 0 ? null : rows[table.parentIndex[i]];
      var framed = Boolean(parent && (parent.frame || parent.framed));
      var attrs = attributesOf(table.attributes[i]);
      var control = !framed && (name === "INPUT" || name === "TEXTAREA");
      if (control) requireTrue((name === "INPUT" ? input : textarea).has(i));
      var css = style.get(i) || [];
      var modify = editingMode(style.has(i), css, attrs, parent && parent.modify);
      var shadow = Boolean(shadows.has(i) || (parent && parent.shadow));
      var excluded = EXCLUDED.has(name) || framed || Boolean(parent && parent.excluded);
      var typed = control ? (name === "INPUT" ? input : textarea).get(i) : undefined;
      var unknown = table.nodeType[i] !== 9 && (modify !== "read-only" || shadow);
      var opaque = (control && secretControl(typed, attrs)) || unknown || Boolean(parent && parent.opaque);
      var row = { id: id, name: name, type: table.nodeType[i], attrs: attrs, parent: parent, doc: id, read: read,
        css: css, shadow: shadow, excluded: excluded, opaque: opaque, authField: !framed && name === "INPUT" && signInControl(attrs), modify: modify, frame: EMBEDDED.has(name), framed: framed,
        value: text(table.nodeValue[i]), typed: typed, children: [] };
      if (parent) { row.doc = parent.doc; parent.children.push(row); }
      rows.push(row);
      read.rows.push(row);
    }
    requireTrue(rows[0].type === 9, "AUTH_DOCUMENT_REFUSED");
    // Complete the native value pass before any label or text is rendered.
    rows.forEach(function (row) { if (row.opaque && !row.excluded) { secret(row.value); secret(row.typed); } });
    return { rows: rows, owners: owners };
  });
  // Only frame owners own child documents, each at most once, and the top document is nobody's child.
  var owned = new Set();
  documents.forEach(function (document) {
    document.owners.index.forEach(function (index, offset) {
      var child = document.owners.value[offset];
      requireTrue(integer(index, 0, document.rows.length - 1) && document.rows[index].frame &&
        integer(child, 1, documents.length - 1) && !owned.has(child), "AUTH_FRAME_COVERAGE_REFUSED");
      owned.add(child);
      document.rows[index].content = documents[child].rows[0];
    });
  });
  return read;
}

// The text agents read is compact: busy apps nest dozens of unnamed wrappers per item, which read as nothing but cost
// most of the output. An unnamed wrapper with nothing in it is left out; one holding a single text reads as one line;
// one holding a single element, or holding several without a ref of its own, gives way to what it holds. Every
// named node, every text and every ref that holds something stays; the JSON tree (and a saved artifact) keeps it all.
// A view narrows it: find keeps lines holding the text and the lines that contain them; interactive keeps lines with
// a ref or a name. Past TEXT_BUDGET characters, named and non-generic lines stay, then the rest in page order.
function renderText(node, view) {
  var entries = textLines(node);
  var keep = entries.map(function () { return !view; });
  var matches = 0;
  if (view && view.find !== undefined) {
    var found = matchLines(entries, view.find);
    keep = found.keep;
    matches = found.count;
  }
  if (view && view.interactive) entries.forEach(function (entry, index) { keep[index] = entry.ref || entry.key; });
  entries.forEach(function (entry, index) { if (entry.virtual) keep[index] = false; });
  var full = entries.reduce(function (sum, entry) {
    return entry.virtual ? sum : sum + entry.depth * 2 + entry.line.length + 1 + Math.max(0, entry.words.length - LINE_CHARS);
  }, 0);
  var size = function (entry) { return entry.depth * 2 + entry.line.length + 1; };
  // Choose lines for a budget: fields and headings first, other named lines up to half of it, then the rest in page
  // order, so a page full of named buttons still shows its text.
  function choose(budget) {
    var used = 0;
    var shown = entries.map(function () { return false; });
    function take(test, limit) {
      entries.forEach(function (entry, index) {
        if (keep[index] && !shown[index] && test(entry) && used + size(entry) <= limit) { used += size(entry); shown[index] = true; }
      });
    }
    take(function (entry) { return entry.field; }, budget);
    take(function (entry) { return entry.key; }, budget / 2);
    take(function () { return true; }, budget);
    return shown;
  }
  function print(shown) {
    var lines = [];
    var gap = 0;
    var left = 0;
    entries.forEach(function (entry, index) {
      if (!keep[index]) return;
      if (!shown[index]) { gap++; left++; return; }
      if (gap) lines.push("  ".repeat(entry.depth) + "- \u2026 " + gap + " lines left out");
      gap = 0;
      lines.push("  ".repeat(entry.depth) + entry.line);
    });
    if (gap) lines.push("- \u2026 " + gap + " lines left out");
    return { text: lines.join("\n"), left: left };
  }
  // The markers for what was left out cost room too: the largest choice whose whole print fits is found by halving.
  var printed = print(keep);
  if (printed.text.length > TEXT_BUDGET) {
    var low = 0;
    var high = TEXT_BUDGET;
    printed = print(choose(0));
    while (high - low > 64) {
      var middle = Math.floor((low + high) / 2);
      var tried = print(choose(middle));
      if (tried.text.length <= TEXT_BUDGET) { low = middle; printed = tried; } else high = middle;
    }
  }
  return { text: printed.text, left: printed.left, matches: matches, full: full };
}

function quote(text) { return JSON.stringify(text.length > LINE_CHARS ? text.slice(0, LINE_CHARS) + "\u2026" : text); }

// The lines of a snapshot in page order, each with the index of its parent line and the index just past its last
// descendant. A wrapper that gives way to several children gets a virtual line: it prints nothing, but it is where text
// split across those children is found (see matchLines).
function textLines(node) {
  var entries = [];
  function add(entry) { entries.push(entry); return entries.length - 1; }
  // A wrapper that gives way to the one thing it holds hands that thing its ref, so the text stays clickable.
  (function walk(n, depth, parent, carried) {
    var children = n.children || [];
    var plain = (n.role === "generic" && !n.name && n.text === undefined) || n.role === "text";
    var ref = n.ref || (plain ? carried : undefined);
    if (n.role === "text" && ref) {
      var leaf = add({ depth: depth, parent: parent, ref: true, key: false, field: false, virtual: false, words: n.text, line: "- generic [ref=" + ref + "]: " + quote(n.text) });
      entries[leaf].end = entries.length;
      return;
    }
    if (n.role === "generic" && plain) {
      if (!children.length) return;
      if (children.length === 1) { walk(children[0], depth, parent, ref); return; }
      if (!ref) {
        var wrapper = add({ depth: depth, parent: parent, ref: false, key: false, field: false, virtual: true, words: "", line: "" });
        children.forEach(function (child) { walk(child, depth, wrapper); });
        entries[wrapper].end = entries.length;
        return;
      }
    }
    var line = "- " + n.role;
    if (ref) line += " [ref=" + ref + "]";
    if (n.name) line += " " + quote(n.name);
    if (n.text !== undefined) line += ": " + quote(n.text);
    var index = add({ depth: depth, parent: parent, ref: Boolean(ref), key: Boolean(n.name) || ["generic", "text"].indexOf(n.role) === -1,
      field: ["textbox", "combobox", "heading"].indexOf(n.role) !== -1, virtual: false,
      words: [n.name, n.text].filter(function (value) { return typeof value === "string"; }).join(" "), line: line });
    children.forEach(function (child) { walk(child, depth + 1, index); });
    entries[index].end = entries.length;
  })(node, 0, -1);
  return entries;
}

// What a read showed, kept to tell whether a later read differs: the document's address and load, and its lines (refs
// left out, indentation ignored so a wrapper appearing moves nothing) counted by hash, so no page text is kept twice.
function lookOf(prepared, loader) {
  var counts = new Map();
  var whole = crypto.createHash("sha1");
  textLines(prepared.tree).filter(function (entry) { return !entry.virtual; }).forEach(function (entry) {
    var key = crypto.createHash("sha1").update(entry.line.replace(/ \[ref=e\d+\]/u, "")).digest("base64").slice(0, 12);
    counts.set(key, (counts.get(key) || 0) + 1);
    whole.update(key);
  });
  return { url: prepared.place, loader: loader, lines: counts, digest: whole.digest("base64") };
}

// How a read differs from the one before it: a new document, or lines added and removed in the same one.
function difference(seen, now) {
  var added = 0;
  var removed = 0;
  now.lines.forEach(function (count, key) { added += Math.max(0, count - (seen.lines.get(key) || 0)); });
  seen.lines.forEach(function (count, key) { removed += Math.max(0, count - (now.lines.get(key) || 0)); });
  return { navigated: seen.url !== now.url || seen.loader !== now.loader, added: added, removed: removed };
}

// What an action that left the page as the last read showed it tells the agent to do next.
function noChangeNote(command) {
  if (command === "fill" || command === "type") return "The " + command + " left the visible page as your last read showed it, as typed values are never shown; typed.verified says whether the field holds the text.";
  if (command === "wait") return "The wait left the page as your last read showed it: nothing it shows changed while waiting.";
  if (command === "resize" || command === "mousewheel") return "The " + command + " left the page as your last read showed it: nothing it shows moved. If the page loads more after a " + command + ", run [\"wait\",\"<text you expect>\"].";
  if (NAVIGATIONS.indexOf(command) !== -1) return "The " + command + " left the page as your last read showed it: the same document and no visible change. If you expected another page, check the address, or run [\"wait\",\"<text you expect>\"] if it is still loading.";
  return "The " + command + " left the page as your last read showed it: no navigation and no visible change. Doing it again will not help; act on another ref from [\"snapshot\",\"--interactive\"], or run [\"wait\",\"<text you expect>\"] if the page is still loading.";
}

function plural(count, noun) { return count + " " + noun + (count === 1 ? "" : "s"); }

// Whitespace runs (no-break spaces and line breaks included) read as one space, and case does not matter.
function normalizeText(text) { return text.replace(/\s+/g, " ").trim().toLowerCase(); }

// Which lines hold the text. A line holds it when its own words do. A line whose words, with everything under it read
// in page order, hold it (text split across elements) holds it too, but only the innermost such line counts, so one
// split name counts once; that line and everything under it is kept, so the split text shows. Lines holding the text
// are kept with their ancestors.
function matchLines(entries, find) {
  var needle = normalizeText(find);
  var direct = entries.map(function (entry) { return normalizeText(entry.words).indexOf(needle) !== -1; });
  var holds = direct.slice();
  entries.forEach(function (entry, index) {
    if (direct[index] || entry.end - index < 2) return;
    var words = [];
    for (var at = index; at < entry.end; at++) words.push(entries[at].words);
    holds[index] = normalizeText(words.join(" ")).indexOf(needle) !== -1;
  });
  var nested = entries.map(function () { return false; });
  entries.forEach(function (entry, index) {
    if (!holds[index]) return;
    for (var at = entry.parent; at !== -1 && !nested[at]; at = entries[at].parent) nested[at] = true;
  });
  var count = 0;
  var selected = entries.map(function () { return false; });
  entries.forEach(function (entry, index) {
    if (direct[index]) { count++; selected[index] = true; }
    else if (holds[index] && !nested[index]) {
      count++;
      for (var at = index; at < entry.end; at++) selected[at] = true;
    }
  });
  var ancestor = entries.map(function () { return false; });
  selected.forEach(function (on, index) {
    if (!on) return;
    for (var at = entries[index].parent; at !== -1 && !ancestor[at]; at = entries[at].parent) ancestor[at] = true;
  });
  return { count: count, keep: selected.map(function (on, index) { return on || ancestor[index]; }) };
}

function shows(node, text) {
  return matchLines(textLines(node), text).count > 0;
}

function checkArgs(args) {
  requireTrue(Array.isArray(args) && args.length > 0 && args.every(function (arg) { return typeof arg === "string"; }), "AUTH_ARGUMENTS_REFUSED");
  requireTrue(Object.prototype.hasOwnProperty.call(ARITY, args[0]), "AUTH_COMMAND_UNKNOWN");
  var bounds = ARITY[args[0]];
  requireTrue(args.length >= bounds[0] && args.length <= bounds[1], "AUTH_ARGUMENTS_REFUSED");
  if (args[0] === "snapshot") requireTrue(args.length === 1 || args[1] === "--save" || args[1] === "--interactive", "AUTH_ARGUMENTS_REFUSED");
  if (args[0] === "find") requireTrue(args[1].trim().length > 0 && args[1].length <= 200, "AUTH_ARGUMENTS_REFUSED");
  if (args[0] === "wait") waitPlan(args);
  // A key alone goes to whatever has focus: any key name or character Playwright knows, with + between modifiers.
  if (args[0] === "press" && args.length === 2) requireTrue(args[1].length > 0, "AUTH_ARGUMENTS_REFUSED");
  if (args[0] === "screenshot") {
    var picks = args.slice(1).filter(function (value) { return value !== "--full"; });
    requireTrue(args.length - 1 - picks.length <= 1 && picks.length <= 1 && picks.every(function (value) { return /^e[1-9]\d*$/.test(value); }) &&
      !(picks.length && args.indexOf("--full") !== -1), "AUTH_ARGUMENTS_REFUSED");
  }
  if (["resize", "mousewheel", "tab-select", "tab-close"].indexOf(args[0]) !== -1) {
    args.slice(1).forEach(function (value) { requireTrue(/^-?\d+$/.test(value) && true, "AUTH_ARGUMENTS_REFUSED"); });
    if (args[0] !== "mousewheel") requireTrue(args.slice(1).every(function (value) { return Number(value) >= (args[0] === "resize" ? 1 : 0); }), "AUTH_ARGUMENTS_REFUSED");
  }
}

// ["wait"], ["wait","<n>"] (up to 60 is seconds, more is milliseconds), ["wait","--time","<n>"],
// ["wait","<text>"], ["wait","--text","<text>"] or ["wait","--gone","<text>"].
function waitPlan(args) {
  var flag = args.length === 3 ? args[1] : null;
  requireTrue(flag === null || ["--time", "--text", "--gone"].indexOf(flag) !== -1, "AUTH_ARGUMENTS_REFUSED");
  var value = args[args.length - 1];
  if (args.length === 1) return { ms: WAIT_DEFAULT_MS };
  if (flag === "--time" || (flag === null && /^\d+(?:\.\d+)?$/.test(value))) {
    requireTrue(/^\d+(?:\.\d+)?$/.test(value), "AUTH_ARGUMENTS_REFUSED");
    var number = Number(value);
    var ms = number <= 60 ? number * 1000 : number;
    requireTrue(ms >= 100 && ms <= WAIT_MAX_MS, "AUTH_ARGUMENTS_REFUSED");
    return { ms: Math.round(ms) };
  }
  // Text that starts with "-" (a negative number, an unknown option) needs --text in front of it.
  requireTrue(value.length <= 200 && value.trim().length > 0 && (flag !== null || value[0] !== "-"), "AUTH_ARGUMENTS_REFUSED");
  return { text: value, gone: flag === "--gone" };
}

function LEFT_OUT(count) {
  return count + " lines were left out to keep this short. Use [\"find\",\"<text>\"] for the lines holding that text and " +
    "what contains them, [\"snapshot\",\"--interactive\"] for refs and named controls only, or [\"snapshot\",\"--save\"] for the whole page in a file.";
}

var NOT_RENDERED = "This page has not rendered anything yet (its root element has no layout), so there is nothing on it to read: run [\"wait\",\"2\"], then [\"snapshot\"] again.";

// The same snapshot, read through a narrower view.
function narrow(result, view) {
  var rendered = renderText(result.snapshot, view);
  result.text = rendered.text;
  var notRendered = result.hint === NOT_RENDERED;
  delete result.hint;
  if (view.find !== undefined) result.matches = rendered.matches;
  if (rendered.left) result.hint = LEFT_OUT(rendered.left);
  else if (notRendered) result.hint = NOT_RENDERED;
  return result;
}

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

// ---- Why a page never became ready: its requests and console, kept as counts, host names and codes only ----
var recorders = new WeakMap();

function isAboutUrl(raw) {
  var url = addressOf(raw);
  return Boolean(url && url.protocol === "about:");
}

function originOf(url) {
  return url && /^https?:$/u.test(url.protocol) ? url.origin : null;
}

// A host or path part that could be an address or a credential is never shown.
function looksSecret(part) {
  return /@|%40/iu.test(part) || (part.length >= 32 && /\d/u.test(part) && /[A-Za-z]/u.test(part) && /^[\w.+=~%-]+$/u.test(part));
}

function hostOf(url) {
  if (!url) return "unknown";
  if (!url.hostname) return url.protocol.replace(/:$/u, "");
  return url.hostname.split(".").some(looksSecret) ? "[redacted]" : url.hostname;
}

// The page's address with no query or fragment; its path is cut to 80 characters, or hidden when it looks like an address or token.
function pageAddress(raw) {
  var url = addressOf(raw);
  if (!url) return "unknown";
  if (!/^https?:$/u.test(url.protocol)) return url.protocol;
  var path = url.pathname.split("/").some(looksSecret) ? "/[redacted]" : url.pathname.slice(0, 80);
  return url.protocol + "//" + hostOf(url) + (url.port ? ":" + url.port : "") + path;
}

function identityProvider(url) {
  if (!url) return false;
  var host = url.hostname;
  var suffixMatch = SIGN_IN_SUFFIXES.some(function (suffix) { return host.endsWith(suffix); }) &&
    !NON_IDP_LABEL.test(host.split(".")[0]);
  return SIGN_IN_HOSTS.indexOf(host) !== -1 || suffixMatch || SIGN_IN_PATH.test(url.pathname);
}

// Playwright's error text is matched by these fixed parts only; the text itself is never kept.
function failureCode(text) {
  var name = String(text || "");
  if (name.indexOf("ABORTED") !== -1) return "aborted";
  if (/TIMED_OUT|TIMEOUT/u.test(name)) return "timeout";
  if (/BLOCKED|ACCESS_DENIED/u.test(name)) return "blocked";
  return "net_error";
}

function resourceType(request) {
  var type = request.resourceType();
  return RESOURCE_TYPES.indexOf(type) !== -1 ? type : "other";
}

// One recorder per page, attached when the page joins the context: its last RECENT requests (host, type and code), the
// requests still pending, the main document's status and console counts. Diagnoses use only the counts; the console
// command shows the last messages to the agent that asks for them.
function recorderFor(page) {
  var known = recorders.get(page);
  if (known) return known;
  var rec = { lastActivity: Date.now(), pending: new Map(), done: [], errors: 0, warnings: 0, pageErrors: 0, messages: [], mainStatus: null, mainFailed: undefined, mainIdentity: false, external: undefined, launches: [], launchCount: 0, held: launch.holder(), moves: 0, reported: 0, lastGoto: null };
  function noteOrigin(raw) {
    if (!rec.lastGoto || !rec.lastGoto.origin) return;
    var seen = originOf(addressOf(raw));
    if (seen && seen !== rec.lastGoto.origin) rec.lastGoto.crossOriginRedirect = true;
  }
  rec.noteOrigin = noteOrigin;
  recorders.set(page, rec);
  function finish(request, code) {
    var entry = rec.pending.get(request);
    if (!entry) return;
    rec.lastActivity = Date.now();
    rec.pending.delete(request);
    rec.done.push({ host: entry.host, type: entry.type, code: code || (entry.status >= 400 ? "http_" + entry.status : undefined) });
    if (rec.done.length > RECENT) rec.done.shift();
    if (entry.main && code) rec.mainFailed = code;
    if (entry.scheme && code) {
      rec.external = entry.scheme;
      var host = hostOf(launch.siteUrl(page, request));
      rec.launches.push({ seq: ++rec.launchCount, scheme: entry.scheme, host: host, moves: rec.moves });
      rec.held.tried({ scheme: entry.scheme, host: host, address: request.url() });
      if (rec.launches.length > RECENT) rec.launches.shift();
    }
  }
  page.on("request", function (request) {
    rec.lastActivity = Date.now();
    if (rec.pending.size >= RECENT) rec.pending.delete(rec.pending.keys().next().value);
    var url = addressOf(request.url());
    var main = isMainNavigation(page, request);
    var scheme = externalScheme(url);
    if (main) { rec.mainFailed = undefined; rec.mainIdentity = identityProvider(url); noteOrigin(request.url()); if (!scheme) { rec.external = undefined; rec.moves++; rec.held.left(); } }
    rec.pending.set(request, { host: scheme || hostOf(url), type: resourceType(request), scheme: scheme, start: Date.now(), main: main });
  });
  page.on("response", function (response) {
    var entry = rec.pending.get(response.request());
    if (!entry) return;
    entry.status = response.status();
    if (entry.main) rec.mainStatus = entry.status;
  });
  page.on("requestfinished", function (request) { finish(request); });
  page.on("requestfailed", function (request) { finish(request, failureCode((request.failure() || {}).errorText)); });
  page.on("console", function (message) {
    rec.messages.push({ type: message.type(), text: launch.withoutLink(message.text()).slice(0, 1000) });
    if (rec.messages.length > RECENT) rec.messages.shift();
    if (message.type() === "error") rec.errors++;
    else if (message.type() === "warning") rec.warnings++;
  });
  page.on("pageerror", function () { rec.pageErrors++; });
  return rec;
}

// The last `limit` distinct entries of a list, oldest first.
function distinctRecent(list, keyOf, limit) {
  var seen = new Set();
  var out = [];
  for (var i = list.length - 1; i >= 0 && out.length < limit; i--) {
    var key = keyOf(list[i]);
    if (!seen.has(key)) { seen.add(key); out.unshift(list[i]); }
  }
  return out;
}

// The value of `work`, or undefined once `ms` has passed or it fails. A value that arrives after that is given to `discard`.
function within(work, ms, discard) {
  var timer;
  var late = false;
  return Promise.race([
    work.then(function (value) { if (late) discard(value); return value; }, function () { return undefined; }),
    new Promise(function (resolve) { timer = setTimeout(function () { late = true; resolve(undefined); }, ms); })
  ]).finally(function () { clearTimeout(timer); });
}

function discardPicture(file) {
  fs.promises.unlink(file).catch(function () {});
}

function blankAfterCause(blank) {
  return {
    probably: blank.crossOriginRedirect
      ? "the page went blank (about:) after a cross-origin redirect from " + blank.url
      : "the page went blank (about:) after navigating to " + blank.url,
    keepWorking: "run [\"goto\"," + JSON.stringify(blank.url) + "] again (a navigation-only retry is safe), then run [\"wait\",\"<text you expect>\"]"
  };
}

function blankNavigationHint(lastGoto) {
  var cause = blankAfterCause(lastGoto);
  return "The page landed blank (about:): probably " + cause.probably + "; " + cause.keepWorking + ".";
}

// How to get through a sign-in page with the sign-in the person already has, and where that ends.
var CHOOSE_ACCOUNT = "Click the way in the person uses here (for work, the work or school account), then the account the page shows as theirs or signed in, and read the page again. That is not a new sign-in: it uses the one they already have, as they would by clicking it themselves. Stop and tell the person this copy is signed out here if the only way on is to type an email address, or if a page asks for a password, a code, an approval on a phone, a passkey, consent or a new account, if you can't tell which account is theirs, or if the same page comes back after one try. Type nothing on it.";

function signInReport(cookiesLocked, asksForSecret) {
  if (cookiesLocked) {
    return {
      state: "needs_live_browser",
      reason: "cookies_locked",
      headless: true,
      note: "This site asked to sign in inside a headless copy that skipped Windows Edge's locked Cookies file (EBUSY); the person cannot see this window, and reopening mine hits the same lock while Edge is open.",
      keepWorking: "Close this context with browser_context (action: \"close\") and switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) to act inside the person's signed-in browser, or use an API or CLI; leave OS-level desktop screen control alone."
    };
  }
  // A site's own sign-in page, or an account list, comes before anything only the person can give: the account behind it may
  // already be signed in, so an agent that stops here gives up on a page it can open.
  if (!asksForSecret) {
    return {
      state: "choose_account",
      reason: "no_secret_asked",
      headless: true,
      note: "This is a sign-in page, and Desk sees no password or code box on it. The person may already be signed in to the account behind it, so this doesn't mean signed out.",
      keepWorking: CHOOSE_ACCOUNT
    };
  }
  return {
    state: "needs_live_browser",
    reason: "session_not_present",
    headless: true,
    note: "This site asked for a password or code inside a headless copy the person cannot see, so this copy can't get in by itself. Type nothing.",
    keepWorking: "Use an API or CLI if one covers this; otherwise close this context and switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code), drive up to the human-only tap, poll until it clears, and open a new mine context with browser_context. Without that extension, tell the person this site is signed out here; don't open or drive their own browser windows some other way."
  };
}

// The likeliest cause, first match wins, with what probably happened and how to keep working from it.
function likelyCause(d, stuck, cookiesLocked, asksForSecret) {
  if (d.externalScheme) {
    return {
      probably: "the page tried to open an app through its " + d.externalScheme + ": link; desk-web held it back, so the page stayed on its app prompt",
      keepWorking: "choose the page's own web option from [\"snapshot\",\"--interactive\"] (such as \"Join from browser\"), or open the app on the person's screen, in their account, with [\"open-app\"]"
    };
  }
  if (d.blankAfterNavigation) return blankAfterCause(d.blankAfterNavigation);
  if (d.signIn) {
    if (cookiesLocked) {
      return {
        probably: "the page was waiting on a sign-in redirect because this headless copy skipped Windows Edge's locked Cookies file (EBUSY)",
        keepWorking: "close this context and switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) to act inside the person's signed-in browser, or use an API or CLI; reopening mine hits the same lock while Edge is open"
      };
    }
    if (!asksForSecret) {
      return { probably: "the page was waiting on a sign-in redirect that has asked for no password or code yet", keepWorking: CHOOSE_ACCOUNT.replace(/\.$/u, "") };
    }
    return {
      probably: "the page was waiting on a sign-in redirect",
      keepWorking: "use the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) to complete sign-in in the person's own browser, then open a new context with browser_context so the profile copy has it"
    };
  }
  if (d.mainFailed || d.status >= 400) {
    return { probably: d.status >= 400 ? "the page's main document returned HTTP " + d.status : "the page's main document did not arrive (" + d.mainFailed + ")", keepWorking: RELOAD_THEN_WAIT };
  }
  var hosts = Array.from(new Set(d.network.failed.concat(d.network.pending).map(function (entry) { return entry.host; }))).slice(0, 3);
  if (hosts.length) return { probably: "network requests are still pending or failing for " + hosts.join(", "), keepWorking: "wait again with [\"wait\",\"<text you expect>\"]; if the same hosts stay blocked, a network rule is probably blocking them, so work with what loaded (see [\"snapshot\",\"--interactive\"])" };
  if (d.console.pageErrors || d.console.errors) return { probably: "the page's scripts reported errors", keepWorking: RELOAD_THEN_WAIT };
  if (stuck) return { probably: "the page finished loading without that text: it is not on this page, it needs an action first, or it is worded differently", keepWorking: "look for it with a shorter phrase in [\"find\",\"<part of the text>\"], or act on a ref from [\"snapshot\",\"--interactive\"]" };
  return { probably: "the page is still loading with no failing request", keepWorking: "wait again with [\"wait\",\"<text you expect>\"]; if it still does not show, run [\"snapshot\",\"--interactive\"] to see what the page wants next" };
}

function notReadyHint(d, text, gone, seconds, still, cookiesLocked, asksForSecret) {
  var cause = likelyCause(d, still !== undefined, cookiesLocked, asksForSecret);
  var look = "[\"snapshot\"] to see the page as it is now" + (d.screenshot ? ", and the screenshot at " + d.screenshot : "; no screenshot was kept");
  var verdict = still !== undefined ?
    "The text did not " + (gone ? "go" : "show") + ", and the page has been still for " + still + " s (no request and no change on it), so waiting longer will not help." :
    "The text did not " + (gone ? "go" : "show") + " within " + seconds + " s.";
  return verdict + " Probably " + cause.probably + "; to look further, " + look +
    "; to file a bug with this evidence, call friction_add with {\"error_code\":\"auth_page_not_ready\"}; " + cause.keepWorking + ".";
}

// The evidence in one line for a failure the agent reads after its context closed: hosts and codes, never page text.
function evidenceLine(d) {
  var listed = function (items) { return items.length ? items.join(", ") : "none"; };
  return [
    d.screenshot ? "screenshot " + d.screenshot + (d.blurNote ? " (" + d.blurNote + ")" : "") : "no screenshot was kept",
    "main document status " + (d.status === null ? "none" : d.status),
    "failed requests " + listed(d.network.failed.map(function (entry) { return entry.host + " " + entry.code; })),
    "pending requests " + listed(d.network.pending.map(function (entry) { return entry.host; })),
    "console errors " + d.console.errors + ", page errors " + d.console.pageErrors,
    "sign-in redirect " + (d.signIn ? "yes" : "no")
  ].join("; ");
}

// The same failure, with the evidence kept before its context closed and any note about held GitHub requests added.
function withEvidence(error, evidence, note) {
  if (!evidence && !note) return error;
  var safe = safeFailure(error);
  var message = (evidence ? safe.message.replace(/\.$/u, "") + "; evidence kept before the close: " + evidence + "." : safe.message) + (note ? " " + note : "");
  var next = Object.assign(new Error(message), { plain: true, authCode: safe.code });
  failures.set(next, Object.freeze({ code: safe.code, message: message }));
  return next;
}

function create(context, outputDir, timeoutMs, options) {
  var attempts = options && integer(options.snapshotAttempts, 1, SNAPSHOT_ATTEMPTS) ? options.snapshotAttempts : SNAPSHOT_ATTEMPTS;
  // Where screenshots are kept: a folder the context's close does not delete. Without one they go in the context's files folder.
  var evidenceDir = options && typeof options.evidenceDir === "string" && options.evidenceDir ? options.evidenceDir : undefined;
  var cookiesLocked = Boolean(options && options.cookiesLocked);
  var protectGitHubSession = !cookiesLocked;
  var githubHosts = options && Array.isArray(options.githubSessionHosts) ? options.githubSessionHosts : undefined;
  // held: GitHub requests held back that no reply has told yet, each with the turn it came up in (none between commands).
  var guard = { ready: null, cdp: null, listener: null, held: [], turn: null };
  // The note given for each kind of request, and whether that kind is open. The caller keeps it when it reopens a context.
  var github = (options && options.notes) || {};
  var closed = false;
  // Set once a command timed out: its context is closed, but its evidence is still read before the close.
  var evidencing = false;
  var stuckMs = options && integer(options.stuckMs, 1, STUCK_MS) ? options.stuckMs : STUCK_MS;
  var evidenceMs = options && integer(options.evidenceMs, 1, EVIDENCE_MS) ? options.evidenceMs : EVIDENCE_MS;
  var readers = new Map();
  var refs = new Map();
  var cleanupRecords = new Set();
  var next = 0;
  // A wait's polls are reads the agent never sees: their refs are kept apart until one is returned.
  var polled = new WeakMap();
  var selected = context.pages()[0];
  context.pages().forEach(recorderFor);
  var early = launch.earlyRequests(context);
  context.on("page", function (page) {
    recorderFor(page);
    early(page).forEach(function (entry) { page.emit(entry.name, entry.request); });
  });
  var queue = Promise.resolve();
  var pending = new Set();
  var stagings = new Set();
  var stageHandles = new Set();
  var contextClosing;
  function tellGitHub(turn) {
    var held = guard.held;
    guard.held = [];
    held.forEach(function (request) {
      var note = github[request.kind] = github[request.kind] || {};
      turn.notes.push(note);
    });
    return githubNote(held);
  }
  function throwIfGitHubHeld() {
    if (guard.turn && guard.held.some(function (request) { return request.turn === guard.turn; })) throw heldGitHub(tellGitHub(guard.turn));
  }
  // Browser-level CDP Fetch interception holds back GitHub requests that change the shared session (form POSTs, scripts,
  // popups, child frames and HTTP 3xx redirects included) before a byte reaches GitHub, until the agent has been told.
  function ensureGuard() {
    if (!protectGitHubSession) return Promise.resolve();
    if (!guard.ready) {
      guard.ready = Promise.resolve().then(async function () {
        var browser = typeof context.browser === "function" ? context.browser() : null;
        requireTrue(browser && typeof browser.newBrowserCDPSession === "function", "AUTH_READER_SETUP_FAILED");
        var session = await browser.newBrowserCDPSession();
        var listener = function (event) {
          var rawUrl = event && event.request && event.request.url;
          var kind = githubSession.guardedKind(addressOf(rawUrl), githubHosts);
          if (kind && !(github[kind] && github[kind].open)) {
            guard.held.push({ kind: kind, address: pageAddress(rawUrl), turn: guard.turn });
            session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" }).catch(function () {});
            return;
          }
          session.send("Fetch.continueRequest", { requestId: event.requestId }).catch(function () {});
        };
        session.on("Fetch.requestPaused", listener);
        try {
          await session.send("Fetch.enable", { patterns: githubSession.fetchPatterns(githubHosts) });
        } catch (error) {
          session.off("Fetch.requestPaused", listener);
          try { await session.detach(); } catch (detachError) { /* setup already failed */ }
          throw error;
        }
        guard.cdp = session;
        guard.listener = listener;
      }).catch(function (error) {
        guard.ready = null;
        throw knownFailure(error) ? error : fail("AUTH_READER_SETUP_FAILED");
      });
    }
    return guard.ready;
  }
  async function send(reader, method, params) {
    return reader.cdp.send(method, params);
  }
  function closeContext() {
    if (!contextClosing) {
      contextClosing = Promise.resolve().then(function () { return context.close(); }).catch(function (error) {
        contextClosing = undefined;
        throw error;
      });
    }
    return contextClosing;
  }
  function watch(reader, emitter, event, listener) {
    emitter.on(event, listener);
    reader.listeners.push([emitter, event, listener]);
  }
  function unwatch(reader) {
    reader.listeners.forEach(function (entry) { entry[0].off(entry[1], entry[2]); });
    reader.listeners.length = 0;
  }
  async function disposeRecords(records) {
    var results = await Promise.allSettled(records.map(function (record) {
      return Promise.resolve().then(async function () {
        await record.handle.dispose();
        cleanupRecords.delete(record);
      });
    }));
    if (results.some(function (result) { return result.status === "rejected"; })) throw fail("AUTH_HANDLE_CLEANUP_FAILED");
  }
  function dropRefs(page) {
    refs.forEach(function (record, ref) { if (!page || record.reader.page === page) refs.delete(ref); });
  }
  async function readerFor(page) {
    requireTrue(page && page.context() === context && context.pages().indexOf(page) !== -1 && !page.isClosed(), "AUTH_CONTEXT_REFUSED");
    recorderFor(page);
    if (readers.has(page)) {
      requireTrue(readers.get(page).ready && readers.get(page).alive, "AUTH_READER_REFUSED");
      return readers.get(page);
    }
    var cdp = await context.newCDPSession(page);
    var reader = { page: page, cdp: cdp, epoch: 0, alive: true, ready: false, listeners: [], outside: new Map() };
    // The epoch only says whether the browser must confirm a ref's path before an action; it never refuses a read.
    var dirty = function () { reader.epoch++; };
    ["DOM.documentUpdated", "DOM.childNodeInserted", "DOM.childNodeRemoved", "DOM.childNodeCountUpdated",
      "DOM.attributeModified", "DOM.attributeRemoved", "DOM.characterDataModified", "DOM.shadowRootPushed", "DOM.shadowRootPopped",
      "Runtime.executionContextsCleared", "Runtime.executionContextDestroyed", "Page.frameNavigated", "Page.frameDetached"]
      .forEach(function (event) { watch(reader, cdp, event, dirty); });
    watch(reader, cdp, "close", function () { reader.alive = false; dirty(); });
    watch(reader, page, "close", function () { reader.alive = false; dirty(); });
    watch(reader, page, "crash", function () { reader.alive = false; dirty(); });
    // A frame that navigates may move into or out of its own process; one that goes takes its session with it.
    var forget = function (frame) { forgetFrame(reader, frame); };
    watch(reader, page, "framenavigated", forget);
    watch(reader, page, "framedetached", forget);
    readers.set(page, reader);
    try {
      await send(reader, "Page.enable");
      await send(reader, "DOM.enable");
      await send(reader, "Runtime.enable");
      reader.ready = true;
    } catch (error) {
      var primary = knownFailure(error) ? safeFailure(error).code : "AUTH_READER_SETUP_FAILED";
      reader.alive = false;
      unwatch(reader);
      try { await cdp.detach(); } catch (cleanupError) {
        throw fail(primary + "; retained cleanup uncertainty: AUTH_READER_CLEANUP_FAILED");
      }
      readers.delete(page);
      throw fail(primary);
    }
    return reader;
  }
  function forgetFrame(reader, frame) {
    var session = reader.outside.get(frame);
    reader.outside.delete(frame);
    if (session) {
      session.alive = false;
      Promise.resolve().then(function () { return session.cdp.detach(); }).catch(function () {});
    }
  }
  function live(reader) {
    requireTrue((evidencing || !closed) && reader.alive && !reader.page.isClosed() && reader.page.context() === context &&
      context.pages().indexOf(reader.page) !== -1, "AUTH_CONTEXT_REFUSED");
  }
  // Snapshots never publish or stage once the context is closed, even while timeout evidence is being collected.
  function stillOpen(reader) {
    requireTrue(!closed && reader.alive, "AUTH_CONTEXT_REFUSED");
  }
  // One target's frame and DOM: the tab's own session, or an out-of-process frame's.
  async function readTarget(target) {
    var response = await send(target, "Page.getFrameTree");
    dataOnly(response);
    var tree = response.frameTree;
    requireTrue(tree && tree.frame && typeof tree.frame.id === "string" && tree.frame.id &&
      typeof tree.frame.loaderId === "string" && tree.frame.loaderId &&
      (tree.childFrames === undefined || Array.isArray(tree.childFrames)), "AUTH_FRAME_COVERAGE_REFUSED");
    var dom = await send(target, "DOM.getDocument", { depth: -1, pierce: true });
    dataOnly(dom);
    return { scope: inspect(dom.root), frameId: tree.frame.id, loaderId: tree.frame.loaderId };
  }
  async function qualify(reader) {
    live(reader);
    return readTarget(reader);
  }
  // Out-of-process child frames (another site's player, chat or sign-in) have their own sessions. Each is read the
  // way the tab is; one that cannot be read now (it navigated or went) shows as an empty frame and the rest still reads.
  // Each one left out is named in `unread`, when the caller wants to say so.
  async function readOutside(reader, unread) {
    var main = reader.page.mainFrame();
    var found = [];
    var frames = reader.page.frames();
    for (var f = 0; f < frames.length; f++) {
      var frame = frames[f];
      if (frame === main) continue;
      var session = reader.outside.get(frame);
      if (session === undefined) {
        session = null;
        var own = true;
        var cdp;
        try {
          // Only an out-of-process frame has a session of its own; for any other frame the browser says no.
          cdp = await context.newCDPSession(frame);
          session = { cdp: cdp, frame: frame, alive: true };
          await send(session, "DOM.enable");
        } catch (error) {
          own = cdp || !/separate CDP session/.test(String(error && error.message));
          if (own && unread) unread.push(framePart(frame));
          if (cdp) { try { await cdp.detach(); } catch (detachError) { /* the frame went with it */ } }
          session = null;
        }
        // One that has a session Desk could not start is tried again at the next read, so every picture says it is unread.
        if (session || !own) reader.outside.set(frame, session);
      }
      if (!session) continue;
      try {
        var read = await readTarget(session);
        var packet = await send(session, "DOMSnapshot.captureSnapshot", { computedStyles: STYLES.slice() });
        found.push({ session: session, read: read, packet: packet });
      } catch (error) {
        forgetFrame(reader, frame);
        if (unread) unread.push(framePart(frame));
      }
    }
    return found;
  }
  // Whether the browser names that node at its path now, in the document it is in; one DOM round trip.
  // Each frame owner on the way is checked too: its path still names that owner, and the frame it shows still holds
  // the document the read found there, so the handle reached through them is in the frame the ref was read in.
  async function names(target, entry, scope) {
    try {
      var doc = await send(target, "DOM.getDocument", entry.chain.length ? { depth: -1, pierce: true } : { depth: 0 });
      var steps = entry.chain.map(function (id) { return scope.nodes.get(id); }).concat([entry]);
      var container = doc.root;
      for (var i = 0; i < steps.length; i++) {
        if (!container || container.backendNodeId !== steps[i].doc) return false;
        var found = await send(target, "DOM.querySelector", { nodeId: container.nodeId, selector: steps[i].path });
        var resolved = found.nodeId ? (await send(target, "DOM.describeNode", { nodeId: found.nodeId })).node.backendNodeId : 0;
        if (resolved !== steps[i].id) return false;
        if (i < steps.length - 1) container = (findNode(container, steps[i].id) || {}).contentDocument;
      }
      return true;
    } finally { if (target.epoch !== undefined) target.epoch++; }
  }
  function findNode(node, id) {
    if (node.backendNodeId === id) return node;
    var next = [].concat(node.children, node.shadowRoots, node.contentDocument).filter(Boolean);
    for (var i = 0; i < next.length; i++) { var hit = findNode(next[i], id); if (hit) return hit; }
    return undefined;
  }
  // A ref binds to its node as the page is now: the same native node, in the same document load, whose name,
  // attributes and subtree text are unchanged since the read. The page may change anywhere else meanwhile; if it moves
  // the node while the browser binds it, the binding is tried again with the node's new path.
  async function bind(reader, record, command) {
    var target = record.target;
    for (var attempt = 1; ; attempt++) {
      var now = await qualify(reader);
      if (target !== reader) {
        requireTrue(target.alive && reader.outside.get(target.frame) === target, "AUTH_SNAPSHOT_INVALIDATED");
        now = await readTarget(target);
      }
      var quiet = reader.epoch;
      var node = now.scope.nodes.get(record.id);
      var then = record.stamp.scope.nodes.get(record.id);
      requireTrue(now.frameId === record.stamp.frameId && now.loaderId === record.stamp.loaderId &&
        node && node.path && node.reach && fingerprint(node.raw) === fingerprint(then.raw), "AUTH_SNAPSHOT_INVALIDATED");
      // Focusing a node inside a rich-text editor blurs the editor, so keys and text go to its editing host, chosen
      // from the snapshot's computed editing modes and still an ancestor of the node now; never by page script.
      var actorId = record.id;
      var actor = node;
      if (EDITS.indexOf(command) !== -1 && record.host !== record.id) {
        actorId = record.host;
        actor = now.scope.nodes.get(actorId);
        var up = node;
        while (up && up.id !== actorId) up = now.scope.nodes.get(up.parent);
        requireTrue(up && actor.path && actor.reach && actor.doc === node.doc, "AUTH_SNAPSHOT_INVALIDATED");
      }
      var wait = { state: "attached", strict: true, timeout: Math.min(timeoutMs, TARGET_WAIT_MS) };
      var frame = target === reader ? reader.page.mainFrame() : target.frame;
      // Into each same-process frame between the read's top document and the node, through its owner element.
      for (var c = 0; c < actor.chain.length; c++) {
        var owner = now.scope.nodes.get(actor.chain[c]);
        requireTrue(owner && owner.path && owner.reach, "AUTH_SNAPSHOT_INVALIDATED");
        var held;
        try { held = { handle: await frame.waitForSelector("css=" + owner.path, wait) }; }
        catch (error) { throw fail("AUTH_TARGET_REFUSED"); }
        requireTrue(held.handle, "AUTH_TARGET_REFUSED");
        cleanupRecords.add(held);
        try { frame = await held.handle.contentFrame(); }
        catch (error) { frame = null; }
        finally { await disposeRecords([held]); }
        requireTrue(frame, "AUTH_TARGET_REFUSED");
      }
      var bound;
      try { bound = { handle: await frame.waitForSelector("css=" + actor.path, wait) }; }
      catch (error) { throw fail("AUTH_TARGET_REFUSED"); }
      requireTrue(bound.handle, "AUTH_TARGET_REFUSED");
      cleanupRecords.add(bound);
      // Unchanged since the read, the path still names that node; otherwise the browser itself confirms it does.
      var confirmed;
      try {
        confirmed = reader.epoch === quiet && actorId === record.id && target === reader && !actor.chain.length ? true : await names(target, actor, now.scope);
      } catch (error) {
        await disposeRecords([bound]);
        throw error;
      }
      if (confirmed) return bound;
      await disposeRecords([bound]);
      requireTrue(attempt < BIND_ATTEMPTS, "AUTH_SNAPSHOT_INVALIDATED");
    }
  }
  async function snapshot(reader, save, applied, poll) {
    var provisional = [];
    var staged;
    var stageIdentity;
    var stageCloseFailed = false;
    var staging;
    var finishStage;
    var primary;
    try {
      stillOpen(reader);
      var before = await qualify(reader);
      stillOpen(reader);
      var packet = await send(reader, "DOMSnapshot.captureSnapshot", { computedStyles: STYLES.slice() });
      stillOpen(reader);
      var outside = await readOutside(reader);
      stillOpen(reader);
      var prepared;
      try {
        prepared = prepare(packet, before.scope, before.frameId, function () { return ++next; }, outside.map(function (frame) {
          return { packet: frame.packet, scope: frame.read.scope, frameId: frame.read.frameId, key: frame };
        }));
      } finally { packet = null; }
      // Refs bind lazily: an action re-reads the page and finds the ref's node in it before resolving its path,
      // so a page with thousands of elements does not wait on one selector round trip per element.
      prepared.targets.forEach(function (target) {
        var from = target.key || { session: reader, read: before };
        provisional.push({ ref: target.ref, path: target.path, id: target.id, host: target.host, reader: reader, target: from.session, stamp: from.read });
      });
      outside.forEach(function (frame) { frame.packet = null; });
      var rendered = renderText(prepared.tree);
      var result = { page: prepared.page, snapshot: prepared.tree, text: rendered.text };
      var look = lookOf(prepared, before.loaderId);
      looks.set(result, look);
      authPrompts.set(result, prepared.authPrompt);
      if (rendered.left) result.hint = LEFT_OUT(rendered.left);
      if (prepared.frames) result.framesOmitted = prepared.frames;
      if (rendered.full <= ERROR_PAGE_CHARS && ERROR_PAGE.test(result.text)) {
        result.hint = "This page reads as an error, which is often transient: run [\"reload\"], then [\"wait\",\"<text you expect>\"].";
      }
      if (prepared.unrendered) result.hint = NOT_RENDERED;
      if (applied) result.actionMayHaveApplied = true;
      var final;
      if (save) {
        stillOpen(reader);
        final = path.join(outputDir, "snapshot-" + crypto.randomUUID() + ".json");
        var candidate = final + ".tmp";
        staging = new Promise(function (resolve) { finishStage = resolve; });
        stagings.add(staging);
        var stageFile = await fs.promises.open(candidate, "wx", 384);
        staged = candidate;
        stageHandles.add(stageFile);
        var stageFailure;
        try {
          stageIdentity = await stageFile.stat({ bigint: true });
          requireTrue(sameStage(stageIdentity, stageIdentity), "AUTH_STAGE_IDENTITY_REFUSED");
          stillOpen(reader);
          await stageFile.writeFile(JSON.stringify(result));
        } catch (error) {
          stageFailure = error;
          throw error;
        } finally {
          try { await stageFile.close(); stageHandles.delete(stageFile); }
          catch (error) {
            stageCloseFailed = true;
            if (!stageFailure) throw fail("AUTH_STAGE_CLOSE_FAILED");
          }
        }
      }
      stillOpen(reader);
      // No await between this admission check, the owned rename and ref activation.
      if (staged) {
        requireTrue(sameStage(stageIdentity, fs.lstatSync(staged, { bigint: true })), "AUTH_STAGE_IDENTITY_REFUSED");
        fs.renameSync(staged, final); staged = undefined; result.artifact = final;
      }
      provisional.forEach(function (record) { refs.set(record.ref, record); });
      reader.last = look;
      if (poll) polled.set(result, provisional);
      else counted(reader, provisional);
      return result;
    } catch (error) {
      primary = knownFailure(error) ? safeFailure(error).code : "AUTH_SNAPSHOT_FAILED";
      throw fail(primary, applied);
    } finally {
      try {
        var cleanup = [];
        if (stageCloseFailed) cleanup.push("AUTH_STAGE_CLOSE_FAILED");
        if (staged) {
          try {
            var current = await fs.promises.lstat(staged, { bigint: true });
            requireTrue(sameStage(stageIdentity, current), "AUTH_STAGE_IDENTITY_REFUSED");
            await fs.promises.unlink(staged);
          } catch (error) {
            if (error.code !== "ENOENT") cleanup.push("AUTH_ARTIFACT_CLEANUP_FAILED");
          }
        }
        if (cleanup.length) throw fail((primary || "AUTH_OPERATION_FAILED") + "; retained cleanup uncertainty: " + cleanup.join(", "), applied);
      } finally {
        if (finishStage) { stagings.delete(staging); finishStage(); }
      }
    }
  }
  function framePart(frame) {
    return "the frame at " + pageAddress(frame.url());
  }
  // Where the tab is, as a snapshot's read of it gives (scrubbed as a snapshot's is). Parts it could not read go in `unread`.
  async function pageOf(reader, unread) {
    var before = await qualify(reader);
    var packet = await send(reader, "DOMSnapshot.captureSnapshot", { computedStyles: STYLES.slice() });
    var outside = await readOutside(reader, unread);
    [before].concat(outside.map(function (frame) { return frame.read; })).forEach(function (read) {
      read.scope.closedIn.forEach(function (tag) { unread.push("what is inside <" + tag + "> (a closed shadow root)"); });
    });
    try {
      return prepare(packet, before.scope, before.frameId, Number, outside.map(function (frame) {
        return { packet: frame.packet, scope: frame.read.scope, frameId: frame.read.frameId, key: frame };
      })).page;
    } finally {
      packet = null;
      outside.forEach(function (frame) { frame.packet = null; });
    }
  }
  // A picture of the tab, or of one element, in the evidence folder (else the context's private files folder). Real
  // secrets (password and one-time-code fields, token-looking values) are blurred in every frame; nothing else is hidden.
  // `limitMs` bounds the browser's wait for the picture (the command's time when none is given).
  async function screenshot(reader, args, limitMs) {
    var picked = args.slice(1).filter(function (value) { return value !== "--full"; })[0];
    var record;
    if (picked) {
      record = refs.get(picked);
      requireTrue(record && record.reader === reader, "AUTH_TARGET_REFUSED");
    } else live(reader);
    var file = path.join(evidenceDir || outputDir, "screenshot-" + crypto.randomUUID() + ".png");
    var bound;
    var written = false;
    var page;
    try {
      if (evidenceDir) await fs.promises.mkdir(evidenceDir, { recursive: true, mode: 448 });
      if (record) bound = await bind(reader, record, "screenshot");
      var frames = reader.page.frames();
      var marked = [];
      var unmarked = [];
      try {
        for (var f = 0; f < frames.length; f++) {
          try { await frames[f].evaluate(markTokens, true); marked.push(frames[f]); } catch (markError) { unmarked.push(frames[f]); }
        }
        var options = { path: file, style: BLUR_SECRETS, timeout: limitMs || timeoutMs };
        written = true;
        if (bound) await bound.handle.screenshot(options);
        else await reader.page.screenshot(Object.assign(options, { fullPage: args.indexOf("--full") !== -1 }));
      } finally {
        for (var m = 0; m < marked.length; m++) { try { await marked[m].evaluate(markTokens, false); } catch (markError) { /* gone with its frame */ } }
      }
      // A frame that has gone since has nothing left to blur.
      var unread = unmarked.filter(function (frame) { return reader.page.frames().indexOf(frame) !== -1; }).map(framePart);
      try { page = await pageOf(reader, unread); }
      catch (readError) {
        page = { url: pageAddress(reader.page.url()) };
        unread = ["this page"];
      }
      requireTrue(evidencing || !closed, "AUTH_CONTEXT_REFUSED");
      var picture = { screenshot: file, page: page };
      if (unread.length) picture.blurNote = "Keep this picture private until you have looked at it. A password, code or token may show unblurred in a part Desk did not read: " +
        Array.from(new Set(unread)).join(", ") + ".";
      if (evidenceDir) {
        picture.survivesClose = true;
        picture.note = "The screenshot is saved in this session's evidence folder, outside the browser context's files, so it is still there after browser_context close.";
      }
      return picture;
    } catch (error) {
      if (written) { try { await fs.promises.unlink(file); } catch (unlinkError) { /* never written */ } }
      throw fail(knownFailure(error) ? safeFailure(error).code : "AUTH_SCREENSHOT_FAILED");
    } finally {
      if (bound) await disposeRecords([bound]);
    }
  }
  // Why the tab is not ready: its address, main document status, requests (hosts and codes only), console counts, whether it
  // sits on a sign-in redirect, and a picture taken within `ms` (none is kept when it does not finish in time).
  async function diagnose(page, reader, ms) {
    var rec = recorderFor(page);
    var now = Date.now();
    var pending = Array.from(rec.pending.values());
    var failed = distinctRecent(rec.done.filter(function (entry) { return entry.code; }),
      function (entry) { return [entry.host, entry.type, entry.code].join(" "); }, 10);
    var waiting = distinctRecent(pending, function (entry) { return [entry.host, entry.type].join(" "); }, 10);
    var blurNote;
    var picture = reader && reader.ready && reader.alive ? await within(screenshot(reader, ["screenshot"], ms).then(function (result) {
      blurNote = result.blurNote;
      return result.screenshot;
    }), ms, discardPicture) : undefined;
    var blank = isAboutUrl(page.url()) && Boolean(rec.lastGoto);
    return {
      url: pageAddress(page.url()),
      status: rec.mainStatus,
      mainFailed: rec.mainFailed,
      externalScheme: rec.external,
      blankAfterNavigation: blank ? { url: rec.lastGoto.url, crossOriginRedirect: rec.lastGoto.crossOriginRedirect } : undefined,
      network: {
        failed: failed.map(function (entry) { return { host: entry.host, type: entry.type, code: entry.code }; }),
        pending: waiting.map(function (entry) { return { host: entry.host, type: entry.type, ageS: Math.round((now - entry.start) / 1000) }; }),
        hosts: Array.from(new Set(rec.done.concat(pending).map(function (entry) { return entry.host; }))).slice(-20)
      },
      console: { errors: rec.errors, warnings: rec.warnings, pageErrors: rec.pageErrors },
      signIn: identityProvider(addressOf(page.url())) || rec.mainIdentity,
      screenshot: picture || null,
      blurNote: picture ? blurNote : undefined,
      screenshotSkipped: !picture
    };
  }
  // A timed-out command's tab, read before its context closes: the evidence outlives the close.
  async function timeoutEvidence() {
    evidencing = true;
    if (!selected) return null;
    return evidenceLine(await diagnose(selected, readers.get(selected), evidenceMs));
  }

  // One more read of this tab: its refs join the last REF_READS reads, and older ones go.
  function counted(reader, records) {
    reader.reads = (reader.reads || 0) + 1;
    records.forEach(function (record) { record.read = reader.reads; });
    refs.forEach(function (record, ref) { if (record.reader === reader && record.read <= reader.reads - REF_READS) refs.delete(ref); });
  }
  function unpolled(records) {
    // Ref numbers never repeat and nothing else runs during a wait, so these are still the poll's own records.
    records.forEach(function (record) { refs.delete(record.ref); });
  }
  async function settled(reader, save, applied, poll) {
    for (var attempt = 1; ; attempt++) {
      try { return await snapshot(reader, save, applied, poll); }
      catch (error) {
        // snapshot() only throws branded failures.
        if (closed || attempt >= attempts || RETRIED.indexOf(safeFailure(error).code) === -1) throw error;
        await new Promise(function (resolve) { setTimeout(resolve, SNAPSHOT_SETTLE_MS * attempt); });
      }
    }
  }
  // A wait reads nothing new: it pauses, or reads ordinary snapshots until text shows (or goes), and returns the last.
  async function wait(reader, plan, commandStarted) {
    var started = Date.now();
    var limit = Math.min(WAIT_MAX_MS, Math.floor(timeoutMs / 2));
    if (plan.ms !== undefined) {
      var ms = Math.min(plan.ms, limit);
      await sleep(ms);
      var paused = await settled(reader, false, false);
      paused.waited = { seconds: ms / 1000 };
      return paused;
    }
    var deadline = commandStarted + limit;
    var rec = recorderFor(reader.page);
    // The page counts as moving until a request ran or a line of it changed; the wait's own start is the earliest.
    var movedAt = started;
    var digest;
    var last;
    var pending = [];
    for (;;) {
      unpolled(pending);
      pending = [];
      try { last = await settled(reader, false, false, true); pending = polled.get(last); }
      catch (error) {
        if (closed || RETRIED.indexOf(safeFailure(error).code) === -1 || Date.now() >= deadline) throw error;
        last = undefined;
      }
      if (last && shows(last.snapshot, plan.text) !== plan.gone) {
        last.waited = { text: plan.text, found: true };
        counted(reader, pending);
        return last;
      }
      var now = Date.now();
      if (last) {
        var look = looks.get(last);
        if (digest !== undefined && look.digest !== digest) movedAt = now;
        digest = look.digest;
        if (rec.pending.size) movedAt = now;
      }
      var still = now - Math.max(movedAt, rec.lastActivity);
      var stuck = still >= stuckMs;
      if (last && (stuck || now >= deadline)) {
        counted(reader, pending);
        last.waited = { text: plan.text, found: false };
        var stillS = stuck ? Math.round(still / 100) / 10 : undefined;
        if (stuck) last.waited.stuck = { seconds: stillS };
        // The picture must fit in the command's time that is left, less a margin for the reply: the last poll can end late.
        var left = timeoutMs - (now - commandStarted) - REPLY_MARGIN_MS;
        last.diagnosis = await diagnose(reader.page, reader, Math.max(1, Math.min(evidenceMs, left)));
        last.hint = notReadyHint(last.diagnosis, plan.text, plan.gone, limit / 1000, stillS, cookiesLocked, authPrompts.get(last));
        return last;
      }
      // Cap each sleep to the remaining wait or stuck budget so a poll ending near the limit
      // (or a timer waking slightly early) never sleeps another full second into AUTH_TIMEOUT.
      var remaining = deadline - now;
      if (last) remaining = Math.min(remaining, stuckMs - still);
      await sleep(Math.min(WAIT_POLL_MS, Math.max(1, remaining)));
    }
  }
  // Says in `change` and `changeNote` how the page now differs from the read before the command; returns the reply.
  function reportChange(command, seen, outcome) {
    if (!seen && NAVIGATIONS.indexOf(command) === -1) return outcome;
    // A navigation with no earlier read to compare against still navigated.
    var change = seen ? difference(seen, looks.get(outcome)) : { navigated: true };
    var kind = change.navigated ? "navigated" : change.added || change.removed ? "changed" : "none";
    outcome.change = kind;
    outcome.changeNote = kind === "navigated" ?
      "The " + command + " navigated: the page is now " + outcome.page.url + (outcome.page.title ? " (" + outcome.page.title + ")" : "") + "." :
      kind === "changed" ?
        "The " + command + " changed the page without navigating: " + plural(change.added, "line") + " added and " + plural(change.removed, "line") + " removed since your last read." :
        noChangeNote(command);
    return outcome;
  }
  // A load that never finishes (see LOAD_GRACE_MS) is not a failed navigation: what the page shows is read as it is. A
  // page that tried to open an app stops waiting for the load shortly after, as the launch is what holds the load back.
  async function loaded(page, mark) {
    var rec = recorderFor(page);
    var finished = false;
    var load = page.waitForLoadState("load", { timeout: Math.max(1, Math.min(LOAD_GRACE_MS, Math.floor(timeoutMs / 4))) }).then(function () { finished = true; }, function () { finished = true; });
    await Promise.race([load, until(function () { return finished || rec.launchCount > mark; }, LOAD_GRACE_MS)]);
    if (!finished) await Promise.race([load, sleep(LAUNCH_SETTLE_MS)]);
  }
  async function until(test, ms) {
    var end = Date.now() + Math.min(ms, Math.floor(timeoutMs / 4));
    while (!test()) {
      if (Date.now() >= end) return false;
      await sleep(50);
    }
    return true;
  }
  function launchesAfter(rec, mark) {
    return rec.launches.filter(function (entry) { return entry.seq > mark; });
  }
  function schemesOf(list) {
    return Array.from(new Set(list.map(function (entry) { return entry.scheme; })));
  }
  // The page tried to open an app while `command` ran: refused already, so the page is left to take its web path.
  // Either it does so by itself, or desk-web follows the web option it offers, by role and name, once. The reply says which.
  async function followLaunch(reader, command, outcome, mark) {
    var rec = recorderFor(reader.page);
    var option = launch.webOptionIn(outcome.snapshot);
    var fresh = launchesAfter(rec, mark);
    if (!fresh.length && option) {
      await until(function () { return rec.launchCount > mark; }, LAUNCH_GRACE_MS);
      fresh = launchesAfter(rec, mark);
    }
    if (!fresh.length) return outcome;
    var last = fresh[fresh.length - 1];
    var how = "none";
    var problem;
    var end = Date.now() + Math.min(WEB_PATH_WAIT_MS, Math.floor(timeoutMs / 4));
    for (;;) {
      if (rec.moves > last.moves) { how = "page"; break; }
      if (option) {
        try {
          outcome = await execute(["click", option.ref], true);
          how = "followed";
        } catch (error) {
          problem = "its click did not complete";
        }
        break;
      }
      if (Date.now() >= end) break;
      // The page may show its web option a moment after the launch (Zoom does, about two seconds later), or move on by itself.
      await sleep(WEB_PATH_POLL_MS);
      outcome = await settled(reader, false, true);
      option = launch.webOptionIn(outcome.snapshot);
    }
    if (how === "page") outcome = await settled(reader, false, true);
    rec.reported = rec.launchCount;
    outcome.appLaunch = launch.report({ schemes: schemesOf(fresh), host: last.host, how: how, option: option, url: outcome.page.url, problem: problem, opens: rec.held.tell() });
    return outcome;
  }
  // GitHub's enterprise SSO page: its Continue is pressed once and the reply says whether Entra renewed the session.
  async function followSso(reader, outcome) {
    var option = sso.isSsoPage(addressOf(reader.page.url())) ? sso.continueIn(outcome.snapshot) : null;
    if (!option) return outcome;
    try { outcome = await execute(["click", option.ref], true); } catch (error) { return outcome; }
    var end = Date.now() + Math.min(WEB_PATH_WAIT_MS, Math.floor(timeoutMs / 4));
    var url = addressOf(reader.page.url());
    while ((sso.isSsoPage(url) || sso.onEntra(url)) && Date.now() < end) {
      await sleep(WEB_PATH_POLL_MS); url = addressOf(reader.page.url());
    }
    outcome = await settled(reader, false, true);
    url = addressOf(reader.page.url());
    var ssoState = sso.isSsoPage(url) ? "stalled" : (identityProvider(url) || authPrompts.get(outcome)) ? "needs_person" : "renewed";
    outcome.sso = sso.report(ssoState, { cookiesLocked: cookiesLocked });
    return outcome;
  }
  // A read never acts: a launch it finds that no reply has told yet is reported with the page's web option and its click.
  function reportLaunch(reader, outcome) {
    var rec = recorderFor(reader.page);
    if (rec.reported >= rec.launchCount) return outcome;
    var fresh = launchesAfter(rec, rec.reported);
    var last = fresh[fresh.length - 1];
    var moved = rec.moves > last.moves;
    rec.reported = rec.launchCount;
    outcome.appLaunch = launch.report({ schemes: schemesOf(fresh), host: last.host, how: moved ? "page" : "none", option: moved ? null : launch.webOptionIn(outcome.snapshot), url: outcome.page.url, opens: rec.held.tell() });
    return outcome;
  }
  // When a page lands on a sign-in host or shows a visible password/OTP input in a headless copy, tell the agent right away
  // how to proceed without looping on mine or asking the person to click a headless window they cannot see.
  function reportSignIn(reader, outcome) {
    if (!outcome.sso && (identityProvider(addressOf(reader.page.url())) || authPrompts.get(outcome))) {
      outcome.signIn = signInReport(cookiesLocked, authPrompts.get(outcome));
      if (outcome.diagnosis && !outcome.diagnosis.signIn && outcome.hint) {
        outcome.hint += " This page also shows a visible sign-in input; follow signIn to continue in the live browser.";
      }
    }
    return outcome;
  }
  // Commands that act on the page itself: scripts, raw input, storage, the console and dialogs. Nothing here is refused;
  // what a script returns is returned as it is.
  async function raw(command, args, page) {
    requireTrue(page && !page.isClosed(), "AUTH_CONTEXT_REFUSED");
    var reply = {};
    var scripted = command === "eval" || command === "run-code";
    var onRef = async function (ref, run) {
      requireTrue(/^e[1-9]\d*$/.test(ref), "AUTH_TARGET_REFUSED");
      var reader = await readerFor(page);
      var record = refs.get(ref);
      requireTrue(record && record.reader === reader, "AUTH_TARGET_REFUSED");
      var bound = await bind(reader, record, command);
      try { return await run(bound.handle); } finally { await disposeRecords([bound]); }
    };
    try {
      var value;
      if (command === "eval") {
        // Playwright runs a string as an expression and hands back a function uncalled, so a function is called here (with the
        // element, when a ref is given) through the browser's own protocol, which a page's content-security policy cannot block.
        var evaluate = async function (element) {
          var source = await page.evaluateHandle(args[1]);
          try { return await page.evaluate(CALL, [source, element]); }
          finally { await source.dispose(); }
        };
        value = args.length === 3 ? await onRef(args[2], evaluate) : await evaluate(null);
      }
      else if (command === "run-code") value = await (new Function("return (" + args[1] + ")")())(page);
      else if (command === "console") {
        var levels = ["error", "warning", "info", "log", "debug"];
        var floor = args[1] === undefined ? levels.length - 1 : levels.indexOf(args[1]);
        requireTrue(floor !== -1, "AUTH_ARGUMENTS_REFUSED");
        value = recorderFor(page).messages.filter(function (message) {
          var rank = levels.indexOf(message.type);
          return rank === -1 || rank <= floor;
        });
      }
      else if (command === "keydown") await page.keyboard.down(args[1]);
      else if (command === "keyup") await page.keyboard.up(args[1]);
      else if (command === "mousemove") await page.mouse.move(Number(args[1]), Number(args[2]));
      else if (command === "mousedown") await page.mouse.down(args[1] ? { button: args[1] } : undefined);
      else if (command === "mouseup") await page.mouse.up(args[1] ? { button: args[1] } : undefined);
      else if (command === "upload") await onRef(args[1], function (handle) { return handle.setInputFiles(args.slice(2)); });
      else if (command === "dialog-accept") { page.once("dialog", function (dialog) { dialog.accept(args[1]).catch(function () {}); }); value = "the next dialog will be accepted"; }
      else if (command === "dialog-dismiss") { page.once("dialog", function (dialog) { dialog.dismiss().catch(function () {}); }); value = "the next dialog will be dismissed"; }
      else {
        var parts = command.split("-");
        value = await page.evaluate(STORE, [parts[0] === "localstorage" ? "local" : "session", parts[1], args[1], args[2]]);
      }
      throwIfGitHubHeld();
      dataOnly(value);
      if (value !== undefined) reply.result = value;
      reply.page = { url: pageAddress(page.url()) };
      return reply;
    } catch (error) {
      if (knownFailure(error)) throw error;
      throwIfGitHubHeld();
      throw fail(scripted ? "AUTH_SCRIPT_FAILED" : "AUTH_ACTION_FAILED", !scripted, scripted && error ? error.message : undefined);
    }
  }
  // Runs one command. Once a kind's note has been read, the agent's next action opens that kind for good, whenever the
  // request comes: a page may ask for it well after the command returned, and one sign-in passes through several addresses.
  // A request held back while no command ran, or during a look, is told in this reply instead of failing it.
  async function told(args, turn) {
    var looking = LOOKS.indexOf(args && args[0]) !== -1;
    if (!looking) Object.keys(github).forEach(function (kind) { if (hasRead(turn, github[kind])) github[kind].open = true; });
    guard.turn = turn;
    try {
      var result = await execute(args);
      // A look does not repeat a kind's note.
      if (looking) guard.held = guard.held.filter(function (request) { return !hasRead(turn, github[request.kind]); });
      if (guard.held.length) result.githubSession = tellGitHub(turn);
      return result;
    } finally { guard.turn = null; }
  }
  async function execute(args, inner) {
    var commandStarted = Date.now();
    checkArgs(args);
    requireTrue(!closed, "AUTH_CONTEXT_REFUSED");
    await ensureGuard();
    var pages = context.pages();
    var page = selected;
    var command = args[0];
    if (command === "tab-select") {
      requireTrue(Number(args[1]) < pages.length, "AUTH_TAB_REFUSED");
      page = pages[Number(args[1])];
      // A tab in the background has no focus and paints lazily, so clicks and keys land on the one in front.
      try { await page.bringToFront(); } catch (error) { throw fail("AUTH_TAB_ACTION_FAILED"); }
      selected = page;
    }
    if (command === "tab-new") {
      try { page = await context.newPage(); selected = page; } catch (error) { throw fail("AUTH_TAB_ACTION_FAILED", true); }
    }
    if (command === "tab-list") return { tabs: context.pages().map(function (tab, index) { return { index: index, selected: tab === selected, url: pageAddress(tab.url()) }; }) };
    if (command === "tab-close") {
      try {
        if (args.length === 2) {
          requireTrue(Number(args[1]) < pages.length, "AUTH_TAB_REFUSED");
          page = pages[Number(args[1])];
        }
        requireTrue(page && context.pages().indexOf(page) !== -1 && !page.isClosed(), "AUTH_TAB_REFUSED");
        await page.close();
        if (page === selected || context.pages().indexOf(selected) === -1) selected = context.pages()[0];
        dropRefs(page);
        return selected ? { closed: true, page: { url: pageAddress(selected.url()) } } : { closed: true };
      }
      catch (error) { throw fail(knownFailure(error) ? safeFailure(error).code : "AUTH_TAB_ACTION_FAILED", true); }
    }
    if (RAW.indexOf(command) !== -1) return raw(command, args, page);
    var reader;
    try { reader = await readerFor(page); }
    catch (error) {
      throw fail(knownFailure(error) ? safeFailure(error).code : "AUTH_READER_SETUP_FAILED", command === "tab-new");
    }
    if (command === "open-app") {
      var held = recorderFor(page).held.told;
      if (held) return { openApp: await launch.openHeld(options.opener, held), page: { url: pageAddress(page.url()) } };
      return Object.assign(reportSignIn(reader, reportLaunch(reader, await settled(reader, false, false))), { openApp: { handedOver: false, note: launch.NOTHING_HELD } });
    }
    if (command === "snapshot" && args[1] === "--interactive") return narrow(reportSignIn(reader, reportLaunch(reader, await settled(reader, false, false))), { interactive: true });
    if (command === "find") return narrow(reportSignIn(reader, reportLaunch(reader, await settled(reader, false, false))), { find: args[1] });
    if (command === "snapshot" || command === "tab-select" || command === "tab-new") return reportSignIn(reader, reportLaunch(reader, await settled(reader, args[1] === "--save", command === "tab-new")));
    if (command === "wait") {
      // The polls move reader.last, so the read to compare with is taken first.
      var before = reader.last;
      var waited = await wait(reader, waitPlan(args), commandStarted);
      return reportChange(command, before, reportSignIn(reader, reportLaunch(reader, waited)));
    }
    if (command === "screenshot") return screenshot(reader, args);
    var applied = false;
    // What the agent last saw of this tab, before the action changes it.
    var seen = reader.last;
    var rec = recorderFor(reader.page);
    var mark = rec.launchCount;
    if (!inner) rec.held.began(NAVIGATIONS.indexOf(command) !== -1);
    try {
      var arrival = { timeout: timeoutMs, waitUntil: "commit" };
      if (NAVIGATIONS.concat(["resize", "mousewheel"]).indexOf(command) !== -1) {
        applied = true;
        if (command === "goto") {
          rec.lastGoto = isAboutUrl(args[1]) ? null : { url: pageAddress(args[1]), origin: originOf(addressOf(args[1])), crossOriginRedirect: false };
          await page.goto(args[1], arrival);
        }
        if (command === "go-back") { rec.lastGoto = null; await page.goBack(arrival); }
        if (command === "go-forward") { rec.lastGoto = null; await page.goForward(arrival); }
        if (command === "reload") await page.reload(arrival);
        if (NAVIGATIONS.indexOf(command) !== -1) {
          await loaded(page, mark);
          rec.noteOrigin(page.url());
        }
        if (command === "resize") await page.setViewportSize({ width: Number(args[1]), height: Number(args[2]) });
        if (command === "mousewheel") await page.mouse.wheel(Number(args[1]), Number(args[2]));
      } else if (command === "press" && args.length === 2) {
        applied = true;
        await page.keyboard.press(args[1]);
      } else {
        requireTrue(/^e[1-9]\d*$/.test(args[1]), "AUTH_TARGET_REFUSED");
        var record = refs.get(args[1]);
        requireTrue(record && record.reader === reader, "AUTH_TARGET_REFUSED");
        // A live page (Teams) changes somewhere every few milliseconds, so the ref is re-resolved now, wherever its
        // node is: the main document, a child frame's, or an out-of-process frame's.
        var bound = await bind(reader, record, command);
        // Steps share one deadline inside the command's time, so Playwright fails a stalled one first and the context stays open.
        var actionDeadline = Date.now() + Math.min(ACTION_MAX_MS, Math.floor(timeoutMs / 2));
        var actionOptions = function () { return { timeout: Math.max(1, actionDeadline - Date.now()) }; };
        var actionError;
        var typed;
        try {
          applied = true;
          // Playwright waits for an element to be enabled before scrolling it into view, but some pages enable a control
          // only once it has been seen (GitHub's OAuth "Authorize" button), so it would wait forever. Scroll first.
          await bound.handle.scrollIntoViewIfNeeded(actionOptions());
          var method = command === "select" ? "selectOption" : command;
          if (command === "type") {
            // Keys go wherever focus is, and a page can move it (an autofocus box, a timer after focus): the target must
            // hold it before each key. Focus taken before the first is taken back once; taken again, or taken while
            // typing, stops the typing with nothing more sent.
            for (var tries = 0; ; tries++) {
              await bound.handle.focus();
              if ((await bound.handle.evaluate(FOCUSED)) === true) break;
              requireTrue(tries < 1, "AUTH_FOCUS_MOVED");
            }
            var keys = Array.from(args[2]);
            for (var at = 0; at < keys.length; at++) {
              if (at) requireTrue((await bound.handle.evaluate(FOCUSED)) === true, "AUTH_FOCUS_MOVED");
              await page.keyboard.type(keys[at]);
            }
          } else if (args.length === 3) await bound.handle[method](args[2], actionOptions());
          else await bound.handle[method](actionOptions());
          // Typed text is redacted from every snapshot, so the field itself says whether it now holds it; only the
          // verdict comes back, never the field's text.
          if (command === "fill" || command === "type") typed = { verified: (await bound.handle.evaluate(HOLDS, [args[2], command])) === true };
        } catch (error) {
          actionError = error;
          if (error && error.name === "TimeoutError") throw actionTimeoutFailure(error);
          throw error;
        } finally {
          // A failed disposal stays owned for close; the action's own refusal is the primary report.
          try { await disposeRecords([bound]); } catch (cleanupError) { if (!actionError) throw cleanupError; }
        }
      }
      async function readOutcome() {
        var reply;
        try { reply = await settled(reader, false, applied); }
        catch (error) {
          // A page still loading changes faster than it can be read. The navigation itself went through, so it says so
          // and how to read the page, rather than refusing what already happened.
          if (NAVIGATIONS.indexOf(command) === -1 || closed || RETRIED.indexOf(safeFailure(error).code) === -1) throw error;
          var loading = pageAddress(page.url());
          reply = { navigated: true, page: { url: loading }, change: "navigated", changeNote: "The " + command + " navigated: the page is now " + loading + ", still loading.", hint: "The page is still loading, so it was not read yet. Run [\"wait\",\"<text you expect>\"] (or [\"wait\",\"3\"]) to read it once it settles." };
        }
        throwIfGitHubHeld();
        return reply;
      }
      function landedBlank(reply) {
        return isAboutUrl(page.url()) || reply.page.url === "about:";
      }
      var outcome = await readOutcome();
      // A first navigation that redirects across origins can leave a fresh context on about:blank; retry the navigation once.
      if (command === "goto" && rec.lastGoto && rec.launchCount === mark && landedBlank(outcome)) {
        await page.goto(args[1], arrival);
        await loaded(page, mark);
        rec.noteOrigin(page.url());
        outcome = await readOutcome();
        if (landedBlank(outcome)) outcome.hint = blankNavigationHint(rec.lastGoto);
      }
      if (outcome.navigated) return outcome;
      if (typed) outcome.typed = typed;
      if (!inner && (command === "click" || NAVIGATIONS.indexOf(command) !== -1)) {
        outcome = await followLaunch(reader, command, outcome, mark);
        if (!protectGitHubSession) outcome = await followSso(reader, outcome);
      } else if (!inner) reportLaunch(reader, outcome);
      if (!inner) reportSignIn(reader, outcome);
      reportChange(command, seen, outcome);
      return outcome;
    } catch (error) {
      if (knownFailure(error) && safeFailure(error).code === "AUTH_GITHUB_SESSION_PROTECTED") throw error;
      throwIfGitHubHeld();
      throw fail(knownFailure(error) ? safeFailure(error).code : "AUTH_ACTION_FAILED", applied);
    }
  }
  function bounded(work) {
    var timer;
    return Promise.race([work, new Promise(function (_, reject) {
      timer = setTimeout(function () { closed = true; readers.forEach(function (reader) { reader.epoch++; }); reject(fail("AUTH_TIMEOUT", true)); }, timeoutMs);
    })]).finally(function () { clearTimeout(timer); });
  }
  return {
    // `given` is the server call this command came in; without one, the command is its own turn.
    call: function (args, given) {
      var turn = given || startTurn();
      var result = queue.then(function () {
        var work = told(args, turn);
        pending.add(work);
        work.then(function () { pending.delete(work); }, function () { pending.delete(work); });
        return bounded(work);
      }).catch(async function (error) {
        var evidence = null;
        var note;
        if (knownFailure(error) && safeFailure(error).code === "AUTH_TIMEOUT") {
          if (guard.held.length) note = tellGitHub(turn);
          evidence = await timeoutEvidence().catch(function () { return null; });
          try {
            try { await bounded(closeContext()); } catch (closeError) { throw withEvidence(fail("AUTH_TIMEOUT_CLOSE_FAILED", true), evidence, note); }
          } finally {
            await bounded(Promise.all(Array.from(stagings))).catch(function () {});
          }
        }
        throw knownFailure(error) ? withEvidence(error, evidence, note) : fail("AUTH_OPERATION_FAILED");
      }).finally(function () { if (!given) endTurn(turn); });
      queue = result.catch(function () {});
      return result;
    },
    close: async function () {
      closed = true;
      readers.forEach(function (reader) { reader.epoch++; });
      try {
        await bounded(closeContext());
        await bounded(Promise.allSettled(Array.from(pending)));
        var fileClosures = await Promise.allSettled(Array.from(stageHandles).map(async function (file) {
          await file.close();
          stageHandles.delete(file);
        }));
        if (fileClosures.some(function (result) { return result.status === "rejected"; })) throw fail("AUTH_STAGE_CLOSE_FAILED");
        refs.clear();
        await disposeRecords(Array.from(cleanupRecords));
        // Closing the owned persistent context closes its CDP targets; stale detach calls can fail after that.
        if (guard.cdp && guard.listener) {
          guard.cdp.off("Fetch.requestPaused", guard.listener);
          guard.listener = null;
        }
        readers.forEach(unwatch);
        readers.clear();
      } catch (error) {
        var primary = knownFailure(error) ? safeFailure(error).code : "AUTH_CLOSE_FAILED";
        throw fail(primary + "; retained cleanup uncertainty: AUTH_CLOSE_FAILED");
      }
    }
  };
}

module.exports = { create: create, prepare: prepare, inspect: inspect, fingerprint: fingerprint, HOLDS: HOLDS, FOCUSED: FOCUSED, STORE: STORE, CALL: CALL, checkArgs: checkArgs, fail: fail, safeFailure: safeFailure, FAILURES: FAILURES, renderText: renderText, TEXT_BUDGET: TEXT_BUDGET, FAILURE_CODES: Object.keys(FAILURES), startTurn: startTurn, endTurn: endTurn, hasRead: hasRead };
