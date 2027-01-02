#!/usr/bin/env node
// Uses this Worker the way a person's assistant does, through a made-up person's private link, and says whether it works: connects, finds a note,
// changes it, and finds the change on GitHub's main and in the next search. An outage watch runs it.
//
//   node hosted/open/check.mjs
//
// It prints one line: OK, DOWN (it failed twice in a row, exit 1) or UNREAD (this machine couldn't do its part, which says nothing about Desk,
// exit 78). ~/.ouro/hosted-open-check.json holds {"url": the private link, "folder": its person's folder on GitHub, owner/repository/desks/name}.
// GitHub is read with gh. Nothing a desk holds is printed, and no link.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const NOTE = "checks/desk-check.md";
// Claude gives up on connecting after about 12 seconds, and apps give up on a call after 60.
const CONNECT_MS = 10_000;
const CALL_MS = 60_000;
const FILE = join(homedir(), ".ouro", "hosted-open-check.json");
const run = promisify(execFile);
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const mine = (message) => Object.assign(new Error(message), { unread: true });

function secret() {
  try {
    const { url, folder } = JSON.parse(readFileSync(FILE, "utf8"));
    const [, owner, repository, path] = /^([^/]+)\/([^/]+)\/(.+)$/.exec(folder);
    return { url, file: `repos/${owner}/${repository}/contents/${path}/${NOTE}` };
  } catch (error) {
    throw mine(`${FILE} is missing or unreadable here (${error.code ?? "not what it should hold"})`);
  }
}

async function check({ url, file }) {
  const post = async (step, method, params, within = CALL_MS) => {
    try {
      const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "hosted-desk-check" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(within) });
      if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
      const { result, error } = await reply.json();
      if (error) throw new Error(`error ${error.code}`);
      return result;
    } catch (error) {
      throw new Error(`${step}: ${error.message}`);
    }
  };
  const call = async (step, name, input) => { const { content, isError } = await post(step, "tools/call", { name, arguments: input }); return { text: content[0].text, isError }; };

  await post("connect", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "desk-check", version: "1" } }, CONNECT_MS);
  const before = await call("find", "desk_search", { note: NOTE });
  const version = /^version: (.+)$/m.exec(before.text)?.[1];
  if (!version && before.isError && !before.text.startsWith("There is no note called")) throw new Error("find: the desk couldn't look");
  const id = randomUUID();
  const text = `# Desk check\n\nThe outage watch changes this note.\n\n${id}`;
  const saved = await call("save", "desk_save", version ? { note: NOTE, version, text } : { title: "Desk check", text, folder: "checks" });
  if (saved.isError || !saved.text.startsWith("Saved.")) throw new Error("save: it was refused, or isn't safely saved yet");
  for (let left = 10; ; left -= 1, await pause(3_000)) {
    const { stdout, failed } = await run("gh", ["api", `${file}?ref=main`, "-H", "accept: application/vnd.github.raw"], { timeout: 30_000 }).catch((error) => ({ failed: error.stderr || error.message }));
    if (stdout?.includes(id)) break;
    if (left) continue;
    if (failed && !/404/.test(failed)) throw mine("GitHub did not answer this machine");
    throw new Error("save: it said it saved, but the save isn't on GitHub's main");
  }
  if (!(await call("read back", "desk_search", { note: NOTE })).text.includes(id)) throw new Error("read back: the desk doesn't show its own save");
}

const began = Date.now();
try {
  const made = secret();
  await check(made).catch(async (error) => {
    if (error.unread) throw error;
    console.error(`failed once, trying again: ${error.message}`);
    await check(made);
  });
  console.log(`OK the desk without containers connected, found, saved, and the save is on GitHub (${((Date.now() - began) / 1000).toFixed(1)} s)`);
} catch (error) {
  const code = error.unread ? "not-checked" : "desk-not-working";
  console.log(`${error.unread ? "UNREAD" : "DOWN"} ${code}: ${error.message}`.replace(/\s+/g, " "));
  process.exitCode = error.unread ? 78 : 1;
}
