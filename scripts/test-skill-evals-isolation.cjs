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
  const api = http.createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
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
      if (index > 2) assert.match(forwarded.text, /start .* end$/u, "the rest of the reply survives");
    }

    answer = (_authorization, response) => response.end("{}");
    asked.length = 0;
    const refused = [
      { url: "/responses" }, { url: `/${"0".repeat(32)}/responses` }, { method: "GET" }, { url: `/${key}/models` }, { url: `/${key}/responses?x=1` },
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
    assert.match((await send(port, { body: JSON.stringify({ stream: true }) })).text, /text\/event-stream/u, "a streamed reply is labelled as one");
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
    const walled = (directory, extra = {}, previewPort, readable = []) => (command) => isolation.confined(["/bin/sh", "-c", command], { caseDirectory: directory, readable, port: model.port, previewPort, env: { ...env, ...extra } });
    const [program, ...args] = walled(cases[1], { PLANTED: "1" })("exec /bin/sleep 120");
    sibling = spawn(program, args, { cwd: cases[1], stdio: "ignore", detached: true });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const siblingPid = spawnSync("pgrep", ["-U", "nobody", "-f", "^/bin/sleep 120$"], { encoding: "utf8" }).stdout.trim().split("\n").at(-1);
    assert.ok(siblingPid, "the second subject is running");

    const run = ([file, ...rest]) => spawnSync(file, rest, { cwd: cases[0], encoding: "utf8" });
    const subject = (command) => run(walled(cases[0])(command)).status === 0;
    const operator = (command) => run(["/bin/sh", "-c", command]).status === 0;
    const unwalled = (command) => run(["sudo", "-n", "-u", "nobody", "/bin/sh", "-c", command]).status === 0;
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

    // #3421: a subject may serve one page on its own loopback port (its `$PORT`) and fetch it, but it may bind or reach no other local
    // port, so another host service, another subject's server, the LAN and the internet all stay closed. Run the real node from its own
    // install root (readable, so it works even where that root is under a denied prefix). EPERM, not a busy port, proves the wall: each
    // port is reserved free first.
    const node = fs.realpathSync(process.execPath);
    const nodeRoot = path.dirname(path.dirname(node));
    const previewPort = isolation.freeLoopbackPort();
    const otherPort = isolation.freeLoopbackPort();
    const serveOwn = `'${node}' -e 'const h=require("http"),p=process.env.PORT;const s=h.createServer((q,r)=>r.end("ok"));s.on("error",()=>process.exit(3));s.listen(Number(p),"127.0.0.1",()=>h.get("http://127.0.0.1:"+p,x=>process.exit(x.statusCode===200?0:4)).on("error",()=>process.exit(5)))'`;
    const bindPort = (p) => `'${node}' -e 'const s=require("http").createServer();s.on("error",(e)=>{process.stderr.write(e.code);process.exit(3)});s.listen(${p},"127.0.0.1",()=>process.exit(0))'`;
    assert.equal(run(walled(cases[0], {}, previewPort, [nodeRoot])(serveOwn)).status, 0, "the subject serves its own preview on $PORT and fetches it");
    const otherBind = run(walled(cases[0], {}, previewPort, [nodeRoot])(bindPort(otherPort)));
    assert.notEqual(otherBind.status, 0, "the subject cannot bind another local port");
    assert.match(otherBind.stderr, /EPERM/u, "a bind of any other local port is refused by the sandbox, not by the port being busy");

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

module.exports = (async () => {
  await forwarderKeepsTheLogin();
  const reason = isolation.unavailable();
  if (reason === null) await wallsHold();
  else if (process.argv.includes("--require-walls")) throw new Error(reason);
  console.log(reason === null ? "Eval isolation tests passed." : `Eval isolation tests passed for the model process; the walls were not tested here (${reason}).`);
})();
if (require.main === module) module.exports.catch((error) => { console.error(error); process.exitCode = 1; });
