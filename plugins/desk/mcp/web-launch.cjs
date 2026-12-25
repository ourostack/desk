"use strict";

var fs = require("node:fs");
var path = require("node:path");

// Sites that try to open a desktop app (Zoom, Teams, Slack, Figma, Spotify, Discord, Notion, Microsoft 365) all do the
// same two things: they point the page at an app address (zoommtg:, msteams:, slack:), and they offer a web option for when
// that fails. desk-web refuses the launch, so the page sees "no app" and runs its own fallback; when it only offers a
// button, this finds that button by what it says, not by which site it is on. An agent that decides on the app
// itself opens it with ["open-app"]; a page cannot.

// What a web option names, and the verb that makes it an invitation to use it.
var TARGET = /\b(?:browser|web ?app|web ?version|web ?client|web ?player|on (?:the )?web)\b/u;
var VERB = /\b(?:continue|open|use|join|launch|stay|proceed|view|try|run|listen|play|start|sign in|log in|browse|keep)\b/u;
// Controls that mention a browser or the web without being a way into the page.
var NOT = /\b(?:download|install|get the|add to|extension|store|update|upgrade|unsupported|supported|other browsers?|change browser|switch|learn|help|how to|why|desktop|mobile)\b/u;
var NAME_CHARS = 100;

function nameOf(node) {
  if (node.name) return node.name;
  var words = [];
  (function collect(n) {
    if (n.role === "text") { if (typeof n.text === "string" && n.text !== "[redacted]") words.push(n.text); return; }
    n.children.forEach(collect);
  })(node);
  return words.join(" ");
}

function plain(name) { return name.replace(/\s+/gu, " ").trim(); }

function isWebOption(name) {
  var lower = name.toLowerCase();
  return name.length > 0 && name.length <= NAME_CHARS && TARGET.test(lower) && VERB.test(lower) && !NOT.test(lower);
}

// The best candidate: a link or button before a styled element, then the shorter name, then page order.
function best(found) {
  return found.map(function (entry, index) { return { entry: entry, index: index }; }).sort(function (a, b) {
    return (b.entry.tier - a.entry.tier) || (a.entry.name.length - b.entry.name.length) || (a.index - b.index);
  })[0].entry;
}

// The page's own web option in a snapshot tree: { ref, role, name }, or null. Only what the page shows has a ref.
function webOptionIn(tree) {
  var found = [];
  (function walk(node) {
    if (node.ref && node.visible !== false) {
      var tier = node.role === "link" || node.role === "button" ? 2 : node.role === "generic" ? 1 : 0;
      var name = plain(nameOf(node));
      if (tier && isWebOption(name)) found.push({ ref: node.ref, role: tier === 2 ? node.role : "control", name: name, tier: tier });
    }
    (node.children || []).forEach(walk);
  })(tree);
  if (!found.length) return null;
  var chosen = best(found);
  return { ref: chosen.ref, role: chosen.role, name: chosen.name };
}

// The same, in a fresh browser's snapshot text (`- button "Join from browser" [ref=e5]`), which keeps no tree.
function webOptionInText(text) {
  var found = [];
  String(text).split("\n").forEach(function (line) {
    var match = /^\s*- (link|button)\s+"((?:[^"\\]|\\.)*)".*\[ref=((?:f\d+)?e\d+)\]/u.exec(line);
    if (!match) return;
    var name = plain(match[2].replace(/\\(.)/gu, "$1"));
    if (isWebOption(name)) found.push({ ref: match[3], role: match[1], name: name, tier: 2 });
  });
  if (!found.length) return null;
  var chosen = best(found);
  return { ref: chosen.ref, role: chosen.role, name: chosen.name };
}

// ---- a launch that was held back ----

// Schemes a browser uses for its own pages: a failed request to one is not an app launch.
var BROWSER_SCHEMES = ["about", "blob", "chrome", "chrome-error", "chrome-extension", "chrome-untrusted", "data", "devtools", "file", "javascript", "view-source"];

function addressOf(raw) {
  try { return new URL(String(raw)); } catch (error) { return null; }
}

