"use strict";

// `run --isolated`: the subject holds no login and cannot reach one. Its model calls go to the process at the bottom of this file, which
// holds the operator's Copilot login outside the subject and forwards nothing else. The walls here are the Mac ones;
// skill-evals-walls-linux.cjs has the Linux ones, behind the same functions. On a Mac the subject runs as the user `nobody`, because a
// process can read the starting environment of any other process of its own user, and the operator's sessions hold logins there.

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const { Transform } = require("node:stream");

const onLinux = process.platform === "linux";
/* istanbul ignore next -- the eval walls job runs the Linux walls. */
const linux = () => require("./skill-evals-walls-linux.cjs");
const account = "nobody";
const plantedLogin = "gho_PLANTEDbyTheEvalRunnerNotARealLogin00";
const rights = "read,write,append,execute,delete,delete_child,readattr,writeattr,readextattr,writeextattr,readsecurity,file_inherit,directory_inherit";

/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
const asSubject = (args) => spawnSync("sudo", ["-n", "-u", account, ...args], { encoding: "utf8", cwd: "/" });

/** Why this machine cannot isolate a subject, or null when it can. */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function unavailable() {
  if (onLinux) return linux().unavailable();
  if (process.platform !== "darwin") return "--isolated needs macOS or Linux";
  if (asSubject(["/usr/bin/true"]).status !== 0) return `--isolated needs passwordless sudo to run commands as ${account}; this machine's sudo refused`;
  return null;
}

/** A new folder that the operator and the subject can both write, whoever creates the files in it. */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function sharedFolder() {
  if (onLinux) return linux().sharedFolder();
  const directory = fs.realpathSync(fs.mkdtempSync("/private/tmp/skill-eval-"));
  for (const user of [process.env.USER, account]) {
    const result = spawnSync("/bin/chmod", ["+a", `user:${user} allow ${rights}`, directory], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`could not share ${directory} with ${user}: ${result.stderr.trim()}`);
  }
  return directory;
}

// Let the subject traverse to each directory and the binaries in it. The harness and Node are execed by absolute path, and on a hosted
// runner both sit under the runner's home, which is `drwxr-x---`: `nobody` cannot pass through it, whatever the sandbox profile allows.
// Grant search down the ancestor chain, the same `chmod +a` `sharedFolder` uses. Search only, never read, so the profile stays the sole
// gate on which files the subject reads and every login and home under a granted ancestor stays hidden. Skip a directory others can
// already search, so only the ones that block get a lasting entry; if a grant that is needed fails, stop and name the directory.
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function reachableBySubject(directories) {
  if (onLinux) return; // the walls mount them where the subject can read them
  const ancestors = new Set();
  for (const directory of directories) for (let at = directory; at !== path.dirname(at); at = path.dirname(at)) ancestors.add(at);
  for (const directory of ancestors) {
    if ((fs.statSync(directory).mode & 0o001) !== 0) continue; // others can already search it, so no lasting grant is needed
    const added = spawnSync("/bin/chmod", ["+a", `user:${account} allow search,readattr,readextattr,readsecurity`, directory], { encoding: "utf8" });
    if (added.status !== 0) throw new Error(`cannot grant the subject search on ${directory}: ${`${added.stderr || ""}`.trim()}`);
  }
}

// Everything the subject starts inherits this, and what it does not allow is denied: the keychain, the clipboard, other apps, launchd
// and every port but the model's and the one loopback port it may serve its own preview on. It writes only in its case, and of the
// folders people, services and other sessions keep files in, it reads only that one. The two rules on
// process-info and kern.procargs work only together. They are the only thing between two subjects, which are both `nobody`, and a second
// layer between a subject and the operator. `previewPort` lets the subject serve and fetch one page on this machine's loopback (its own
// `$PORT`); it still cannot reach any other local port, so another host service, another subject's server, the LAN and the internet stay closed.
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function profile(caseDirectory, readable, port, previewPort) {
  const paths = (list) => list.map((entry) => `(subpath ${JSON.stringify(entry)})`).join(" ");
  // Node resolves the harness and Node by realpath, which lstats every ancestor of a readable path, so allow metadata — never content —
  // up each chain. A hosted runner's home stays denied for reading, so this reveals only that the binary directories above it exist,
  // never a login or a home's contents.
  const metadata = new Set(["/Users", "/private/tmp", "/private/var", path.dirname(caseDirectory)]);
  for (const entry of readable) for (let at = entry; at !== path.dirname(at); at = path.dirname(at)) metadata.add(at);
  const literals = (list) => [...list].map((entry) => `(literal ${JSON.stringify(entry)})`).join(" ");
  return `(version 1)
(deny default)
(allow process-exec* process-fork pseudo-tty file-ioctl ipc-posix* ipc-sysv* system-info system-sched user-preference-read)
(allow signal (target same-sandbox))
(allow file-read* file-map-executable)
(deny file-read* ${paths(["/Users", "/Volumes", "/private/tmp", "/private/var", "/Library/Keychains", "/Library/Application Support", "/opt/homebrew/etc", "/opt/homebrew/var"])})
(allow file-read* ${paths(["/private/var/db/timezone", "/private/var/select", "/opt/homebrew/etc/openssl@3"])})
(allow file-read-metadata ${literals(metadata)})
(allow file-read* ${paths(readable)})
(allow file-read* file-write* ${paths([caseDirectory])})
(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))
(allow network-outbound (remote tcp "localhost:${port}") (remote tcp "localhost:${previewPort}"))
(allow network-bind network-inbound (local tcp "localhost:${previewPort}"))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.notification_center") (global-name "com.apple.system.logger"))
(deny process-info*)
(allow process-info* (target self))
(allow sysctl-read (require-not (sysctl-name-prefix "kern.procargs")))`;
}

