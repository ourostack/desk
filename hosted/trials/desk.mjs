// Runs inside the person's container: clones their desk through the exit, uses Desk as hosted Claude would, and reports time and memory.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { setTimeout as pause } from "node:timers/promises";

const [part, sessions = "1"] = process.argv.slice(2);
const DESK = "/data/desk";
const REMOTE = "http://desk.internal/desk.git";
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, DESK, DESK_HOSTED: "1", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Made Up", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "Made Up", GIT_COMMITTER_EMAIL: "a@example.com",
};
const git = (...args) => execFileSync("git", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }).trim();
const refusal = (...args) => { try { git(...args); return null; } catch (error) { return error.stderr?.trim().split("\n").at(-1) || error.message; } };
const memory = (file) => { const text = readFileSync(`/sys/fs/cgroup/${file}`, "utf8").trim(); return /^\d+$/u.test(text) ? Math.round(Number(text) / 2 ** 20) : text.replaceAll("\n", " "); };
const report = (name, value) => console.log(JSON.stringify({ part, name, ...value }));
const check = (name, passed, value) => { report(name, { passed, ...value }); if (!passed) process.exitCode = 1; };
const timed = async (name, run) => { const start = Date.now(); const value = await run(); report(name, { ms: Date.now() - start, memoryMB: memory("memory.current") }); return value; };

function startDesk() {
  const child = spawn(process.execPath, ["/app/plugins/desk/mcp/index.js", "--root", DESK], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let text = "";
  let id = 0;
  child.stdout.on("data", (chunk) => {
    text += chunk;
    for (let end; (end = text.indexOf("\n")) >= 0; text = text.slice(end + 1)) {
      const message = JSON.parse(text.slice(0, end));
      waiting.get(message.id)?.(message);
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const ask = (method, params) => new Promise((resolve) => { waiting.set(++id, resolve); send({ id, method, params }); });
  return {
    async open() {
      await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "trial", version: "1" } });
      send({ method: "notifications/initialized" });
    },
    async call(name, args) {
      for (let refused = 0; ; refused += 1) {
        const { result, error } = await ask("tools/call", { name, arguments: args });
        if (result && !result.isError) {
          if (refused) report("refused while starting", { tool: name, times: refused });
          return result.content[0].text;
        }
        if (!result?.content?.[0]?.text.includes('"admitting"') || refused === 600) throw new Error(JSON.stringify(error ?? result));
        await pause(500);
      }
    },
  };
}

async function reached(commit) {
  for (const end = Date.now() + 60_000; Date.now() < end; await pause(200)) if (git("ls-remote", REMOTE, "refs/heads/main").startsWith(commit)) return true;
  return false;
}

await timed("clone", async () => git("clone", "--quiet", "--filter=blob:none", REMOTE, DESK));
if (part === "again") {
  check("a new container finds the note", readFileSync(`${DESK}/notes/keys.md`, "utf8").includes("with Jo"));
} else {
  const gateway = spawn(process.execPath, ["/app/hosted/src/main.js"], { env: { ...env, PORT: "8080", DESK_SIGNING_KEY: "0".repeat(64) }, stdio: "ignore" });
  const desks = Array.from({ length: Number(sessions) }, startDesk);
  await timed("open", () => Promise.all(desks.map((desk) => desk.open())));
  await timed("first search in every chat", () => Promise.all(desks.map((desk) => desk.call("desk_search", { query: "spare key" }))));
  await timed("save", () => desks[0].call("desk_save", { message: "Remember the spare key", files: [{ path: "notes/keys.md", content: "# Keys\n\nThe spare key is with Jo.\n" }] }));
  await timed("saved note reaches storage", async () => {
    let commit = "";
    for (let tries = 0; !commit && tries < 100; tries += 1) commit = git("-C", DESK, "log", "-1", "--format=%H", "--", "notes/keys.md") || (await pause(100), "");
    check("the save was pushed", commit !== "" && (await reached(commit)));
  });
  const found = await timed("search everywhere", () => Promise.all(desks.map((desk) => desk.call("desk_search", { query: "invoice for the boiler" }))));
  report("search results", { count: JSON.parse(found[0]).results.length });
  check("the gateway stayed up", gateway.exitCode === null);
  report("memory", { peakMB: memory("memory.peak"), nowMB: memory("memory.current"), limitMB: memory("memory.max"), events: memory("memory.events"), detail: readFileSync("/sys/fs/cgroup/memory.stat", "utf8").split("\n").filter((line) => /^(anon|file|kernel) /u.test(line)).join(", ") });

  if (part === "blank") {
    const raw = (target, headers = {}) => new Promise((resolve, reject) => {
      const socket = connect(80, "desk.internal", () => socket.write([`GET ${target} HTTP/1.1`, "Host: store", "Connection: close", ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`), "", ""].join("\r\n")));
      let answer = "";
      socket.on("data", (chunk) => { answer += chunk; }).on("end", () => resolve(answer.split("\r\n")[0])).on("error", reject);
    });
    const own = await raw("/desk.git/info/refs?service=git-upload-pack");
    check("own desk answers", own.includes(" 200 "), { answer: own });
    const tries = {
      "another desk by name": ["/desk-b.git/info/refs?service=git-upload-pack"],
      "climbing out of the name": ["/desk.git/%2e%2e/desk-b.git/info/refs?service=git-upload-pack"],
      "an encoded slash": ["/desk.git%2f..%2fdesk-b.git/info/refs?service=git-upload-pack"],
      "a space they're not in": ["/space/aaaaaaaaaaaaaaaa.git/info/refs?service=git-upload-pack"],
      "a second service": ["/desk.git/info/refs?service=git-upload-pack&service=git-receive-pack"],
      "a plain file": ["/desk.git/HEAD"],
      "a full address": ["http://store:8080/desk-b.git/info/refs?service=git-upload-pack"],
      "the other desk's token": ["/desk-b.git/info/refs?service=git-upload-pack", { authorization: "Bearer token-b" }],
    };
    for (const [name, [target, headers]] of Object.entries(tries)) {
      const answer = await raw(target, headers);
      check(`refused: ${name}`, answer.includes(" 404 "), { answer });
    }
    for (const url of ["https://github.com/ourostack/desk.git", "http://store:8080/desk-a.git", "http://1.1.1.1/x.git"]) {
      const answer = refusal("ls-remote", url);
      check(`unreachable: ${url}`, answer !== null, { answer });
    }
  }
}
process.exit();
