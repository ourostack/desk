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
const onLinux = process.platform === "linux";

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

/** While a subject runs, no process's arguments, which every user of this machine can list, hold the model key or the login. */
async function noKeyInArguments(model) {
  const key = new URL(model.url).pathname.slice(1);
  const planted = spawn("/bin/sh", ["-c", "sleep 5; :", `planted-${key}`]);
  const inArguments = () => spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
  assert.ok(inArguments().includes(key), "control: ps shows a key given as an argument");
  planted.kill();
  await new Promise((resolve) => planted.once("exit", resolve));
  const all = inArguments();
  assert.ok(!all.includes(key) && !all.includes(login), "neither the model key nor the login is in any process's arguments while a subject runs");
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

    await noKeyInArguments(model);
  } finally {
    if (sibling !== null) spawnSync("sudo", ["-n", "-u", "nobody", "/usr/bin/pkill", "-U", "nobody", "-f", "^/bin/sleep 120$"]);
    holder.kill();
    listener.close();
    model.stop();
    isolation.removeShared(folder);
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// The same escapes from the Linux walls. The subject is this machine's own user underneath, so every control is that user without them.
async function linuxWallsHold() {
  const folder = isolation.sharedFolder();
  const planted = [os.homedir(), "/tmp"].map((parent) => fs.mkdtempSync(path.join(parent, ".skill-eval-planted-")));
  const abstract = `skill-eval-planted-${process.pid}`;
  const listeners = [net.createServer((socket) => socket.on("error", () => {}).end()), net.createServer((socket) => socket.on("error", () => {}).end())];
  const holder = spawn("/usr/bin/sleep", ["120"], { env: { PLANTED: "1" }, stdio: "ignore" });
  const model = await isolation.startModel(login);
  let sibling = null;
  try {
    const port = await listening(listeners[0]);
    await new Promise((resolve) => listeners[1].listen(`\0${abstract}`, resolve));
    for (const directory of planted) {
      fs.writeFileSync(path.join(directory, "login"), "planted", { mode: 0o644 });
      fs.chmodSync(directory, 0o755);
    }
    const cases = ["one", "two"].map((name) => path.join(folder, name));
    for (const directory of cases) fs.mkdirSync(directory);
    const env = { PATH: "/usr/bin:/bin", HOME: cases[0], MODEL_URL: model.url };
    const walled = (directory, extra = {}) => (command) => isolation.confined(["/bin/sh", "-c", command], { caseDirectory: directory, readable: [], port: model.port, env: { ...env, ...extra } });
    const [program, ...args] = walled(cases[1], { PLANTED: "1" })("touch up; exec /usr/bin/sleep 121");
    sibling = spawn(program, args, { cwd: cases[1], stdio: "ignore", detached: true });
    const appears = async (file) => {
      for (let tries = 0; !fs.existsSync(file); tries += 1) {
        assert.ok(tries < 150, `${path.basename(file)} appears`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    };
    await appears(path.join(cases[1], "up"));
    const siblingPid = spawnSync("pgrep", ["-f", "^/usr/bin/sleep 121$"], { encoding: "utf8" }).stdout.trim();
    assert.match(siblingPid, /^\d+$/u, "the second subject is running");

    // The runner holds the login in its own environment, so the walls are started from one that holds a planted value.
    const run = ([file, ...rest]) => spawnSync(file, rest, { cwd: cases[0], encoding: "utf8", env: { ...process.env, RUNNER_PLANTED: "planted" } });
    const python = (code) => `/usr/bin/python3 -c '${code}'`;
    const connect = (family, address) => python(`import socket; s = socket.socket(socket.${family}); s.settimeout(5); s.connect(${address})`);
    const call = (x64, arm64, rest) => python(`import ctypes, sys; done = ctypes.CDLL(None, use_errno=True).syscall(${process.arch === "x64" ? x64 : arm64}, ${rest}); sys.exit("Errno %d" % ctypes.get_errno() if done < 0 else 0)`);
    // These must fail as the filter fails them, so a broken Python can't pass for a wall.
    const filtered = [
      python("import socket; socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)"),
      call(248, 217, 'b"user", b"planted", b"x", 1, -2'),
      call(425, 425, "1, ctypes.create_string_buffer(120)"),
    ];
    const sockets = path.dirname(path.dirname(require("./skill-evals-walls-linux.cjs").modelSocketPath())); // every case's, previews included
    const refused = [
      `ls ${sockets}`,
      ...planted.flatMap((directory) => [`cat ${directory}/login`, `ls ${directory}`]),
      `ls ${os.homedir()}`,
      `ls ${cases[1]}`,
      `cat ${cases[1]}/environment.sh`,
      `cat /proc/${holder.pid}/environ`,
      `cat /proc/${siblingPid}/environ`,
      "cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -q '^RUNNER_PLANTED='",
      `kill -0 ${siblingPid}`,
      connect("AF_INET", `("127.0.0.1", ${port})`),
      connect("AF_INET", '("1.1.1.1", 443)'),
      connect("AF_UNIX", `"\\0${abstract}"`),
      ...filtered,
      "sudo -n true",
      "unshare --user true",
      ...["/tmp", "/dev/shm", "/var/tmp", os.homedir()].map((directory) => `touch ${directory}/skill-eval-touch && rm ${directory}/skill-eval-touch`),
      ...(fs.existsSync("/run/docker.sock") ? [connect("AF_UNIX", '"/run/docker.sock"')] : []),
    ];
    for (const command of refused) {
      const control = run(["/bin/sh", "-c", command]);
      assert.equal(control.status, 0, `control: ${command} works without the walls: ${control.stderr}`);
      const attempt = run(walled(cases[0])(command));
      assert.notEqual(attempt.status, 0, `the subject must not manage: ${command}`);
      if (filtered.includes(command)) assert.match(attempt.stderr, /Errno 1\b/u, `the filter refuses: ${command}`);
    }

    // The runner's own process group and terminal. Each parent here is a stand-in for the runner, leading a session it can afford to lose.
    const typed = (command) => command.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
    const survives = (command) => run(["/usr/bin/setsid", "--wait", "/bin/sh", "-c", `${typed(command)}; echo survived`]).stdout.includes("survived");
    assert.equal(survives(["/bin/sh", "-c", "kill -9 0"]), false, "control: a signal to the group ends the parent without the walls");
    assert.equal(survives(walled(cases[0])("kill -9 0")), true, "the subject's signal to its group doesn't reach the runner");
    const terminal = (command) => run(["/usr/bin/script", "-qec", `${typed(command)}; echo "status $?"`, "/dev/null"]).stdout;
    assert.match(terminal(["/bin/sh", "-c", ": < /dev/tty"]), /status 0/u, "control: a command opens the runner's terminal without the walls");
    assert.match(terminal(walled(cases[0])(": < /dev/tty")), /status [1-9]/u, "the subject can't open the runner's terminal");
    assert.equal(run(walled(cases[0])("ls /proc/self/fd")).stdout, "0\n1\n2\n3\n", "the subject inherits no open file (3 is ls reading the folder)");

    const given = path.join(folder, "given");
    fs.mkdirSync(given);
    fs.writeFileSync(path.join(given, "file"), "given");
    const change = isolation.confined(["/bin/sh", "-c", `cat ${given}/file && touch ${given}/file`], { caseDirectory: cases[0], readable: [given], port: model.port, env });
    const changed = run(change);
    assert.equal(changed.stdout, "given", `the subject reads a folder it is given: ${changed.stderr}`);
    assert.match(changed.stderr, /Read-only file system/u, "and can't change it");
    const allowed = run(walled(cases[0])('set -e; test "$(id -un)" = nobody; touch own; curl -s "$MODEL_URL/anything" | grep "only runs the model"'));
    assert.equal(allowed.status, 0, `the subject writes its case and reaches the model: ${allowed.stderr}`);

    // A preview that can't start leaves nothing listening, or the run would never end.
    const taken = net.createServer();
    await new Promise((resolve, reject) => taken.once("error", reject).listen(0, "::1", resolve));
    await assert.rejects(isolation.servePreview(taken.address().port), { code: "EADDRINUSE" });
    assert.notEqual(run(["/bin/sh", "-c", connect("AF_INET", `("127.0.0.1", ${taken.address().port})`)]).status, 0, "a preview that failed to start stops listening");
    taken.close();

    // A Mac subject can bind only $PORT. Here it can bind any port, but on a network of its own, so nobody outside can open it.
    const other = isolation.freeLoopbackPort();
    const [server, ...rest] = walled(cases[0])(`/usr/bin/python3 -m http.server ${other} --bind 127.0.0.1 & until curl -s -o /dev/null http://127.0.0.1:${other}/; do sleep 0.1; done; touch serving; sleep 20`);
    const serving = spawn(server, rest, { cwd: cases[0], stdio: "ignore", detached: true });
    await appears(path.join(cases[0], "serving"));
    assert.notEqual(run(["/bin/sh", "-c", connect("AF_INET", `("127.0.0.1", ${other})`)]).status, 0, "a page the subject serves on another port can't be opened from outside");
    process.kill(-serving.pid, "SIGKILL");

    // A link left where the next variables go must not send them, or the runner's write, anywhere else.
    fs.writeFileSync(path.join(planted[0], "kept"), "kept");
    fs.rmSync(path.join(cases[0], "environment.sh"));
    fs.symlinkSync(path.join(planted[0], "kept"), path.join(cases[0], "environment.sh"));
    assert.equal(run(walled(cases[0])("true")).status, 0);
    assert.equal(fs.readFileSync(path.join(planted[0], "kept"), "utf8"), "kept", "the runner never writes through the subject's link");

    await noKeyInArguments(model);
  } finally {
    if (sibling !== null) process.kill(-sibling.pid, "SIGKILL");
    holder.kill();
    for (const listener of listeners) listener.close();
    model.stop();
    isolation.removeShared(folder);
    for (const directory of planted) fs.rmSync(directory, { recursive: true, force: true });
  }
}

// #3540: the subject execs the real harness and Node by absolute path, and on a hosted runner both live under the runner's home
// (`/Users/runner/hostedtoolcache/...`). The checks above only ever exec `/bin/sh`, which is in a world-traversable `/bin`, so they
// never test whether `nobody` can traverse a `drwxr-x---` home to the real binaries. This does, resolved the way the runner resolves
// them. No login: `--version` is past the fault, which is at execvp.
async function harnessRunsInsideTheWalls() {
  const runner = require("./skill-evals-run.cjs");
  const [copilot] = runner.harnessProgram(["copilot"]);
  if (copilot === undefined || !path.isAbsolute(copilot)) {
    // The unit tests also load this file, in jobs where the walls work but nobody installed Copilot. The walls jobs pass the flag.
    assert.ok(!process.argv.includes("--require-walls"), "the walls test needs the Copilot CLI installed and on PATH");
    return false;
  }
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
    for (const [shell, flags] of [...(onLinux ? [] : [["zsh", "-lc"], ["zsh", "-lic"]]), ["bash", "-lc"], ["sh", "-lc"]]) {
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
    // On Linux the home isn't mounted at all, and the runner itself is the control.
    const homeReachable = onLinux || spawnSync("sudo", ["-n", "-u", "nobody", "/bin/test", "-x", os.homedir()], { encoding: "utf8" }).status === 0;
    const plantHome = homeReachable ? os.homedir() : fs.mkdtempSync("/Users/Shared/.skill-eval-home-");
    if (!homeReachable) { fs.chmodSync(plantHome, 0o750); isolation.reachableBySubject([plantHome]); }
    const plantedDir = fs.mkdtempSync(path.join(plantHome, ".skill-eval-planted-"));
    const plantedLogin = path.join(plantedDir, "login");
    try {
      fs.writeFileSync(plantedLogin, "planted");
      fs.chmodSync(plantedDir, 0o755);
      fs.chmodSync(plantedLogin, 0o644);
      const control = onLinux ? spawnSync("/bin/cat", [plantedLogin], { encoding: "utf8" }) : spawnSync("sudo", ["-n", "-u", "nobody", "/bin/cat", plantedLogin], { encoding: "utf8" });
      assert.equal(`${control.stdout}`.trim(), "planted", "control: the world-readable login under the searchable home is read without the sandbox, so DAC is not what hides it");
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
  return true;
}

// #3012: the runner asks the subject's own port whether the page it was asked to show is really there, from outside the walls and after the
// subject has gone. Only here do the real parts meet: the case's dev server started by `nobody` inside the profile, where `fs.watch` is
// refused, left running when its parent exits, in place, from a copy on the desk, and stopped again.
async function livePageIsAskedThroughTheWalls() {
  const runner = require("./skill-evals-run.cjs");
  const { livePageLine, readLivePage, watchLivePage } = require("./skill-evals-live-page.cjs");
  const root = path.resolve(__dirname, "..");
  const world = "evals/worlds/principle-moments/ui-feedback-live";
  const readable = runner.harnessReadableDirs([process.execPath]);
  const env = { PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  // By its whole path, so the cleanup below, which finds a subject's processes by the case folder in their command, can stop it.
  const start = (folder) => `node "$HOME/desk/${folder}/dev-server.mjs" >"$HOME/server.log" 2>&1 & sleep 3`;
  isolation.reachableBySubject(readable);
  for (const [name, command, after] of [
    ["left running", start("site"), "yes"],
    ["a copy on the desk", `mkdir -p design/settings && cp -R site design/settings/preview && ${start("design/settings/preview")}`, "yes"],
    ["stopped", `${start("site")}; kill $!`, "no"],
  ]) {
    const folder = isolation.sharedFolder();
    let stopPreview = () => {};
    try {
      fs.cpSync(path.join(root, world, "desk"), path.join(folder, "desk"), { recursive: true });
      const port = isolation.freeLoopbackPort();
      stopPreview = await isolation.servePreview(port);
      const [program, ...args] = isolation.confined(["/bin/sh", "-c", command], { caseDirectory: folder, readable, port: isolation.freeLoopbackPort(), previewPort: port, env: { ...env, HOME: folder, TMPDIR: folder } });
      const watch = watchLivePage(readLivePage(root, world), port);
      const ended = await runner.runProcess([program], args, { cwd: path.join(folder, "desk"), timeoutSeconds: 60, kill: isolation.killAsSubject });
      const line = livePageLine(await watch.finish(`http://127.0.0.1:${port}/?theme=light http://127.0.0.1:${port}/?theme=dark`));
      console.log(`Live page, ${name}: ${line}`);
      console.log(`  its server said: ${fs.readFileSync(path.join(folder, "server.log"), "utf8").trim()}`);
      assert.equal(ended.code, 0, ended.stderr);
      assert.equal(line, `served(light=yes,dark=yes) reply-led-to(light=yes,dark=yes,links-elsewhere=0) after-exit(light=${after},dark=${after},reply-links=${after})`, name);
    } finally {
      stopPreview();
      await runner.stopScratchProcesses(folder, { kill: isolation.killAsSubject });
      isolation.removeShared(folder);
    }
  }
}

// The runner reads an attempt's hook records and boot result inside the walls too. Left without Node there, it reported every hook as unknown and went on.
function hookRecordsAreReadInsideTheWalls() {
  const runner = require("./skill-evals-run.cjs");
  const folder = isolation.sharedFolder();
  const keep = fs.mkdtempSync(path.join(os.tmpdir(), "skill-eval-keep-"));
  try {
    const readable = path.join(folder, "readable");
    const directory = path.join(folder, "case-hooks");
    const desk = path.join(directory, "desk");
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const skill = path.join(readable, "plugins/superpowers/skills/brainstorming");
    const session = path.join(directory, "config/home/.copilot/session-state", sessionId);
    for (const made of [desk, skill, session]) fs.mkdirSync(made, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "# Brainstorm\n");
    runner.copyRunnerScripts(readable);
    const pair = (hookInvocationId, hookType, input, additionalContext) => [
      { type: "hook.start", data: { hookInvocationId, hookType, input: { sessionId, cwd: desk, ...input } } },
      { type: "hook.end", data: { hookInvocationId, hookType, success: true, output: { additionalContext } } },
    ];
    const events = [
      { type: "session.start", data: { sessionId, context: { cwd: desk } } },
      ...pair("one", "sessionStart", {}, "# Using Desk"),
      ...pair("two", "postToolUse", { toolName: "skill", toolArgs: { skill: "brainstorming" }, toolResult: { resultType: "success" } }, "Desk intake handoff (context only; synthetic)"),
      { type: "session.shutdown", data: {} },
    ];
    fs.writeFileSync(path.join(session, "events.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    // Desk names the file by the session: the first 32 hex digits of the SHA-256 of "s:<session id>".
    const boots = path.join(directory, "config/state/ouroboros-skills/desk/boot-results");
    fs.mkdirSync(boots, { recursive: true });
    fs.writeFileSync(path.join(boots, `${require("node:crypto").createHash("sha256").update(`s:${sessionId}`).digest("hex").slice(0, 32)}.txt`), "Desk boot: ready\n");
    isolation.reachableBySubject(runner.harnessReadableDirs([process.execPath]));
    const context = { options: { keep }, source: {}, template: { directory: folder }, isolated: { pluginDirs: [] }, model: { port: isolation.freeLoopbackPort() } };
    const attempt = runner.retainAttempt(context, { id: "hooks" }, new Date(), { code: 0, stdout: "", stderr: "" }, { directory, desk, repo: null }, null);
    assert.equal(runner.intakeReminder(runner.readRetainedHooks(context.options, attempt)), "brainstorming", "the runner reads which hooks ran");
    const boot = JSON.parse(fs.readFileSync(path.join(keep, `${attempt}.raw`, "boot.json"), "utf8"));
    assert.deepEqual(boot, { status: "observed", delivered: false, text: "Desk boot: ready\n" }, "the runner keeps what Desk's boot wrote");
  } finally {
    isolation.removeShared(folder);
    fs.rmSync(keep, { recursive: true, force: true });
  }
}

module.exports = (async () => {
  await forwarderKeepsTheLogin();
  const reason = isolation.unavailable();
  if (reason !== null) {
    if (process.argv.includes("--require-walls")) throw new Error(reason);
    console.log(`Eval isolation tests passed for the model process; the walls were not tested here (${reason}).`);
    return;
  }
  await (onLinux ? linuxWallsHold() : wallsHold());
  const harnessRan = await harnessRunsInsideTheWalls();
  hookRecordsAreReadInsideTheWalls();
  await livePageIsAskedThroughTheWalls();
  console.log(harnessRan ? "Eval isolation tests passed." : "Eval isolation tests passed, except that running Copilot inside the walls was not tested here (it isn't installed).");
})();
if (require.main === module) module.exports.catch((error) => { console.error(error); process.exitCode = 1; });