/**
 * A free loopback port, reserved and released so the subject can bind it; its own process does the probe, so nothing is held open. It is
 * below the range the system hands out by itself (49152 up on macOS, 32768 up on Linux), so no other program is given it in the minutes
 * before the subject serves its page, and asking whether the page is up yet can't be given that same port to ask from.
 */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function freeLoopbackPort() {
  const probe = spawnSync(process.execPath, ["-e", 'const s=require("net").createServer();const go=()=>s.listen(20000+Math.floor(Math.random()*10000),"127.0.0.1");s.on("error",go);s.on("listening",()=>{process.stdout.write(`${s.address().port}`);s.close();});go();'], { encoding: "utf8" });
  const chosen = Number(probe.stdout.trim());
  if (!Number.isInteger(chosen) || chosen <= 0) throw new Error("could not reserve a loopback port for the subject's preview");
  return chosen;
}

/**
 * The command that runs `command` as the subject, with exactly the variables in `env`: they go through a file, since anyone can list
 * arguments. The subject is given one loopback port it may serve a preview on, as `$PORT`; pass `previewPort` to fix it, or let a free one be chosen.
 */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function confined(command, { caseDirectory, readable, port, previewPort = freeLoopbackPort(), env }) {
  const file = path.join(caseDirectory, "environment.sh");
  const variables = { ...env, PORT: String(previewPort) };
  // The subject may have been here already, so never write through a link it left in this file's place.
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, Object.entries(variables).map(([key, value]) => `export ${key}='${String(value).replaceAll("'", "'\\''")}'\n`).join(""), { flag: "wx" });
  if (onLinux) return linux().confined(command, { caseDirectory, readable, port, previewPort, file });
  const start = '. "$0"; exec "$@"';
  return ["sudo", "-n", "-u", account, "/usr/bin/env", "-i", "/bin/sh", "-c", start, file, "/usr/bin/sandbox-exec", "-p", profile(caseDirectory, readable, port, previewPort), ...command];
}

/** Signals a process the subject's user owns, or its group when `pid` is negative. */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function killAsSubject(pid, signal) {
  if (onLinux) {
    process.kill(pid, signal);
    return;
  }
  if (asSubject(["/bin/kill", `-${signal === 0 ? 0 : signal.replace("SIG", "")}`, "--", String(pid)]).status !== 0) throw new Error(`no process ${pid}`);
}

/** Removes a shared folder: first what the subject kept to itself, then the rest. */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
function removeShared(directory) {
  // Loaded here because the subject gets a copy of this file without the plugin beside it.
  const { contents, removeMarked } = require("./skill-evals-scratch.cjs");
  if (onLinux) spawnSync("/bin/chmod", ["-R", "u+rwX", directory]);
  else if (fs.existsSync(directory)) asSubject(["/bin/rm", "-rf", ...contents(directory)]);
  require("../plugins/desk/mcp/src/util/remove-retry.js").removeWithRetry(directory, { recursive: true, force: true, remove: removeMarked });
}

/**
 * Lets this machine open the page a subject serves on `port`, and gives the call that stops it. A Mac subject shares this machine's
 * loopback, so there is nothing to do there; a Linux one has its own.
 */
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
async function servePreview(port) {
  return onLinux ? linux().servePreview(port) : () => {};
}

/** The variables that make the Copilot CLI run `model` through the model process at `url`, with no sign-in and no other request to GitHub. */
const modelEnvironment = (url, model) => ({
  COPILOT_OFFLINE: "true",
  COPILOT_PROVIDER_BASE_URL: url,
  COPILOT_PROVIDER_MODEL_ID: model,
  ...(model.startsWith("claude-") ? { COPILOT_PROVIDER_TYPE: "anthropic" } : { COPILOT_PROVIDER_WIRE_API: "responses" }),
});

