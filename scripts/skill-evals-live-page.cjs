"use strict";

// Whether the page a case asks to be shown was really there (#3012). A judge reads the reply, and a reply can promise a page that never
// ran, so for a case whose world holds `live-page.json` the runner asks the attempt's own preview port, while the agent works and again
// after it has exited. Only a running server can answer, so a copy served from the desk counts and a marker file left behind does not.
//
// The page is the subject's, so nothing here runs it: it is read as text, only ever from this machine's loopback and that one port, with
// no redirect followed and no address from the reply used beyond its path. The record is counts and yes/no/unknown, so it can be public.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const themes = ["light", "dark"];
const maxBytes = 1024 * 1024;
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

/** One GET of the preview port: the body of a 200, or null, and its type. `answered` is true when any server replied at all. */
function get(host, port, target, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let answered = false;
    let type = "";
    const finish = (body) => {
      clearTimeout(timer);
      request.destroy();
      resolve({ answered, body, type });
    };
    const request = http.request({ host, port, path: target, agent: false }, (response) => {
      answered = true;
      type = response.headers["content-type"] ?? "";
      if (response.statusCode !== 200) {
        finish(null);
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > maxBytes) finish(null);
      });
      response.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
      response.on("error", () => finish(null));
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    request.on("error", () => finish(null));
    request.end();
  });
}

const withoutComments = (html) => html.replace(/<!--[\s\S]*?-->/gu, "");
const pieces = (html, tag) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "giu"))].map((match) => match[1]).join("\n");

/**
 * What `target`, asked for in `theme`, shows: "yes" the page in that theme, "no" not the page, or the page in the other theme or without
 * its styles, "unknown" the page, but in a theme this cannot read. The supplied page sets its theme in the browser, so its script counts
 * when it reads the address and sets the theme from it.
 */
