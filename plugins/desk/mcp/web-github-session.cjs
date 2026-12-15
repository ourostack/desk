// Shared GitHub session protection for disposable `mine` profile copies:
// A `mine` copy holds a clone of the person's live Edge/Chrome Cookies database and is deleted on close.
// GitHub rotates or revokes session tokens server-side on account switching, sign-in or sign-out, session mutation,
// and SAML SSO authorization, so running those flows in a disposable copy leaves the live browser holding
// a stale invalidated cookie and signs the person out of GitHub.

"use strict";

var GITHUB_EXACT_HOSTS = ["github.com", "www.github.com"];
var GHE_TENANT_HOST = /^[a-z0-9-]+\.ghe\.com$/u;

var MUTATING_PATHS = [
  /^\/(?:switch_account|account_switcher)(?:\/|$)/iu,
  /^\/(?:logout|signup|password_reset)(?:\/|$)/iu,
  /^\/login\/?$/iu,
  /^\/sessions?(?:\/|$)/iu,
  /^\/(?:orgs|enterprises|businesses)\/[^/]+\/(?:sso|saml)(?:\/|$)/iu,
  /^\/saml\/(?:consume|sso|login|initiate)(?:\/|$)/iu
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

function matchesMutatingPath(pathname) {
  var collapsed = String(pathname).replace(/\/{2,}/gu, "/");
  if (MUTATING_PATHS.some(function (pattern) { return pattern.test(collapsed); })) return true;
  var decoded;
  try { decoded = decodeURIComponent(collapsed); } catch (error) { return false; }
  if (decoded === collapsed) return false;
  var normalized = new URL(decoded.replace(/\/{2,}/gu, "/"), "https://github.invalid").pathname.replace(/\/{2,}/gu, "/");
  return MUTATING_PATHS.some(function (pattern) { return pattern.test(normalized); });
}

// Whether a parsed URL targets a GitHub web endpoint that rotates or invalidates shared session cookies.
function isProtectedTarget(url, extraHosts) {
  return isGitHubHost(url, extraHosts) && matchesMutatingPath(url.pathname);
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
  isProtectedTarget: isProtectedTarget,
  fetchPatterns: fetchPatterns
};