// The scheme of an address that is not a web page or one of the browser's own, such as the msteams: of an app launch.
function externalScheme(url) {
  if (!url || /^(?:https?|wss?):$/u.test(url.protocol)) return undefined;
  var scheme = url.protocol.replace(/:$/u, "");
  return BROWSER_SCHEMES.indexOf(scheme) === -1 && /^[a-z][a-z0-9+.-]{0,29}$/u.test(scheme) ? scheme : undefined;
}

function isMainNavigation(page, request) {
  try { return request.isNavigationRequest() && request.frame() === page.mainFrame(); } catch (error) { return false; }
}

// The address of the site that asked for the launch: the frame's own when a frame on another site asked, else the tab's. Null when neither is a web page.
function siteUrl(page, request) {
  var places = [page.url()];
  try { if (request.frame() !== page.mainFrame()) places.unshift(request.frame().url()); } catch (error) { /* the frame has gone */ }
  return places.map(addressOf).find(function (url) { return url && /^https?:$/u.test(url.protocol); }) || null;
}

// The launch one tab last tried, { scheme, host, address }. Its address can carry a meeting passcode or a token, so it is
// held here, in memory, and nowhere else. `told` is the one a reply has reported, the only one ["open-app"] opens, so an
// agent decides about the app and site it was shown. It lasts until its tab loads another page; one no reply has reported
// yet outlasts a load only when that load came in the same command (the page's own web path, or its web option).
function holder() {
  return {
    count: 0, begun: 0, latest: null, told: null,
    tried: function (entry) { this.latest = Object.assign({ seq: ++this.count }, entry); },
    began: function (navigates) { this.begun = this.count; if (navigates) this.latest = this.told = null; },
    left: function () { this.told = null; if (this.latest && this.latest.seq <= this.begun) this.latest = null; },
    tell: function () { var entry = this.latest; if (entry) { this.told = entry; this.latest = null; } return entry; }
  };
}

// In a fresh browser the page lives in the driver's own process, which runs this module's default export for each tab. The
// holder stays there on the page; Desk learns from the mark file's size that some tab tried a launch, then asks the tab.
var MARK = "app-launches";

// The browser's own console line about a launch quotes the whole link, so only its scheme is kept.
function withoutLink(text) {
  return String(text).replace(/^(Failed to launch|Not allowed to launch|Launched external handler for) '([a-z][a-z0-9+.-]*:).*'/su, "$1 '$2[held back]'");
}
function quiet(message) {
  var text = withoutLink(message.text());
  message.text = function () { return text; };
  return message;
}
// The driver writes every tab's console to a file, from events and, for a tab the page opened, from the messages so far.
// Both come through its Page class, which is changed once.
function quietConsole(pages) {
  var emit = pages.emit;
  var consoleMessages = pages.consoleMessages;
  pages.emit = function (name, message) {
    if (name === "console") quiet(message);
    return emit.apply(this, arguments);
  };
  pages.consoleMessages = async function () { return (await consoleMessages.apply(this, arguments)).map(quiet); };
}

// A tab can try a launch before the driver announces it: until then its navigations reach only the browser context. This keeps
// them, and the function it returns gives a new tab's own back, oldest first, as { name, request }.
function earlyRequests(context) {
  var early = [];
  ["request", "requestfailed"].forEach(function (name) {
    context.on(name, function (request) {
      if (!pageOf(request) && request.isNavigationRequest()) early.push({ name: name, request: request });
    });
  });
  return function (page) {
    var own = early.filter(function (entry) { return pageOf(entry.request) === page; });
    early = early.filter(function (entry) { return own.indexOf(entry) === -1; });
    return own;
  };
}
function pageOf(request) {
  try { return request.frame().page(); } catch (error) { return null; /* its tab is not announced yet */ }
}