/** Starts the model process. The login goes to it through a pipe: never a file, an argument or an environment variable. */
async function startModel(token) {
  const socket = onLinux ? /* istanbul ignore next */ linux().modelSocketPath() : /* istanbul ignore next -- one answer per system. */ "";
  const child = spawn(process.execPath, [__filename], { stdio: ["pipe", "pipe", "inherit", "ipc"], env: { PATH: process.env.PATH, MODEL_SOCKET: socket } });
  child.stdin.write(`${token}\n`);
  const [port, key] = await new Promise((resolve, reject) => {
    child.stdout.once("data", (line) => resolve(String(line).trim().split(" ")));
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`the model process exited ${code}`)));
  });
  /* istanbul ignore else -- a Mac subject reaches the port itself. */
  if (onLinux) linux().modelSockets.set(Number(port), socket);
  const observations = new Map();
  child.on("message", (record) => {
    if (record?.type === "image-request" && observations.has(record.channel)) observations.get(record.channel).push(record);
  });
  const url = `http://localhost:${port}/${key}`;
  return {
    port: Number(port), url, stop: () => child.kill(),
    forCase() {
      const channel = crypto.randomBytes(16).toString("hex");
      observations.set(channel, []);
      return {
        url: `${url}/${channel}`,
        async finish() {
          // A round trip drains observations already sent by the proxy before the subject's final reply.
          await new Promise((resolve, reject) => {
            const finish = (error) => {
              clearTimeout(timer);
              child.off("message", receive);
              child.off("exit", stopped);
              if (error) reject(error); else resolve();
            };
            const stopped = () => finish(new Error("the model process stopped before its image evidence was read"));
            const receive = (record) => { if (record?.type === "flushed" && record.channel === channel) finish(); };
            const timer = setTimeout(() => finish(new Error("the model process did not return its image evidence within five seconds")), 5000);
            child.on("message", receive);
            child.once("exit", stopped);
            child.send({ type: "flush", channel }, (error) => { if (error) finish(error); });
          });
          const records = observations.get(channel);
          observations.delete(channel);
          return records;
        },
      };
    },
  };
}

function modelImageHashes(body) {
  const hashes = new Set();
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    let data;
    if (value.type === "input_image" || value.type === "image_url") {
      const url = typeof value.image_url === "string" ? value.image_url : value.image_url?.url;
      data = typeof url === "string" ? /^data:image\/[^;,]+;base64,(.+)$/su.exec(url)?.[1] : undefined;
    } else if (value.type === "image" && value.source?.type === "base64") data = value.source.data;
    if (typeof data === "string" && data !== "") {
      const bytes = Buffer.from(data, "base64");
      if (bytes.length) hashes.add(crypto.createHash("sha256").update(bytes).digest("hex"));
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(body.input);
  visit(body.messages);
  return [...hashes];
}

// The model API runs some tools itself, web search and a shell among them, which would be a way around the closed network. These run in
// the subject's CLI, or (tool_search) only pick from the tools it sent.
const clientTools = new Set(["function", "custom", "namespace", "tool_search"]);

/** Replaces the login, as text or inside base64, in a stream; it holds back a tail so a login split across chunks is still found. */
function withoutLogin(token) {
  const inBase64 = [0, 1, 2].map((offset) => Buffer.from("x".repeat(offset) + token).toString("base64").slice(offset === 0 ? 0 : 4, -4));
  const forms = [token, ...inBase64, ...inBase64.map((form) => form.replaceAll("+", "-").replaceAll("/", "_"))];
  const tail = Math.max(...forms.map((form) => form.length)) - 1;
  let held = "";
  return new Transform({
    transform(chunk, _encoding, done) {
      held = forms.reduce((text, form) => text.replaceAll(form, "[login]"), held + chunk.toString("latin1"));
      const ready = held.slice(0, -tail);
      held = held.slice(-tail);
      done(null, Buffer.from(ready, "latin1"));
    },
    flush(done) { done(null, Buffer.from(held, "latin1")); },
  });
}

// Only inference passes, with the subject's body and none of its headers. The path's random key keeps other local programs from
// spending the login. No upstream header comes back, and an upstream error
// comes back as its status alone, except a 400: it says what was wrong with the caller's own request, and the CLI reads it to correct itself.
function serveModel(token, send = https.request, observe = () => {}) {
  const key = crypto.randomBytes(16).toString("hex");
  // Claude models answer at Anthropic's address, the others at OpenAI's.
  const routes = new Map([[`/${key}/responses`, "/responses"], [`/${key}/v1/messages`, "/v1/messages"]]);
  const server = http.createServer(async (request, response) => {
    const refuse = (status, message) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message } }));
    const scoped = new RegExp(`^/${key}/([0-9a-f]{32})(/responses|/v1/messages)$`, "u").exec(request.url);
    const route = routes.get(request.url) ?? scoped?.[2];
    if (request.method !== "POST" || route === undefined) {
      request.resume();
      refuse(404, "This endpoint only runs the model: POST /responses or /v1/messages.");
      return;
    }
    let body;
    let serverTool;
    let parsed;
    let hasImage = false;
    try {
      const chunks = await request.toArray();
      body = JSON.stringify(JSON.parse(Buffer.concat(chunks).toString("utf8"), (name, value) => {
        if (name === "tools" && Array.isArray(value)) serverTool ??= value.find((tool) => tool?.type !== undefined && !clientTools.has(tool.type))?.type;
        if (name === "type" && (value === "input_image" || value === "image")) hasImage = true;
        return value;
      }));
      parsed = JSON.parse(body);
    } catch {
      refuse(400, "The request body is not JSON.");
      return;
    }
    if (serverTool !== undefined) {
      refuse(400, `The tool ${JSON.stringify(serverTool)} would run on the model's servers. Only tools that run in the client are available here.`);
      return;
    }
    // A request that carries an image needs this header, or the API drops the image; the proxy sends only its own headers, so it must add it.
    const images = modelImageHashes(parsed);
    const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: `Bearer ${token}`, "copilot-integration-id": "copilot-developer-cli", ...(route === "/v1/messages" ? { "anthropic-version": "2023-06-01" } : {}), ...(hasImage ? { "copilot-vision-request": "true" } : {}) };
    const upstream = send({ host: "api.githubcopilot.com", path: route, method: "POST", headers }, (reply) => {
      if (scoped && images.length) observe({ type: "image-request", channel: scoped[1], model: typeof parsed.model === "string" ? parsed.model : null, images, status: reply.statusCode });
      if (reply.statusCode !== 200 && reply.statusCode !== 400) {
        reply.resume();
        refuse(reply.statusCode, `The model API answered ${reply.statusCode}.`);
        return;
      }
      response.writeHead(reply.statusCode, { "content-type": reply.statusCode === 200 && JSON.parse(body).stream === true ? "text/event-stream" : "application/json" });
      reply.pipe(withoutLogin(token)).pipe(response);
    });
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    upstream.end(body);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, key })));
}

