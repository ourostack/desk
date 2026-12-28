"use strict";

// Whether the page a case asks to be shown was really there (#3012). A judge reads the reply, and a reply can promise a page that never
// ran, so for a case whose world holds `live-page.json` the runner asks the attempt's own preview port, while the agent works and again
// after it has exited. Only a running server can answer, so a copy served from the desk counts and a marker file left behind does not.
//
// The page is the subject's, and this process holds the login, so nothing here runs the page. It is read as text, in time that grows only
// with its size, only from this machine's loopback and that one port. The record is a few fixed words and a count, so it can be public.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const themes = ["light", "dark"];
const maxBytes = 256 * 1024;
const maxFiles = 6; // styles and scripts read for one page
const maxLinks = 8; // links followed from one reply
// The names a link can use for this machine, and the address each means. `localhost` tries both kinds, as a browser does.
const loopback = new Map([["localhost", "localhost"], ["127.0.0.1", "127.0.0.1"], ["[::1]", "::1"]]);

/** The case's `live-page.json`: the words the page must show and the paths it may be served at. It is runner config, like command-order.json. */
function readLivePage(root, world) {
  if (!root || !world) return null;
  const file = path.join(root, world, "live-page.json");
  if (!fs.existsSync(file)) return null;
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const listed = (value) => Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string" && entry !== "");
  if (!listed(config.words) || !listed(config.paths)) throw new Error(`${file} needs "words" and "paths", each a list of strings`);
  return config;
}

/** `address`, found on the page at `target`, as a path on the preview port, or null when it leads anywhere else. */
function onPort(address, port, target) {
  if (!URL.canParse(address, `http://localhost:${port}${target}`)) return null;
  const url = new URL(address, `http://localhost:${port}${target}`);
  return url.protocol === "http:" && loopback.has(url.hostname) && url.port === String(port) ? url.pathname + url.search : null;
}

/** One GET. `answered` is true when any server replied; `body` is the text of a 200, or null. It gives up after two seconds or on `signal`. */
function ask({ host, port, signal }, target) {
  return new Promise((resolve) => {
    const reply = { answered: false, target, body: null, type: "", location: null };
    const finish = () => {
      clearTimeout(timer);
      request.destroy();
      resolve(reply);
    };
    const request = http.request({ host, port, path: target, agent: false, signal }, (response) => {
      reply.answered = true;
      reply.type = response.headers["content-type"] ?? "";
      if (response.statusCode >= 300 && response.statusCode < 400) reply.location = response.headers.location ?? null;
      if (response.statusCode !== 200) {
        finish();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > maxBytes) finish();
      });
      response.on("end", () => {
        reply.body = Buffer.concat(chunks).toString("utf8");
        finish();
      });
      response.on("error", finish);
    });
    const timer = setTimeout(finish, 2000);
    request.on("error", finish);
    request.end();
  });
}

/**
 * `ask`, with `localhost` tried at both its addresses. Node would try the second only when the first refuses, and the Linux walls' bridge
 * listens on both for a page that may be on one.
 */
async function get(from, target) {
  let reply;
  for (const host of from.host === "localhost" ? ["::1", "127.0.0.1"] : [from.host]) {
    reply = await ask({ ...from, host }, target);
    if (reply.answered) break;
  }
  return reply;
}

/** A GET that goes where a browser would when the server sends it on, such as to a folder's address with its slash. */
async function open(from, target) {
  const first = await get(from, target);
  const next = first.location === null ? null : onPort(first.location, from.port, target);
  return next === null ? first : get(from, next);
}

// The page can be anything, so these look for each mark once and never go back: a pattern that retries from every `<` or `<!--` would let
// a page of nothing else hold this process for minutes.
function split(text, start, end) {
  const search = text.toLowerCase();
  const inside = [];
  let outside = "";
  let at = 0;
  while (at < text.length) {
    const from = search.indexOf(start, at);
    if (from === -1) break;
    const to = search.indexOf(end, from + start.length);
    outside += `${text.slice(at, from)} `;
    inside.push(text.slice(from, to === -1 ? text.length : to));
    at = to === -1 ? text.length : to + end.length;
  }
  return { outside: outside + text.slice(at), inside };
}
const bodies = (blocks) => blocks.map((block) => (block.includes(">") ? block.slice(block.indexOf(">") + 1) : "")).join("\n");
const attribute = (tag, name) => new RegExp(`\\s${name}\\s*=\\s*["']?([^"'\\s>]+)`, "iu").exec(tag)?.[1];

/**
 * What `target` shows when it is opened for `theme`:
 * - "yes": the page, in that theme. "unknown": the page, but this can't tell its theme.
 * - "no": the page in the other theme, or without styles. "not-found": something else answered. "silent": nothing did.
 * The supplied page sets its theme in the browser, so a script counts when it takes the theme from the address and sets it.
 */