// The driver runs this for each tab, some time after the tab opened. So the first one also watches the context, and every
// later tab is watched from the moment it is announced.
async function watchPage(input) {
  var page = input.page;
  var context = page.context();
  if (!context.deskEarly) {
    context.deskEarly = earlyRequests(context);
    quietConsole(Object.getPrototypeOf(page));
    context.on("page", watchTab);
  }
  await watchTab(page);
}
function watchTab(page) {
  if (page.deskLaunch) return page.deskWatched;
  var held = page.deskLaunch = holder();
  held.begun = Infinity;
  var opener = page.opener();
  function keep(scheme, site, address) {
    held.tried({ scheme: scheme, host: site ? site.hostname : "unknown", address: address });
    mark();
  }
  var on = {
    request: function (request) {
      if (isMainNavigation(page, request) && !externalScheme(addressOf(request.url()))) held.left();
    },
    requestfailed: function (request) {
      var scheme = externalScheme(addressOf(request.url()));
      if (!scheme) return;
      var site = siteUrl(page, request);
      // A blank tab that another page points at the link has no site of its own: the page that opened it asked.
      if (site) keep(scheme, site, request.url());
      else opener.then(function (from) { keep(scheme, from && siteUrl(from, request), request.url()); });
    }
  };
  page.context().deskEarly(page).forEach(function (entry) { on[entry.name](entry.request); });
  page.on("request", on.request);
  page.on("requestfailed", on.requestfailed);
  // A browser can close a tab that was opened only to launch an app. Its launch then waits in the tab that opened it.
  page.on("close", async function () {
    var from = await opener;
    if (!held.latest || !from || !from.deskLaunch) return;
    from.deskLaunch.tried(held.latest);
    mark();
  });
  // A tab opened on the link itself is never announced, so the browser is asked what this tab's page opens.
  page.deskWatched = page.context().newCDPSession(page).then(function (session) {
    session.on("Page.windowOpen", function (opened) {
      var scheme = externalScheme(addressOf(opened.url));
      if (scheme) keep(scheme, addressOf(page.url()), opened.url);
    });
    return session.send("Page.enable");
  }).catch(function () { /* the tab has closed */ });
  return page.deskWatched;
}
function mark() {
  try { fs.appendFileSync(path.join(process.env.PWTEST_DAEMON_SESSION_DIR, MARK), "."); } catch (error) { /* the launch is not reported, and nothing opens */ }
}
// Asked of the tab through the driver's run-code. Only the second brings the address back, and only to be opened. When the
// tab holds nothing new, the first says whether another tab does.
var TELL = "page => { const own = page.deskLaunch && page.deskLaunch.tell(); const other = own ? null : page.context().pages().find(tab => tab.deskLaunch && tab.deskLaunch.latest); " +
  "const held = own || (other && other.deskLaunch.latest); return held ? { scheme: held.scheme, host: held.host, elsewhere: !own } : null }";
var TOLD = "page => page.deskLaunch ? page.deskLaunch.told : null";

// ---- opening it, once the agent has decided to ----

var SYSTEMS = { darwin: "macOS", win32: "Windows", linux: "Linux" };

