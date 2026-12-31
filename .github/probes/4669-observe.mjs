import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [mode, installArg, runArg, expected] = process.argv.slice(2);
const install = path.resolve(installArg);
const root = path.resolve(runArg);
const plugin = path.join(install, "plugins", "desk");
const mcp = path.join(plugin, "mcp");
const version = JSON.parse(readFileSync(path.join(plugin, ".claude-plugin", "plugin.json"))).version;
assert.equal(version, expected);
mkdirSync(root);
const publicLine = data => console.log(JSON.stringify({ version, ...data }));
const load = name => import(pathToFileURL(path.join(mcp, "src", "runtime", name)));
const home = path.join(root, "home");
const scratch = path.join(root, "tmp");
mkdirSync(home);
mkdirSync(scratch);
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, windir: process.env.windir,
  ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
  PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE,
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"),
  TMP: scratch, TEMP: scratch, TMPDIR: scratch, XDG_STATE_HOME: path.join(home, "state"),
  XDG_CACHE_HOME: path.join(home, "cache"), XDG_CONFIG_HOME: path.join(home, "config"),
  DESK_RUNTIME_CACHE_DIR: path.join(home, "runtime"), GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: path.join(home, "empty.gitconfig"), GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Synthetic fixture", GIT_AUTHOR_EMAIL: "observer@example.invalid",
  GIT_COMMITTER_NAME: "Synthetic fixture", GIT_COMMITTER_EMAIL: "observer@example.invalid",
  LC_ALL: "C",
};
for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
// In-process release modules must not discover the caller's home, credentials or desk.
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
writeFileSync(env.GIT_CONFIG_GLOBAL, "");
process.chdir(root);
publicLine({ mode, node: process.version, os: process.platform });

function put(dir, name, content) {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, timeout: 15000 }).trim();
}

function commit(dir, message) {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
}

function repo(dir) {
  mkdirSync(dir);
  git(dir, "init", "-q", "--initial-branch=main");
  return dir;
}