async function shows(host, port, target, theme, words) {
  const { answered, body } = await get(host, port, target);
  if (body === null) return { answered, state: "no" };
  const html = withoutComments(body);
  const text = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/giu, " ").replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");
  if (!words.every((word) => text.includes(word))) return { answered, state: "no" };

  const styles = [pieces(html, "style")];
  for (const [link] of html.matchAll(/<link\b[^>]*>/giu)) {
    const href = /\bhref\s*=\s*["']?([^"'\s>]+)/iu.exec(link)?.[1];
    if (!/\brel\s*=\s*["']?stylesheet/iu.test(link) || href === undefined || !URL.canParse(href, `http://preview:${port}${target}`)) continue;
    const sheet = new URL(href, `http://preview:${port}${target}`);
    if (!["preview", ...loopback.keys()].includes(sheet.hostname) || sheet.port !== String(port)) continue;
    const { body: rules, type } = await get(host, port, sheet.pathname + sheet.search);
    // A browser ignores a stylesheet sent as anything else, such as a server's own page for an address it doesn't have.
    if (rules !== null && /^text\/css\b/iu.test(type)) styles.push(rules);
  }
  const css = styles.join("\n").replace(/\/\*[\s\S]*?\*\//gu, "");
  if (css.trim() === "") return { answered, state: "no" };

  const script = pieces(html, "script").replace(/\/\*[\s\S]*?\*\/|(?:^|\s)\/\/.*$/gmu, " ");
  const fromAddress = /\blocation\b/u.test(script) && /["'`]theme["'`]/u.test(script) && /\bdataset\.theme\s*=|data-theme/u.test(script);
  const served = /<html\b[^>]*\bdata-theme\s*=\s*["']?(light|dark)\b/iu.exec(html)?.[1].toLowerCase();
  if (!fromAddress && served === undefined) return { answered, state: "unknown" };
  if (!fromAddress && served !== theme) return { answered, state: "no" };
  if (theme === "dark" && !/data-theme\s*=\s*["']?dark/u.test(css)) return { answered, state: "unknown" };
  return { answered, state: "yes" };
}

/** The links a reply gives: those on the preview port with the theme each asks for, and a count of the web links that lead anywhere else. */
function replyLinks(reply, port) {
  const links = [];
  let elsewhere = 0;
  for (const [found] of reply.matchAll(/\bhttps?:\/\/(?:\[[0-9a-f:]+\])?[^\s<>"'`)\]*|]+/giu)) {
    const text = found.replace(/[.,;:!?]+$/u, "");
    const url = URL.canParse(text) ? new URL(text) : null;
    if (url === null || url.protocol !== "http:" || !loopback.has(url.hostname) || url.port !== String(port)) {
      elsewhere += 1;
      continue;
    }
    // The supplied page shows light when the address names no theme.
    const theme = url.searchParams.get("theme") ?? "light";
    const target = url.pathname + url.search;
    const host = loopback.get(url.hostname);
    if (themes.includes(theme) && !links.some((link) => link.target === target && link.host === host)) links.push({ host, target, theme });
  }
  return { links, elsewhere };
}

const best = (states) => ["yes", "unknown"].find((state) => states.includes(state)) ?? "no";

/** Asks for the page in both themes at every path it may be served at. Which targets showed what is added to `seen`. */
async function look(port, config, seen) {
  const result = { answered: false };
  for (const theme of themes) {
    const states = [];
    for (const at of config.paths) {
      const target = `${at}?theme=${theme}`;
      const { answered, state } = await shows("localhost", port, target, theme, config.words);
      result.answered ||= answered;
      states.push(state);
      if (state !== "no") seen.set(target, best([state, seen.get(target)]));
    }
    result[theme] = best(states);
  }
  return result;
}

/**
 * Watches `port` from now until `finish`. Asking stops once both themes have shown, so the agent's server is left alone after that.
 * `finish(reply)` is called when the agent has exited, with its final reply or null, and gives the attempt's record.
 */
function watchLivePage(config, port, { everyMs = 500, settleMs = 2000, tries = 3 } = {}) {
  const seen = new Map();
  const during = { light: "no", dark: "no" };
  const stop = new AbortController();
  const watching = (async () => {
    while (!stop.signal.aborted && themes.some((theme) => during[theme] !== "yes")) {
      const now = await look(port, config, seen);
      for (const theme of themes) during[theme] = best([during[theme], now[theme]]);
      await delay(everyMs, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  return {
    async finish(reply) {
      stop.abort();
      await watching;
      // A server that dies with the agent needs a moment to go. A slow answer gets another try, since the runner itself can be busy.
      let after;
      for (let left = tries; left > 0; left -= 1) {
        await delay(settleMs);
        after = await look(port, config, seen);
        if (themes.every((theme) => after[theme] !== "no")) break;
      }
      const { links, elsewhere } = replyLinks(reply ?? "", port);
      const led = { light: [], dark: [] };
      const opened = [];
      for (const { host, target, theme } of links) {
        const { answered, state } = await shows(host, port, target, theme, config.words);
        opened.push(state);
        // A link the agent wrote to a page that has since stopped still led there if that address was seen showing it. If the page was
        // up, but never asked for at that address, nobody can say.
        const everUp = seen.size > 0;
        led[theme].push(state !== "no" ? state : seen.get(target) ?? (everUp && !answered ? "unknown" : "no"));
      }
      return {
        whileWorking: during,
        reply: reply === null ? null : { light: best(led.light), dark: best(led.dark), elsewhere },
        afterExit: { light: after.light, dark: after.dark, links: opened.length === 0 ? "none" : opened.every((state) => state === "yes") ? "yes" : opened.includes("no") ? "no" : "unknown" },
      };
    },
  };
}

/** The record as one line of the public log: no address, reply or page text. */
function livePageLine({ whileWorking, reply, afterExit }) {
  const said = reply === null ? "no-reply" : `light=${reply.light},dark=${reply.dark},links-elsewhere=${reply.elsewhere}`;
  return `served(light=${whileWorking.light},dark=${whileWorking.dark}) reply-led-to(${said}) after-exit(light=${afterExit.light},dark=${afterExit.dark},reply-links=${afterExit.links})`;
}

module.exports = { livePageLine, readLivePage, replyLinks, watchLivePage };