// Each system's own way to open an address, run directly with no shell: the program and what comes before the address.
function openerFor(platform, env) {
  if (platform === "darwin") return ["/usr/bin/open"];
  if (platform === "win32") return [path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler"];
  return platform === "linux" ? ["xdg-open"] : null;
}

function siteName(host) { return host && host !== "unknown" ? host : "a page with no site of its own"; }

// Hands a held launch to the system. `opener` is { platform, env, spawn, waitMs }. The reply names the scheme and the site, never the address.
async function openHeld(opener, held) {
  var link = "the " + held.scheme + ": link from " + siteName(held.host);
  var system = SYSTEMS[opener.platform] || opener.platform;
  var out = { scheme: held.scheme, by: held.host };
  var command = openerFor(opener.platform, opener.env);
  if (!command) return Object.assign(out, { handedOver: false, note: "Nothing was opened: desk-web knows no safe way to open " + link + " on " + system + ". " + STAY });
  // The browser already escapes most of these; the rest would split the one argument on Windows.
  var address = held.address.replace(/["\s]/gu, encodeURIComponent);
  var failed = await new Promise(function (resolve, reject) {
    var child = opener.spawn(command[0], command.slice(1).concat(address), { env: opener.env, stdio: "ignore", detached: true, windowsHide: true, shell: false });
    // On Linux the opener can stay for as long as the app runs, so it is left to it.
    var timer = setTimeout(resolve, opener.waitMs);
    child.once("error", function (error) { clearTimeout(timer); reject(error); });
    child.once("exit", function (code) { clearTimeout(timer); resolve(code === 0 ? undefined : "exit code " + code); });
    child.unref();
  }).catch(function (error) { return String(error.code); });
  if (failed) return Object.assign(out, { handedOver: false, note: "The app did not open: " + system + " reported a failure (" + failed + ") for " + link + ". Most often no app on this computer opens " + held.scheme + ": links. " + STAY });
  return Object.assign(out, { handedOver: true, note: "desk-web handed " + link + " to " + system + " to open. It cannot see whether the app opened; if it did, it is on the person's screen, in their account. The page in this browser has not changed." });
}

var STAY = "To stay in the browser, run [\"snapshot\",\"--interactive\"] and use the page's own web option.";
var NOTHING_HELD = "Nothing was opened: no app link that a reply has told you about is waiting in this tab. If this reply reports one, run [\"open-app\"] again to open it. " +
  "Otherwise carry on with the page shown here, or go back to the page that offers the app and use its button for it; a link waits only until its tab loads another page.";

function schemeList(schemes) {
  return schemes.map(function (scheme) { return scheme + ":"; }).join(", ");
}

// The same for a launch that waits in a tab other than the one in front.
function reportElsewhere(held) {
  return "desk-web held back an attempt by " + siteName(held.host) + " to open an app (" + held.scheme + ":) in another tab. Run [\"tab-list\"], then [\"tab-select\",\"<its number>\"]: " +
    "the reply names that tab's web option, and [\"open-app\"] there opens the app instead, on the person's screen, in their account.";
}

// What a reply says about an app launch the page tried: which app, what desk-web did, and what the agent can do next.
// `how` is "followed" (desk-web clicked the page's web option), "page" (the page took its own web path) or "none".
// `opens` is the launch ["open-app"] would open, or null once its page has gone.
function report(input) {
  var schemes = input.schemes;
  var refused = "desk-web held back an attempt by " + siteName(input.host) + " to open an app (" + schemeList(schemes) + ").";
  var option = input.option;
  var look = option ? option.role + " " + JSON.stringify(option.name) : "";
  var app = input.opens ? " To open the app instead, run [\"open-app\"]: the " + input.opens.scheme + ": link from " + siteName(input.opens.host) + " then opens on the person's screen, in their account." : "";
  var out = { refused: schemes, by: input.host, how: input.how };
  if (input.how === "followed") {
    out.followed = { role: option.role, name: option.name };
    out.note = refused + " It then followed the page's own web option, the " + look + ", and the page is now " + input.url + "." + app;
  } else if (input.how === "page") {
    out.note = refused + " The page then took its own web path, and it is now " + input.url + "." + app;
  } else if (option) {
    out.webOption = { ref: option.ref, role: option.role, name: option.name };
    out.next = [["click", option.ref]];
    out.note = refused + " The page offers a web option, the " + look + (input.problem ? ", but following it did not work: " + input.problem : "") +
      ". To stay in the browser, click it with [\"click\",\"" + option.ref + "\"]." + app;
  } else {
    out.next = [["wait", "<text you expect>"], ["snapshot", "--interactive"]];
    out.note = refused + " The page has not moved on and shows no web option desk-web can find. To stay in the browser, run [\"wait\",\"<text you expect>\"] to let the page's own fallback run, or [\"snapshot\",\"--interactive\"] to look for the option by hand." + app;
  }
  if (input.opens) out.next = (out.next || []).concat([["open-app"]]);
  return out;
}

module.exports = {
  default: watchPage, webOptionIn: webOptionIn, webOptionInText: webOptionInText, report: report, reportElsewhere: reportElsewhere, earlyRequests: earlyRequests, addressOf: addressOf, externalScheme: externalScheme,
  isMainNavigation: isMainNavigation, siteUrl: siteUrl, withoutLink: withoutLink, holder: holder, openHeld: openHeld, NOTHING_HELD: NOTHING_HELD, MARK: MARK, TELL: TELL, TOLD: TOLD
};