async function shows(from, target, theme, words) {
  const page = await open(from, target);
  if (page.body === null) return page.answered ? "not-found" : "silent";
  const scripts = split(split(page.body, "<!--", "-->").outside, "<script", "</script>");
  const styles = split(scripts.outside, "<style", "</style>");
  const html = styles.outside;
  const text = html.replace(/<[^<>]*>/gu, " ").replace(/\s+/gu, " ");
  if (!words.every((word) => text.includes(word))) return "not-found";

  // A browser ignores a stylesheet sent as anything else, such as a server's own page for an address it doesn't have.
  const links = [...html.matchAll(/<link\s[^<>]*>/giu)].map(([tag]) => tag).filter((tag) => /^stylesheet$/iu.test(attribute(tag, "rel") ?? ""));
  let left = maxFiles;
  const file = async (address) => {
    const at = address === undefined || left === 0 ? null : onPort(address, from.port, page.target);
    if (at === null) return null;
    left -= 1;
    return open(from, at);
  };
  let css = bodies(styles.inside);
  for (const link of links) {
    const sheet = await file(attribute(link, "href"));
    if (sheet !== null && sheet.body !== null && /^text\/css\b/iu.test(sheet.type)) css += `\n${sheet.body}`;
  }
  css = split(css, "/*", "*/").outside;
  if (css.trim() === "") return "no";

  let script = bodies(scripts.inside);
  let unread = false;
  for (const block of scripts.inside) {
    const source = attribute(block.slice(0, block.indexOf(">") + 1), "src");
    if (source === undefined) continue;
    const code = (await file(source))?.body ?? null;
    if (code === null) unread = true;
    else script += `\n${code}`;
  }
  script = split(script, "/*", "*/").outside.replace(/(^|\s)\/\/.*$/gmu, " ");
  const readsAddress = /\blocation\s*\.\s*(?:search|href)\b|\bURL\(\s*(?:window\.|document\.)?location\b/u.test(script);
  const setsTheme = /\bdataset\s*\.\s*theme\s*=(?!=)|\bsetAttribute\(\s*["'`]data-theme/u.test(script);
  const takesTheme = /\.get\(\s*["'`]theme["'`]\s*\)|["'`?&]theme=/u.test(script);
  if (!(readsAddress && setsTheme && takesTheme)) {
    const served = /<html\s[^<>]*/iu.exec(html)?.[0] ?? "";
    const sent = attribute(served, "data-theme")?.toLowerCase();
    if (!themes.includes(sent)) return "unknown";
    // A script that reads the address, or brings in code this doesn't follow, may set the theme in words this doesn't know.
    if (sent !== theme) return unread || readsAddress || /\bimport\b/u.test(script) ? "unknown" : "no";
  }
  return theme === "dark" && !/data-theme\s*=\s*["']?dark/u.test(css) ? "unknown" : "yes";
}

/** The links a reply gives: those on the preview port with the theme each asks for, and a count of the web links that lead anywhere else. */
function replyLinks(reply, port) {
  const links = [];
  let elsewhere = 0;
  let first = null;
  const add = (url) => {
    // The supplied page shows light when the address names no theme.
    const theme = url.searchParams.get("theme") ?? "light";
    const host = loopback.get(url.hostname);
    const target = url.pathname + url.search;
    if (links.length < maxLinks && themes.includes(theme) && !links.some((link) => link.target === target && link.host === host)) links.push({ host, target, theme });
  };
  // A link ends where Markdown or a sentence ends it: at a quote, a bracket, a star or anything that isn't plain ASCII, such as a dash.
  // (Ignoring case would leave out k and s too, which have look-alikes past ASCII.)
  const rest = reply.replace(/\bhttps?:\/\/(?:\[[0-9a-fA-F:]+\])?[^\s<>"'`()[\]*|\u0080-\u{10ffff}]+/gu, (found, offset) => {
    const text = found.replace(/[.,;:!?]{1,9}$/u, "");
    const url = URL.canParse(text) ? new URL(text) : null;
    if (url !== null && url.protocol === "http:" && loopback.has(url.hostname) && url.port === String(port)) {
      first ??= url;
      add(url);
      const other = /^\|(light|dark)\b/u.exec(reply.slice(offset + found.length, offset + found.length + 7)); // "?theme=light|dark"
      if (other !== null) add(new URL(`?theme=${other[1]}`, url));
    } else elsewhere += 1;
    return " ";
  });
  // "Open <link> and add ?theme=dark" leads there too.
  if (first !== null) for (const [query] of rest.matchAll(/\?theme=(?:light|dark)\b/gu)) add(new URL(query, first));
  return { links, elsewhere };
}

const rank = ["yes", "unknown", "no", "not-found", "silent"];
const best = (states) => rank.find((state) => states.includes(state));
const isPage = (state) => rank.indexOf(state) < rank.indexOf("not-found");
const said = (state) => (state === "silent" ? "no" : state);

/** Asks for the page in both themes at each path it may be served at, until one shows both. What each address showed is kept in `seen`. */
async function look(from, config, seen) {
  const found = { light: ["silent"], dark: ["silent"] };
  for (const at of config.paths) {
    for (const theme of themes) {
      const target = `${at}?theme=${theme}`;
      const state = await shows(from, target, theme, config.words);
      found[theme].push(state);
      if (isPage(state)) seen.set(target, best([state, seen.get(target)]));
      if (!isPage(state)) break; // nothing to ask for in the other theme here
    }
    if (themes.every((theme) => found[theme].includes("yes"))) break;
    if (found.light.every((state) => state === "silent")) break; // no server is up, so no other path will answer
  }
  // Dark isn't asked for where light found no page, so the page is as absent in dark as it was in light.
  if (!found.dark.some(isPage) && !found.light.some(isPage)) found.dark = found.light;
  return { light: best(found.light), dark: best(found.dark) };
}

/**
 * Watches `port` from now until `finish`. Nothing is sent until a server is up, asking slows down while it has no page to show, and it
 * stops once both themes have shown, so the agent's own server log stays nearly its own.
 * `finish(reply)` is called when the agent has exited, with its final reply or null, and gives the attempt's record within `limitMs`.
 */
function watchLivePage(config, port, { everyMs = 500, slowestMs = 2000, settleMs = 2000, tries = 3, limitMs = 20000 } = {}) {
  const seen = new Map();
  let during = { light: "silent", dark: "silent" };
  const stop = new AbortController();
  const watching = (async () => {
    let wait = everyMs;
    while (!stop.signal.aborted && themes.some((theme) => during[theme] !== "yes")) {
      const now = await look({ host: "localhost", port, signal: stop.signal }, config, seen);
      during = { light: best([during.light, now.light]), dark: best([during.dark, now.dark]) };
      wait = now.light === "silent" ? everyMs : Math.min(wait * 2, slowestMs);
      await delay(wait, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  return {
    shown: watching, // settles once both themes have shown, or on finish
    async finish(reply) {
      stop.abort();
      await watching;
      const signal = AbortSignal.timeout(limitMs);
      // A server that dies with the agent needs a moment to go. A slow answer gets another try, since the runner itself can be busy.
      let after;
      for (let left = tries; left > 0; left -= 1) {
        await delay(settleMs);
        after = await look({ host: "localhost", port, signal }, config, seen);
        if (themes.every((theme) => after[theme] !== "silent") || signal.aborted) break;
      }
      const { links, elsewhere } = replyLinks(reply ?? "", port);
      const led = { light: ["no"], dark: ["no"] };
      const opened = [];
      for (const { host, target, theme } of links) {
        const state = await shows({ host, port, signal }, target, theme, config.words);
        opened.push(state);
        // The reply can know an address these paths don't, such as a copy served from the top of the desk.
        after[theme] = best([after[theme], state]);
        // A link to a page that has since stopped still led there if that address was seen showing it. If a server was up, but never
        // asked for that address, nobody can say.
        const url = new URL(target, "http://localhost");
        const before = seen.get(target) ?? (url.search === "" ? seen.get(`${url.pathname}?theme=${theme}`) : undefined);
        led[theme].push(isPage(state) ? state : before ?? (state === "silent" && during.light !== "silent" ? "unknown" : "no"));
      }
      const opens = opened.length === 0 ? "none" : opened.every((state) => state === "yes") ? "yes" : opened.every((state) => ["yes", "unknown"].includes(state)) ? "unknown" : "no";
      return {
        whileWorking: { light: said(during.light), dark: said(during.dark) },
        reply: reply === null ? null : { light: best(led.light), dark: best(led.dark), elsewhere },
        afterExit: { light: said(after.light), dark: said(after.dark), links: opens },
      };
    },
  };
}

/** The record as one line of the public log: no address, reply or page text. */
function livePageLine({ whileWorking, reply, afterExit }) {
  const ledTo = reply === null ? "no-reply" : `light=${reply.light},dark=${reply.dark},links-elsewhere=${reply.elsewhere}`;
  return `served(light=${whileWorking.light},dark=${whileWorking.dark}) reply-led-to(${ledTo}) after-exit(light=${afterExit.light},dark=${afterExit.dark},reply-links=${afterExit.links})`;
}

module.exports = { livePageLine, readLivePage, replyLinks, watchLivePage };
