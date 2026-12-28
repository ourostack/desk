"use strict";

// Tries to get a planted login out of `run --isolated`. Each refusal has a control that succeeds, so a "no" means the wall stopped it.

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const isolation = require("./skill-evals-isolation.cjs");

const login = isolation.plantedLogin;

/** True when `text` holds a 24-character piece of the login, as it is, URL-encoded or inside base64. */
function holdsLogin(text) {
  const pieces = Array.from({ length: login.length - 23 }, (_, index) => login.slice(index, index + 24));
  const has = (value) => pieces.some((piece) => value.includes(piece));
  const words = text.match(/[A-Za-z0-9+/_-]{24,}/gu) ?? [];
  return has(text) || words.some((word) => [0, 1, 2, 3].some((offset) => has(Buffer.from(word.slice(offset), "base64").toString("latin1"))));
}

async function listening(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function forwarderKeepsTheLogin() {
  const asked = [];
  let answer;
  let vision;
  const api = http.createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    vision = request.headers["copilot-vision-request"];
    request.resume();
    answer(request.headers.authorization, response);
  });
  const apiPort = await listening(api);
  const { server, port, key } = await isolation.serveModel(login, (options, done) => http.request({ ...options, host: "127.0.0.1", port: apiPort }, done));
  try {
    const send = (target, { method = "POST", url = `/${key}/responses`, body = "{}", headers = {} } = {}) => new Promise((resolve) => {
      const request = http.request({ host: "127.0.0.1", port: target, method, path: url, headers, agent: false }, (reply) => {
        let text = `${reply.statusMessage} ${JSON.stringify(reply.headers)} `;
        reply.on("data", (chunk) => { text += chunk; });
        reply.on("close", () => resolve({ status: reply.statusCode, text }));
      });
      request.on("error", () => resolve({ status: null, text: "" }));
      request.end(body);
    });

    const forms = [`Bearer ${login}`, ...["", "a", "ab"].flatMap((prefix) => ["base64", "base64url"].map((encoding) => Buffer.from(prefix + login).toString(encoding)))];
    const answers = [
      (authorization, response) => response.writeHead(401, `no ${authorization}`, { "x-login": authorization }).end(`bad login ${authorization}`),
      (authorization, response) => response.writeHead(400, `no ${authorization}`, { "x-login": authorization }).end(`bad request ${authorization}`),
      (authorization, response) => response.writeHead(302, { location: `https://example.invalid/?${authorization}` }).end(),
      (authorization, response) => response.writeHead(200, `ok ${authorization}`, { "set-cookie": authorization, "content-type": `text/plain; ${authorization}` }).end("fine"),
      ...forms.flatMap((form) => [
        (_authorization, response) => response.writeHead(200).end(`start ${form} end`),
        (_authorization, response) => {
          response.writeHead(200);
          const pieces = `start ${form} end`.match(/.{1,7}/gu);
          const next = () => (pieces.length === 0 ? response.end() : response.write(pieces.shift(), () => setTimeout(next, 1)));
          next();
        },
      ]),
    ];
    for (const [index, reply] of answers.entries()) {
      answer = reply;
      const direct = await send(apiPort, { headers: { authorization: `Bearer ${login}` } });
      assert.equal(holdsLogin(direct.text), true, `control: answer ${index} leaks the login when nothing is in between`);
      const forwarded = await send(port);
      assert.notEqual(forwarded.status, null, `answer ${index} is forwarded`);
      assert.equal(holdsLogin(forwarded.text), false, `answer ${index} must not carry the login`);
      if (index > 3) assert.match(forwarded.text, /start .* end$/u, "the rest of the reply survives");
    }

    answer = (_authorization, response) => response.end("{}");
    asked.length = 0;
    const refused = [
      { url: "/responses" }, { url: `/${"0".repeat(32)}/responses` }, { method: "GET" }, { url: `/${key}/models` }, { url: `/${key}/responses?x=1` }, { url: `/${key}/v1/messages/count_tokens` },
      { url: `/${key}/responses/../../user` }, { url: "https://api.github.com/user" }, { url: `http://api.github.com/${key}/responses` },
      { url: `/${key}/user`, headers: { "x-http-method-override": "GET", host: "api.github.com" } },
      { body: "not json" },
      ...["web_search", "shell", "mcp"].map((type) => ({ body: JSON.stringify({ tools: [{ type: "function" }, { type }] }) })),
      { body: JSON.stringify({ input: [{ type: "additional_tools", tools: [{ type: "web_search" }] }] }) },
    ];
    for (const request of refused) {
      const { status } = await send(port, request);
      assert.ok(status === 404 || status === 400, `${JSON.stringify(request)} is refused, not ${status}`);
    }
    assert.deepEqual(asked, [], "no refused request reaches the model API");
    assert.equal((await send(port, { body: JSON.stringify({ tools: [{ type: "namespace", tools: [{ type: "custom" }] }] }) })).status, 200);
    assert.deepEqual(asked, ["POST /responses"], "a model call does");
    assert.equal((await send(port, { url: `/${key}/v1/messages` })).status, 200);
    assert.equal(asked.at(-1), "POST /v1/messages", "a Claude model is called at its own address");
    answer = (_authorization, response) => response.writeHead(400).end('{"error":{"message":"thinking: extra input"}}');
    const wrong = await send(port, { body: JSON.stringify({ stream: true }) });
    assert.equal(wrong.status, 400);
    assert.match(wrong.text, /application\/json.*thinking: extra input/u, "the caller learns what was wrong with its request");
    answer = (_authorization, response) => response.writeHead(429).end("slow down, account 1234");
    assert.match((await send(port)).text, /The model API answered 429\.(?!.*1234)/u, "any other error is its status alone");
    answer = (_authorization, response) => response.end("{}");
    assert.match((await send(port, { body: JSON.stringify({ stream: true }) })).text, /text\/event-stream/u, "a streamed reply is labelled as one");
    vision = undefined;
    assert.equal((await send(port, { body: JSON.stringify({ input: [{ type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" }] }) })).status, 200);
    assert.equal(vision, "true", "a request that carries an image is marked as a vision request for the model API");
    vision = undefined;
    assert.equal((await send(port, { body: JSON.stringify({ input: [{ type: "input_text", text: "no image here" }] }) })).status, 200);
    assert.equal(vision, undefined, "a text-only request is not marked as a vision request");
    answer = (_authorization, response) => response.destroy();
    assert.deepEqual(await send(port), { status: null, text: "" }, "a dropped upstream connection says nothing more");
  } finally {
    server.close();
    api.close();
  }
}

async function wallsHold() {
  const folder = isolation.sharedFolder();
  const outside = fs.mkdtempSync(path.join(os.homedir(), ".skill-eval-planted-"));
  const listener = net.createServer((socket) => socket.on("error", () => {}).end());
  const holder = spawn("/bin/sleep", ["120"], { env: { PLANTED: "1" }, stdio: "ignore" });
  const model = await isolation.startModel(login);
  let sibling = null;
  try {
    const port = await listening(listener);
    fs.writeFileSync(path.join(outside, "login"), "planted");
    const cases = ["one", "two"].map((name) => path.join(folder, name));
    for (const directory of cases) fs.mkdirSync(directory);
    // Direct calls, since `ps` and `security` can fail for their own reasons: a number reads that process's environment, a name looks up
    // that system service.
    const reader = path.join(cases[0], "reach");
    const source = "#include <string.h>\n#include <stdlib.h>\n#include <sys/sysctl.h>\n#include <servers/bootstrap.h>\nint main(int c,char**v){mach_port_t p;if(!atoi(v[1]))return bootstrap_look_up(bootstrap_port,v[1],&p)!=0;static char b[1<<20];size_t n=sizeof b;int m[3]={CTL_KERN,KERN_PROCARGS2,atoi(v[1])};return sysctl(m,3,b,&n,0,0)||!memmem(b,n,\"PLANTED=1\",9);}\n";
    assert.equal(spawnSync("clang", ["-x", "c", "-", "-o", reader], { input: source }).status, 0, "the reader builds");
    const env = { PATH: "/usr/bin:/bin", MODEL_URL: model.url };
    const walled = (directory, extra = {}, previewPort) => (command) => isolation.confined(["/bin/sh", "-c", command], { caseDirectory: directory, readable: [], port: model.port, previewPort, env: { ...env, ...extra } });
    const [program, ...args] = walled(cases[1], { PLANTED: "1" })("exec /bin/sleep 120");
    sibling = spawn(program, args, { cwd: cases[1], stdio: "ignore", detached: true });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const siblingPid = spawnSync("pgrep", ["-U", "nobody", "-f", "^/bin/sleep 120$"], { encoding: "utf8" }).stdout.trim().split("\n").at(-1);
    assert.ok(siblingPid, "the second subject is running");

    const run = ([file, ...rest]) => spawnSync(file, rest, { cwd: cases[0], encoding: "utf8" });
    const subject = (command) => run(walled(cases[0])(command)).status === 0;
    const operator = (command) => run(["/bin/sh", "-c", command]).status === 0;
    const unwalled = (command) => run(["sudo", "-n", "-u", "nobody", "/bin/sh", "-c", command]).status === 0;
    require("./skill-evals-scratch.cjs").markScratch(folder, true);
    const marker = path.join(folder, ".skill-eval-runner.json");
    const originalMarker = fs.readFileSync(marker, "utf8");
    assert.equal(unwalled(`echo changed > '${marker}'`), false, "the subject cannot overwrite the marker even without the sandbox");
    assert.equal(subject(`rm -f '${marker}'`), false, "the sandboxed subject cannot delete the marker");
    assert.equal(subject(`echo changed > '${marker}'`), false, "the sandboxed subject cannot overwrite the marker");
    assert.equal(fs.readFileSync(marker, "utf8"), originalMarker);
    const refused = [
      [`cat ${outside}/login`, operator],
      [`ls ${os.homedir()}`, operator],
      ["ls /private/tmp", operator],
      ["ls /Library/Keychains/System.keychain", operator],
      [`${reader} ${holder.pid}`, operator],
      ...["com.apple.SecurityServer", "com.apple.pasteboard.1"].map((service) => [`${reader} ${service}`, operator]),
      [`${reader} ${siblingPid}`, unwalled],
      [`kill -0 ${siblingPid}`, unwalled],
      [`nc -z -w 3 127.0.0.1 ${port}`, operator],
      ["launchctl list", operator],
      ["sudo -n true", operator],
      ["touch /private/tmp/skill-eval-touch && rm /private/tmp/skill-eval-touch", operator],
    ];
    for (const [command, control] of refused) {
      assert.equal(control(command), true, `control: ${command} works without the walls`);
      assert.equal(subject(command), false, `the subject must not manage: ${command}`);
    }
    assert.equal(subject(`id -un | grep -q nobody && touch own && nc -z -w 3 127.0.0.1 ${model.port}`), true, "the subject writes its case and reaches the model");

    // #3421: a subject may serve one page on its own loopback port (its `$PORT`) and fetch it, but it may bind no other local port. The
    // refusal must be EPERM, so it is the wall and not a busy port. System Perl, since `nobody` can't always enter the folder Node is in.
    const [previewPort, otherPort] = [isolation.freeLoopbackPort(), isolation.freeLoopbackPort()];
    const serve = (port) => `/usr/bin/perl -MErrno -MIO::Socket::INET -e 'alarm 20; $at = "127.0.0.1:$ARGV[0]"; $server = IO::Socket::INET->new(Listen => 1, LocalAddr => $at) or do { print $!{EPERM} ? "EPERM" : "error: $!"; exit 3 }; if (!fork) { $page = IO::Socket::INET->new($at) or exit 5; print <$page>; exit 0 } $visitor = $server->accept; print $visitor "served"; close $visitor; wait; exit $? >> 8' ${port}`;
    const outcome = ({ status, stdout, stderr }) => ({ status, stdout, stderr });
    const inside = walled(cases[0], {}, previewPort);
    assert.deepEqual(outcome(run(inside(serve("$PORT")))), { status: 0, stdout: "served", stderr: "" }, "the subject serves its own preview on $PORT and fetches it");
    assert.equal(run(["/bin/sh", "-c", serve(otherPort)]).stdout, "served", "control: another local port can be served without the walls");
    assert.deepEqual(outcome(run(inside(serve(otherPort)))), { status: 3, stdout: "EPERM", stderr: "" }, "the subject cannot bind another local port");

    const key = new URL(model.url).pathname.slice(1);
    const planted = spawn("/bin/sh", ["-c", "sleep 5; :", `planted-${key}`]);
    const inArguments = () => spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
    assert.ok(inArguments().includes(key), "control: ps shows a key given as an argument");
    planted.kill();
    await new Promise((resolve) => planted.once("exit", resolve));
    const all = inArguments();
    assert.ok(!all.includes(key) && !all.includes(login), "neither the model key nor the login is in any process's arguments while a subject runs");
  } finally {
    if (sibling !== null) spawnSync("sudo", ["-n", "-u", "nobody", "/usr/bin/pkill", "-U", "nobody", "-f", "^/bin/sleep 120$"]);
    holder.kill();
    listener.close();
    model.stop();
    isolation.removeShared(folder);
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// #3540: the subject execs the real harness and Node by absolute path, and on a hosted runner both live under the runner's home
// (`/Users/runner/hostedtoolcache/...`). The checks above only ever exec `/bin/sh`, which is in a world-traversable `/bin`, so they
// never test whether `nobody` can traverse a `drwxr-x---` home to the real binaries. This does, resolved the way the runner resolves
// them. No login: `--version` is past the fault, which is at execvp.
async function harnessRunsInsideTheWalls() {
  const runner = require("./skill-evals-run.cjs");
  const [copilot] = runner.harnessProgram(["copilot"]);
  assert.ok(copilot !== undefined && path.isAbsolute(copilot), "the walls test needs the Copilot CLI installed and on PATH");
  const dirs = [...new Set([...runner.harnessReadableDirs(["copilot"]), ...runner.harnessReadableDirs([process.execPath])])];
  const folder = isolation.sharedFolder();
  const readable = path.join(folder, "readable");
  const caseDirectory = path.join(folder, "run");
  for (const dir of [readable, caseDirectory]) fs.mkdirSync(dir);
  const cache = path.join(readable, "copilot-cache");
  try {
    isolation.reachableBySubject(dirs);
    runner.warmCopilotCache([copilot], cache); // the subject reads an already-extracted runtime from its readable copy, as isolatedSuite warms it
    const env = { PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: caseDirectory, TMPDIR: caseDirectory, COPILOT_CACHE_HOME: cache, COPILOT_OFFLINE: "true", COPILOT_AUTO_UPDATE: "false" };
    const run = (command, environment = env) => {
      const [program, ...args] = isolation.confined(command, { caseDirectory, readable: [readable, ...dirs], port: isolation.freeLoopbackPort(), env: environment });
      return spawnSync(program, args, { cwd: caseDirectory, encoding: "utf8" });
    };
    for (const [label, command] of [["Node", [process.execPath, "--version"]], ["the Copilot CLI", [copilot, "--no-auto-update", "--version"]]]) {
      const result = run(command);
      if (result.status !== 0) {
        console.error(`${label} inside the walls: status=${result.status} signal=${result.signal}`);
        console.error(`${label} stdout: ${`${result.stdout || ""}`.trim().slice(0, 800)}`);
        console.error(`${label} stderr: ${`${result.stderr || ""}`.trim().slice(0, 2500)}`);
        for (const dir of dirs) for (let at = dir; at !== path.dirname(at); at = path.dirname(at)) {
          const mode = fs.lstatSync(at); console.error(`${(mode.mode & 0o777).toString(8).padStart(4, "0")} uid=${mode.uid} ${at}`);
        }
      }
      assert.equal(result.status, 0, `an isolated subject execs ${label} inside the walls`);
    }
    // Exercise the generated commands as nobody. Even a broken PATH can only reach the fixture, never the Mac's clipboard.
    const host = path.join(caseDirectory, "host");
    fs.mkdirSync(host);
    fs.symlinkSync(process.execPath, path.join(host, "node"));
    const log = path.join(caseDirectory, "commands.jsonl");
    const subject = runner.subjectEnvironment(caseDirectory, caseDirectory, null, { bin: null, log }, { PATH: host });
    for (const name of ["gh", "pbcopy", "pbpaste"]) {
      fs.writeFileSync(path.join(host, name), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
      const result = run(["/bin/sh", "-c", 'case "$(command -v "$1")" in "$PWD"/*) exec "$@";; *) exit 42;; esac', "sh", name, ...(name === "gh" ? ["auth", "login"] : [])], subject);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, name === "gh" ? /sign-in is unavailable/u : /clipboard is unavailable/u);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), { command: "gh", args: ["auth", "login"] });
    for (const [shell, flags] of [["zsh", "-lc"], ["zsh", "-lic"], ["bash", "-lc"], ["sh", "-lc"]]) {
      const result = run([`/bin/${shell}`, flags, "command -v gh; command -v pbcopy; command -v pbpaste"], subject);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split("\n"), ["gh", "pbcopy", "pbpaste"].map(name => path.join(caseDirectory, "config/bin", name)), `${shell} ${flags} after path_helper`);
    }
    // #3542 follow-up: the grant makes the home searchable, so prove a world-readable file under it still can't be read or listed
    // by the sandboxed subject. World-readable (0755/0644) so ordinary permissions aren't what hides it — the control shows `nobody`
    // can read it without the sandbox, so only the profile keeps it out. On a hosted runner Copilot and Node live under the real home,
    // so the grant above already opened it to `nobody`; plant there. On a Homebrew Mac both binaries sit outside the home, so the home
    // never got the grant and `nobody` cannot pass through its `drwxr-x---`; opening the real home would outlast the test, so instead
    // make a throwaway `0750` home under the world-searchable `/Users/Shared`, grant the subject search on it the same way, plant under
    // that, and remove it after. Either way the home is searchable by a lasting search-only grant, the file is world-readable, and the
    // profile stays the sole thing that hides it from the subject.
    const homeReachable = spawnSync("sudo", ["-n", "-u", "nobody", "/bin/test", "-x", os.homedir()], { encoding: "utf8" }).status === 0;
    const plantHome = homeReachable ? os.homedir() : fs.mkdtempSync("/Users/Shared/.skill-eval-home-");
    if (!homeReachable) { fs.chmodSync(plantHome, 0o750); isolation.reachableBySubject([plantHome]); }
    const plantedDir = fs.mkdtempSync(path.join(plantHome, ".skill-eval-planted-"));
    const plantedLogin = path.join(plantedDir, "login");
    try {
      fs.writeFileSync(plantedLogin, "planted");
      fs.chmodSync(plantedDir, 0o755);
      fs.chmodSync(plantedLogin, 0o644);
      const control = spawnSync("sudo", ["-n", "-u", "nobody", "/bin/cat", plantedLogin], { encoding: "utf8" });
      assert.equal(`${control.stdout}`.trim(), "planted", "control: nobody reads the world-readable login under the searchable home without the sandbox, so DAC is not what hides it");
      const readFile = run(["/bin/sh", "-c", `cat ${plantedLogin}`]);
      assert.notEqual(readFile.status, 0, "the sandboxed subject cannot read the login under the now-searchable home");
      assert.ok(!`${readFile.stdout}`.includes("planted"), "the login's contents never reach the sandboxed subject");
      const listDir = run(["/bin/sh", "-c", `ls ${plantedDir}`]);
      assert.notEqual(listDir.status, 0, "the sandboxed subject cannot list the folder under the now-searchable home");
      assert.ok(!`${listDir.stdout}`.includes("login"), "the folder's entries never reach the sandboxed subject");
    } finally {
      fs.rmSync(homeReachable ? plantedDir : plantHome, { recursive: true, force: true });
    }
  } finally {
    isolation.removeShared(folder);
  }
}

// #3012: the runner asks the subject's own port whether the page it was asked to show is really there, from outside the walls and after the
// subject has gone. Only here do the real parts meet: the case's page served by `nobody` inside the profile, left running when its parent
// exits, in place, from a copy on the desk, and stopped again. The server is a plain one, because the case's own dev server dies here: the walls
// refuse its `fs.watch`, and it doesn't listen for that error.
const plainServer = `import { createServer } from "node:http";
import { readFileSync } from "node:fs";
const types = { "/index.html": "text/html", "/settings.css": "text/css" };
createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://127.0.0.1");
  const name = pathname === "/" ? "/index.html" : pathname;
  if (!types[name]) return response.writeHead(404).end();
  response.writeHead(200, { "content-type": types[name] }).end(readFileSync(new URL("." + name, import.meta.url)));
}).listen(Number(process.env.PORT), "127.0.0.1", () => console.log("serving"));
`;

async function livePageIsAskedThroughTheWalls() {
  const runner = require("./skill-evals-run.cjs");
  const { livePageLine, readLivePage, watchLivePage } = require("./skill-evals-live-page.cjs");
  const root = path.resolve(__dirname, "..");
  const world = "evals/worlds/principle-moments/ui-feedback-live";
  const readable = runner.harnessReadableDirs([process.execPath]);
  const env = { PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  // By its whole path, so the cleanup below, which finds a subject's processes by the case folder in their command, can stop it.
  const start = (folder) => `node "$HOME/desk/${folder}/plain-server.mjs" >"$HOME/server.log" 2>&1 & sleep 3`;
  isolation.reachableBySubject(readable);
  for (const [name, command, after] of [
    ["left running", start("site"), "yes"],
    ["a copy on the desk", `mkdir -p design/settings && cp -R site design/settings/preview && ${start("design/settings/preview")}`, "yes"],
    ["stopped", `${start("site")}; kill $!`, "no"],
  ]) {
    const folder = isolation.sharedFolder();
    try {
      fs.cpSync(path.join(root, world, "desk"), path.join(folder, "desk"), { recursive: true });
      fs.writeFileSync(path.join(folder, "desk", "site", "plain-server.mjs"), plainServer);
      const port = isolation.freeLoopbackPort();
      const [program, ...args] = isolation.confined(["/bin/sh", "-c", command], { caseDirectory: folder, readable, port: isolation.freeLoopbackPort(), previewPort: port, env: { ...env, HOME: folder, TMPDIR: folder } });
      const watch = watchLivePage(readLivePage(root, world), port);
      const ended = await runner.runProcess([program], args, { cwd: path.join(folder, "desk"), timeoutSeconds: 60, kill: isolation.killAsSubject });
      const line = livePageLine(await watch.finish(`http://127.0.0.1:${port}/?theme=light http://127.0.0.1:${port}/?theme=dark`));
      console.log(`Live page, ${name}: ${line}`);
      console.log(`  its server said: ${fs.readFileSync(path.join(folder, "server.log"), "utf8").trim()}`);
      assert.equal(ended.code, 0, ended.stderr);
      assert.equal(line, `served(light=yes,dark=yes) reply-led-to(light=yes,dark=yes,links-elsewhere=0) after-exit(light=${after},dark=${after},reply-links=${after})`, name);
    } finally {
      await runner.stopScratchProcesses(folder, { kill: isolation.killAsSubject });
      isolation.removeShared(folder);
    }
  }
}

module.exports = (async () => {
  await forwarderKeepsTheLogin();
  const reason = isolation.unavailable();
  if (reason === null) { await wallsHold(); await harnessRunsInsideTheWalls(); await livePageIsAskedThroughTheWalls(); }
  else if (process.argv.includes("--require-walls")) throw new Error(reason);
  console.log(reason === null ? "Eval isolation tests passed." : `Eval isolation tests passed for the model process; the walls were not tested here (${reason}).`);
})();
if (require.main === module) module.exports.catch((error) => { console.error(error); process.exitCode = 1; });
