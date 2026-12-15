// Enterprise SSO for the owned browser: GitHub sends a managed (EMU) account's page to an SSO page whose one
// "Continue" button goes through Entra and comes back to the page. desk-web presses it once, and says in the reply
// whether the person's Entra session renewed by itself or Entra asked for a person.

"use strict";

var SSO_PATH = /^\/enterprises\/[^/]+\/sso\/?$/u;
var ENTRA_HOSTS = ["login.microsoftonline.com", "login.windows.net", "login.microsoft.com"];

function isSsoPage(url) {
  return !!url && url.hostname === "github.com" && SSO_PATH.test(url.pathname);
}

function onEntra(url) {
  return !!url && ENTRA_HOSTS.indexOf(url.hostname) !== -1;
}

function nameOf(node) {
  if (node.name) return node.name;
  var words = [];
  (function collect(n) {
    if (n.role === "text") { if (typeof n.text === "string" && n.text !== "[redacted]") words.push(n.text); return; }
    (n.children || []).forEach(collect);
  })(node);
  return words.join(" ");
}

// The SSO page's Continue button in a snapshot tree: { ref, name }, or null.
function continueIn(tree) {
  var found = null;
  (function walk(node) {
    if (found) return;
    if (node.ref && node.visible !== false && node.role === "button" && /^continue$/iu.test(String(nameOf(node)).replace(/\s+/g, " ").trim())) found = { ref: node.ref, name: "Continue" };
    (node.children || []).forEach(walk);
  })(tree);
  return found;
}

// `state` is "renewed" (back on GitHub), "needs_person" (Entra asked for a sign-in) or "stalled" (neither).
function report(state, options) {
  if (state === "renewed") return { state: state, note: "desk-web pressed the enterprise SSO page's Continue; Entra renewed the session without a person and GitHub returned to the page." };
  if (state === "needs_person") {
    if (options && options.cookiesLocked) {
      return {
        state: state,
        reason: "cookies_locked",
        headless: true,
        note: "desk-web pressed the enterprise SSO page's Continue, but Entra asked to sign in inside a headless browser copy that skipped Windows Edge's locked Cookies file (EBUSY). The person cannot see this window.",
        keepWorking: "close this context and switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) to act inside the person's running browser, or read the same content through an API or CLI; reopening mine hits the same lock while that browser is open"
      };
    }
    return {
      state: state,
      reason: "session_not_present",
      headless: true,
      note: "desk-web pressed the enterprise SSO page's Continue, but Entra did not accept this profile copy's session and asked to sign in inside a headless window the person cannot see; desk-web never types a password or copies a token.",
      keepWorking: "work on pages that do not need the enterprise account, read the same content through the API, or switch to the harness's live browser extension (browser-use on Copilot, Claude in Chrome on Claude Code) to complete sign-in in the person's own browser and then open a new context with browser_context so the copy has it"
    };
  }
  return { state: state, note: "desk-web pressed the enterprise SSO page's Continue, and the page did not leave it in time.", keepWorking: "run [\"wait\",\"3\"] and read the page again, or press Continue once more" };
}

module.exports = { isSsoPage: isSsoPage, onEntra: onEntra, continueIn: continueIn, report: report };