async function wording() {
  const { runDrainsCli } = await load("drains-cli.js");
  const { createWorkJournal } = await import(pathToFileURL(path.join(mcp, "src", "factory", "work-journal.js")));
  const remote = path.join(root, "journal.git");
  git(root, "init", "-q", "--bare", remote);
  const origin = pathToFileURL(remote).href;
  const clone = path.join(root, "journal");
  git(root, "clone", "-q", origin, clone);
  const repoName = "example/widgets";
  const card = `issue-pickup:github.com/${repoName}`;
  const journal = createWorkJournal({ repo: clone, card });
  assert.equal(await journal.swap(null, { schema: "desk.issue-pickup/1", card, seeded: false, seen: {}, issues: {} }), true);
  const initialCommit = git(remote, "rev-parse", journal.ref);
  const config = put(root, "drain.json", JSON.stringify({ drains: [{ repo: repoName, account: "maintainer",
    pickupJournal: { clone, origin, initialCommit, trustedCommit: initialCommit } }] }));
  const state = path.join(root, "drain-state.json");
  const start = Date.UTC(2026, 11, 1, 0, 0);
  const iso = ms => new Date(ms).toISOString();
  const row = (number, title, extra = {}) => ({ number, id: 700 + number, node_id: `I_${number}`,
    title, body: "Synthetic report", state: "open", created_at: iso(start + 30000),
    updated_at: iso(start + 30000), comments: 0, labels: [], assignees: [], ...extra });
  let issues = [];
  let now = start;
  const api = {
    login: "maintainer", openIssues: async () => issues, claimRefs: async () => ({ refs: {} }),
    seedListing: async (_, from) => ({ issues, from: from ?? iso(start), through: iso(now) }),
    get: async route => ({ body: issues.find(issue => issue.number === Number(route.split("/").at(-1))) }),
    comments: async () => [], issueEvents: async () => [], timeline: async () => [],
    editPage: async (_, number) => {
      const { updated_at: updatedAt, node_id: nodeId, title, body, state: issueState } = issues.find(issue => issue.number === number);
      return { updatedAt, nodeId, title, body, state: issueState, total: 0, hasMore: false, edits: [] };
    },
  };
  async function poll(extra = []) {
    let output = "";
    let error = "";
    const io = { stdout: { write: s => { output += s; } }, stderr: { write: s => { error += s; } } };
    assert.equal(await runDrainsCli({ argv: ["poll", "--pickup-receipts", "--config", config, "--state", state, ...extra],
      script: path.join(mcp, "scripts", "drains.js"), io, env, now: () => now, connect: async () => api }), 0, error);
    return JSON.parse(output);
  }
  assert.equal((await poll()).pickups.length, 0);
  now += 60000;
  issues = [row(7, "Free repair"), row(8, "Answer a question"), row(9, "Held repair", { labels: [{ name: "blocked" }] }),
    row(10, "Already owned repair", { assignees: [{ login: "synthetic-owner" }] })];
  const result = await poll();
  const message = result.pickups.find(item => item.number === 7 || item.message.includes(`${repoName}#7,`))?.message;
  assert.ok(message, `free offer missing; offers=${result.pickups.length}, errors=${result.errors.length}`);
  const instructions = {
    claimAndStart: /post a claim with claimMarker.*start it; do not just acknowledge/u.test(message),
    rechecksHoldAndOwner: /Do not claim or start held work or work someone else owns/u.test(message),
    substantiveAnswer: /substantive answer.*answerMarker without claiming/u.test(message),
    refusedIsNotAnswer: /refusal or receipt as an answer/u.test(message),
    requiresReadback: /Read back the marked claim and new replies/u.test(message),
  };
  publicLine({ observation: "generated wakes", offers: result.pickups.map(item => ({
    issue: item.number ?? Number(/#(\d+)/u.exec(item.message)?.[1]), message: item.message,
  })), instructions });
  assert.ok(Object.values(instructions).every(flag => flag === (version === "3.2.1652")));
  const resumed = await poll(["--resume", `${repoName}#7`]);
  publicLine({ observation: "same-observer resume", sameMessage: message === resumed.resumed?.message, errorCount: resumed.errors?.length ?? 0 });
  assert.equal(message, resumed.resumed?.message);
}

async function sync() {
  const { deliver } = await load("deliver.js");
  const { readSyncStatus, runPushWorker } = await load("sync-worker.js");
  for (const phase of ["before", "after"]) {
    const base = path.join(root, phase);
    mkdirSync(base);
    const seed = repo(path.join(base, "seed"));
    const remote = path.join(base, "origin.git");
    git(base, "init", "-q", "--bare", "--initial-branch=main", remote);
    const held = "desks/alice/ops/held/config.txt";
    const free = "desks/bob/ops/free/task.md";
    put(seed, held, "original\n");
    put(seed, free, "---\ntitle: Free\nstatus: doing\n---\n\nInitial\n");
    commit(seed, "Initial");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-qu", "origin", "main");
    const desk = path.join(base, "desk");
    git(base, "clone", "-q", remote, desk);
    const hook = put(desk, ".git/hooks/pre-push", `#!/bin/sh
while read local_ref oid remote_ref remote_oid
do
  if git show "$oid:${held}" | grep -q DO_NOT_PUBLISH; then
    printf '%s\\n' 'cit.context-guard.tree/1' "publication-guard: admission: $remote_ref: context admission refused" '::error::${held}: synthetic hold' >&2
    exit 1
  fi
done
`);
    if (process.platform !== "win32") {
      const { chmodSync } = await import("node:fs");
      chmodSync(hook, 0o755);
    }
    put(desk, held, "DO_NOT_PUBLISH\n");
    put(desk, free, "---\ntitle: Free\nstatus: doing\n---\n\nFirst save\n");
    commit(desk, "Mixed held and free save");
    const worker = { root: desk, env, debounceMs: 0, retryDelaysMs: [0], clock: { sleep: async () => {} }, fileProblem() {} };
    const first = await runPushWorker(worker);
    assert.equal(first.result, "blocked", JSON.stringify(first));
    const checkpoint = readSyncStatus({ root: desk, env }).quarantine;
    assert.ok(checkpoint);
    if (phase === "after") {
      git(seed, "pull", "-q", "--ff-only");
      put(seed, held, "separate upstream edit\n");
      commit(seed, "Edit withheld path upstream");
      git(seed, "push", "-q");
    }
    put(desk, free, "---\ntitle: Free\nstatus: doing\n---\n\nSecond save\n");
    commit(desk, "New eligible save");
    const oldTip = git(remote, "rev-parse", "main");
    const probe = (command, failure, enabled = () => true) => {
      let seeded = false;
      const timeouts = [];
      const spawnGit = (file, args, opts) => {
        assert.equal(file, "git", "this probe has no GitHub client");
        const subject = args[args.indexOf("-m") + 1];
        const seedSubject = "desk: seed withheld paths for replay";
        const matches = command === "commit-tree"
          ? args.includes(command) && subject === (phase === "before" ? seedSubject : "desk: publish reconciled workspace changes")
          : args.includes(command) && opts.env.GIT_INDEX_FILE?.includes("desk-isolate-index-") && seeded === (phase === "after");
        if (matches && enabled()) {
          timeouts.push(opts.timeout);
          return { stdout: "", stderr: "", ...failure };
        }
        const result = spawnSync(file, args, opts);
        if (args.includes("commit-tree") && subject === seedSubject && result.status === 0) seeded = true;
        return result;
      };
      return { spawnGit, timeouts };
    };
    const timeout = { status: null, error: Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }) };
    for (const command of ["read-tree", "commit-tree"]) {
      for (const [label, failure] of [["timed out", timeout], ["exit 128", { status: 128 }]]) {
        const p = probe(command, failure);
        const outcome = deliver({ root: desk, env, quarantine: checkpoint, spawnGit: p.spawnGit });
        assert.ok(p.timeouts.length, `${phase} ${command}: did not reach command`);
        assert.equal(outcome.state, "failed");
        assert.deepEqual(outcome.quarantine, checkpoint);
        assert.equal(git(remote, "rev-parse", "main"), oldTip);
        publicLine({ phase, command, injected: label, attempts: p.timeouts.length, limitsMs: p.timeouts,
          reason: outcome.reason, error: outcome.error, checkpointRetained: true, published: 0 });
        assert.equal(outcome.reason, version === "3.2.1652" && label === "timed out" ? "deadline" : "replay_failed");
      }
    }
    let sawDeadline = false;
    const p = probe("commit-tree", timeout, () => !sawDeadline);
    const result = await runPushWorker({ ...worker, spawnGit: p.spawnGit, retryRefused: true, clock: { sleep: async () => {
      const status = readSyncStatus({ root: desk, env });
      if (status?.reason === "deadline") {
        assert.deepEqual(status.quarantine, checkpoint);
        assert.equal(git(remote, "rev-parse", "main"), oldTip);
        sawDeadline = true;
      }
    } } });
    const published = Number(git(remote, "rev-list", "--count", `${oldTip}..main`));
    assert.equal(git(desk, "show", `HEAD:${held}`), "DO_NOT_PUBLISH");
    assert.equal(git(remote, "show", `main:${held}`), phase === "after" ? "separate upstream edit" : "original");
    publicLine({ phase, observation: "worker", sawDeadline, published, heldStayedLocal: true, result: result.result, reason: result.reason });
    assert.equal(published, version === "3.2.1652" ? 1 : 0);
    assert.equal(sawDeadline, version === "3.2.1652");
    if (published) assert.equal(git(remote, "show", `main:${free}`), git(desk, "show", `HEAD:${free}`));
  }
}