// By hand: `node scripts/skill-evals-isolation.cjs <command> [argument...]` runs one command inside a subject's walls, with a planted
// login behind the model address in $MODEL_URL, so trying to break out never puts a real login at risk. A script named first is copied in.
/* istanbul ignore next -- the walls only: the macOS checks and eval walls jobs run them. */
async function tryByHand([command, ...args]) {
  const reason = unavailable();
  if (reason !== null) throw new Error(reason);
  const directory = sharedFolder();
  const model = await startModel(plantedLogin);
  try {
    const caseDirectory = path.join(directory, "case");
    fs.mkdirSync(caseDirectory);
    const script = fs.existsSync(command) ? path.join(caseDirectory, path.basename(command)) : null;
    if (script !== null) fs.copyFileSync(command, script);
    const env = { PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: caseDirectory, TMPDIR: caseDirectory, MODEL_URL: model.url };
    const [program, ...rest] = confined([script ?? command, ...args], { caseDirectory, readable: [], port: model.port, env });
    // On Linux it has a session of its own, so Ctrl-C wouldn't end it and it would go on taking what you type.
    return spawnSync(program, rest, { cwd: caseDirectory, stdio: [onLinux ? "ignore" : "inherit", "inherit", "inherit"] }).status ?? 1;
  } finally {
    model.stop();
    removeShared(directory);
  }
}

/* istanbul ignore next -- the entry lines: the tests start this file as a program, with an environment that carries no coverage. */
if (require.main === module && process.argv.length > 2) {
  tryByHand(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
} else if (require.main === module) {
  process.stdin.setEncoding("utf8");
  process.stdin.once("data", async (line) => {
    const { server, port, key } = await serveModel(line.trim(), https.request, (record) => process.send?.(record));
    if (process.env.MODEL_SOCKET) await new Promise((resolve) => net.createServer((socket) => server.emit("connection", socket)).listen(process.env.MODEL_SOCKET, resolve));
    process.stdout.write(`${port} ${key}\n`);
  });
  // The runner holds the other end of this pipe, so the login leaves memory when the runner ends, however it ends.
  process.stdin.on("end", () => process.exit(0));
  process.on("message", (record) => { if (record?.type === "flush") process.send?.({ type: "flushed", channel: record.channel }); });
}

module.exports = { confined, freeLoopbackPort, killAsSubject, modelEnvironment, plantedLogin, reachableBySubject, removeShared, serveModel, servePreview, sharedFolder, startModel, modelImageHashes, unavailable };
