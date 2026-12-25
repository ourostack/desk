// Shared GitHub session protection for disposable `mine` profile copies:
// A `mine` copy holds a clone of the person's live Edge/Chrome Cookies database and is deleted on close.
// GitHub rotates or revokes session tokens server-side on account switching, sign-in or sign-out, session mutation,
// and SAML SSO authorization, so running those flows in a disposable copy leaves the live browser holding
// a stale invalidated cookie and signs the person out of GitHub.

"use strict";

var GITHUB_EXACT_HOSTS = ["github.com", "www.github.com"];
var GHE_TENANT_HOST = /^[a-z0-9-]+\.ghe\.com$/u;

// What a request to each path does to the session, in words that follow "meant to".
var MUTATING_PATHS = [
  [/^\/logout(?:\/|$)/iu, "sign out"],
  [/^\/(?:switch_account|account_switcher|sessions\/switch)(?:\/|$)/iu, "switch accounts"],
  [/^\/(?:signup|password_reset)(?:\/|$)/iu, "sign in"],
  [/^\/login\/?$/iu, "sign in"],
  [/^\/sessions?(?:\/|$)/iu, "sign in"],
  [/^\/(?:orgs|enterprises|businesses)\/[^/]+\/(?:sso|saml)(?:\/|$)/iu, "sign in"],
  [/^\/saml\/(?:consume|sso|login|initiate)(?:\/|$)/iu, "sign in"]
];

function normalizeHost(hostname) {
  return String(hostname || "").toLowerCase().replace(/\.+$/u, "");
}

function isGitHubHost(url, extraHosts) {
  if (!url || !/^https?:$/u.test(url.protocol)) return false;
  var host = normalizeHost(url.hostname);
  if (GITHUB_EXACT_HOSTS.indexOf(host) !== -1 || GHE_TENANT_HOST.test(host)) return true;
  if (!extraHosts || !extraHosts.length) return false;
  return extraHosts.some(function (candidate) { return normalizeHost(candidate) === host; });
}

function kindOfPath(pathname) {
  var found = MUTATING_PATHS.find(function (entry) { return entry[0].test(pathname); });
  return found ? found[1] : null;
}

function mutatingKind(pathname) {
  var collapsed = String(pathname).replace(/\/{2,}/gu, "/");
  var kind = kindOfPath(collapsed);
  if (kind) return kind;
  var decoded;
  try { decoded = decodeURIComponent(collapsed); } catch (error) { return null; }
  if (decoded === collapsed) return null;
  return kindOfPath(new URL(decoded.replace(/\/{2,}/gu, "/"), "https://github.invalid").pathname.replace(/\/{2,}/gu, "/"));
}

// "sign out", "switch accounts" or "sign in" (single sign-on and sudo included) for a request that can end the session; else null.
function guardedKind(url, extraHosts) {
  return isGitHubHost(url, extraHosts) ? mutatingKind(url.pathname) : null;
}

// CDP Fetch.enable patterns scoped to GitHub web hosts (plus any test hosts), so non-GitHub traffic pays no pause cost.
function fetchPatterns(extraHosts) {
  var hosts = GITHUB_EXACT_HOSTS.concat(["*.ghe.com"]);
  (extraHosts || []).forEach(function (host) {
    var clean = normalizeHost(host);
    if (clean && hosts.indexOf(clean) === -1) hosts.push(clean);
  });
  return hosts.map(function (host) {
    return { urlPattern: "*://" + host + "*", requestStage: "Request" };
  });
}

module.exports = {
  guardedKind: guardedKind,
  fetchPatterns: fetchPatterns
};