async function repair() {
  const seed = repo(path.join(root, "seed"));
  const remote = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "--initial-branch=main", remote);
  put(seed, "_meta/friction.md", "# Friction\n");
  put(seed, "_archive/.keep", "");
  put(seed, "ops/test/task.md", "---\ntitle: Synthetic repair\nstatus: active\n---\n\nBranch switch observation.\n");
  commit(seed, "Main branch");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-qu", "origin", "main");
  git(seed, "switch", "-qc", "feature");
  put(seed, "ops/feature-note.md", "Feature note\n");
  commit(seed, "Feature branch");
  git(seed, "push", "-qu", "origin", "feature");
  let singleRaceDegraded = 0;
  for (const [i, scenario] of ["plain", "once", "once", "once", "sustained"].entries()) {
    const desk = path.join(root, `desk-${i}`);
    git(root, "clone", "-q", remote, desk);
    git(desk, "switch", "-qc", "review-copy", "--no-track", "origin/feature");
    const oldOid = git(desk, "rev-parse", "HEAD");
    const mainOid = git(desk, "rev-parse", "main");
    assert.notEqual(mainOid, oldOid);
    const activation = put(root, `activation-${i}.json`, JSON.stringify({
      schema_version: 1, desk: { root: desk }, desk_runtime: { semantic: "unsupported" },
    }));
    const control = put(root, `control-${i}`, scenario);
    const started = Date.now();
    const child = spawn(process.execPath, ["--import", new URL("./4669-head-race.mjs", import.meta.url).href,
      path.join(mcp, "index.js"), "--activation-config", activation, "--state-branch", "main"],
    { cwd: root, env: { ...env, PROBE_DESK: desk, PROBE_CONTROL: control }, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const processLog = put(root, `process-${i}.json`, JSON.stringify({ pid: child.pid, deadline: new Date(started + 150000).toISOString() }));
    let race = 0;
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => {
      stderr += chunk;
      race = (stderr.match(/4669: replaced HEAD/g) ?? []).length;
    });
    const responses = new Map();
    createInterface({ input: child.stdout }).on("line", line => {
      const msg = JSON.parse(line);
      responses.get(msg.id)?.(msg);
    });
    let id = 0;
    function send(method, params, timeout = 10000) {
      const key = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { responses.delete(key); reject(new Error(`${method} timed out`)); }, timeout);
        responses.set(key, msg => {
          responses.delete(key);
          clearTimeout(timer);
          msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: key, method, params })}\n`);
      });
    }
    const call = async (name, args = {}) => {
      const r = await send("tools/call", { name, arguments: args });
      return { isError: r.isError === true, payload: JSON.parse(r.content[0].text) };
    };
    const waitFor = async (predicate, deadline) => {
      let status;
      do {
        status = (await call("desk_status", { detail: true })).payload;
        if (predicate(status.state)) return status;
        await sleep(200);
      } while (Date.now() < deadline);
      throw new Error(`unexpected admission state: ${status?.state}; ${status?.summary ?? ""}`);
    };
    try {
      const init = await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "4669-observer", version: "1" } });
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      const listed = await send("tools/list", {});
      const handshakeMs = Date.now() - started;
      assert.equal(init.serverInfo.name, "desk-mcp");
      assert.ok(listed.tools.some(t => t.name === "desk_doctor"));
      assert.ok(handshakeMs < 3000, `MCP handshake exceeded 3000 ms: ${handshakeMs}`);
      const initial = await waitFor(s => s !== "admitting", started + 110000);
      assert.equal(initial.state, "degraded:state_branch_mismatch", `admission reached ${initial.state}: ${initial.code ?? ""}`);
      const servingVersion = initial.runtime?.plugin?.version;
      assert.equal(servingVersion, version);
      const repairStarted = Date.now();
      const { isError, payload } = await call("desk_doctor", { repair: "switch_state_branch" });
      const repairMs = Date.now() - repairStarted;
      assert.equal(isError, false);
      assert.ok(payload.repair?.includes(`review-copy → main (was ${oldOid.slice(0, 12)})`));
      assert.equal(git(desk, "symbolic-ref", "--short", "HEAD"), "main");
      assert.equal(git(desk, "rev-parse", "HEAD"), mainOid);
      const raceAtReply = race;
      publicLine({ scenario, repeat: i, handshakeMs, handshakeLimitMs: 3000, repairMs, repair: payload.repair,
        state: payload.state, summary: payload.summary, verifiedBranch: "main", verifiedCommit: mainOid, replacements: raceAtReply,
        servingVersion });
      assert.equal((stderr.match(/4669: switched/g) ?? []).length, 1, "did not observe Git switching");
      assert.equal(raceAtReply === 0, scenario === "plain");
      if (scenario === "once") assert.equal(raceAtReply, 1);
      if (scenario === "once" && version !== "3.2.1652") {
        assert.ok(["ready", "degraded:admission_exception"].includes(payload.state));
      } else {
        assert.equal(payload.state, scenario === "sustained" ? "degraded:admission_exception" : "ready");
      }
      if (payload.state !== "ready") {
        assert.match(payload.summary, /HEAD freshness is unverified/u);
        if (scenario === "once") singleRaceDegraded++;
      }
      if (scenario === "sustained") writeFileSync(control, "plain");
      if (payload.state !== "ready") {
        const recovered = await waitFor(s => s === "ready", Date.now() + 20000);
        publicLine({ scenario, repeat: i, backgroundState: recovered.state, secondRepair: false });
      }
    } finally {
      child.stdin.end();
      const result = await Promise.race([exited, sleep(5000, null, { ref: false })]);
      writeFileSync(processLog, JSON.stringify({ pid: child.pid, deadline: new Date(started + 150000).toISOString(), exit: result }));
      put(root, `stderr-${i}.log`, stderr);
      assert.ok(result, "cleanup_pending: MCP did not exit after stdin closed");
    }
  }
  publicLine({ observation: "single-replacement summary", trials: 3, degraded: singleRaceDegraded });
  if (version !== "3.2.1652") assert.ok(singleRaceDegraded > 0, "old intermittent fault not reproduced in this job");
}

await { wording, sync, repair }[mode]();
