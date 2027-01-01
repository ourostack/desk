// Extends only the synthetic sync fixture in .github/probes/4669-observe.mjs
// at ourostack/desk 9d78b8fae2c43d920116b753c72a371732a62d06.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [mode, installArg, runArg, expected, subset = "all", operations = "all"] = process.argv.slice(2);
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
  GIT_CEILING_DIRECTORIES: root,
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
const release = {
  "3.2.1651": "2416c739177ad6bc7a6b4bdd3a00af584c3aaed3",
  "3.2.1652": "65f5567ff75de27f17d4676eb1e2cad596b28588",
}[version];
assert.ok(release);
assert.equal(process.version, "v22.22.0");
writeFileSync(path.join(root, "process.json"), JSON.stringify({ pid: process.pid, parent: process.ppid }));
publicLine({ mode, release, node: process.version, os: process.platform, git: git(root, "version"), subset, operations });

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

const { deliver } = await load("deliver.js");
const { readSyncStatus, runPushWorker } = await load("sync-worker.js");
const cases = [
  ["before", "ls-tree", "upstream"], ["before", "ls-tree", "base"],
  ["before", "update-index"], ["before", "write-tree"],
  ["after", "ls-tree", "replayed"], ["after", "update-index"], ["after", "write-tree"],
  ["repaired", "commit-tree"], ["partial", "commit-tree"],
];
const timeout = () => Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" });

// Only PR-policy runs need a forge. No gh executable or network transport is used.
function localForge(remote) {
  const merges = [];
  const tip = () => git(remote, "rev-parse", "main");
  const ok = data => ({ status: 0, stdout: typeof data === "string" ? data : JSON.stringify(data), stderr: "" });
  let pr, elapsed = 0;
  const clock = { now: () => elapsed, sleep: ms => { elapsed += ms; } };
  const answer = (file, args) => {
    if (file === "git" && args.includes("get-url")) return ok("https://github.invalid/example/fixture.git\n");
    assert.equal(file, "gh");
    const call = args.slice(0, 2).join(" ");
    if (call === "pr list") return ok(pr ? [{ ...pr, baseRefOid: tip() }] : []);
    if (call === "pr create") {
      assert.ok(!pr);
      const branch = args[args.indexOf("--head") + 1];
      pr = { number: 1, url: "https://github.invalid/example/fixture/pull/1", state: "OPEN", isDraft: false,
        headRefOid: git(remote, "rev-parse", `refs/heads/${branch}`), baseRefName: "main", mergeable: "MERGEABLE" };
      return ok(`${pr.url}\n`);
    }
    if (call === "pr view") return ok({ ...pr, baseRefOid: tip() });
    if (args.some(a => a.includes("/status?"))) return ok([{ statuses: [] }]);
    if (args.some(a => a.includes("/check-runs?"))) return ok([{ check_runs: [{ id: 1, name: "workspace-policy", status: "completed", conclusion: "success" }] }]);
    if (args.some(a => a.includes("/rules/branches/"))) return ok([[]]);
    if (args.some(a => a.endsWith("/branches/main"))) return ok({ protected: false });
    if (args.some(a => a.endsWith("/labels"))) return ok([{ name: "merge-when-green" }]);
    if (args[0] === "label" || args.includes("DELETE")) return ok("");
    if (args.includes("PUT")) {
      const sha = args.find(a => a.startsWith("sha=")).slice(4);
      assert.equal(sha, pr.headRefOid);
      assert.equal(git(remote, "rev-parse", `${sha}^`), tip());
      git(remote, "update-ref", "refs/heads/main", sha, tip());
      merges.push(sha);
      Object.assign(pr, { state: "MERGED", mergeCommit: { oid: sha } });
      return ok({ merged: true, sha });
    }
    assert.fail(`unhandled synthetic forge request: ${call}`);
  };
  return { answer, merges, clock };
}

async function observe([phase, command, read], operation) {
    const route = [phase, command, read].filter(Boolean).join("-");
    const base = path.join(root, `${route}-${operation}`);
    const repaired = phase === "repaired";
    const partial = phase === "partial";
    const batch = repaired || partial;
    mkdirSync(base);
    const seed = repo(path.join(base, "seed"));
    const remote = path.join(base, "origin.git");
    git(base, "init", "-q", "--bare", "--initial-branch=main", remote);
    const held = "desks/alice/ops/held/config.txt";
    const other = "desks/eve/ops/other/config.txt";
    const free = "desks/bob/ops/free/task.md";
    if (repaired) put(seed, ".desk/publication.json", JSON.stringify({ schema_version: 1, mode: "pull-request", required_checks: ["workspace-policy"] }));
    put(seed, held, "original\n");
    if (partial) put(seed, other, "unchanged\n");
    put(seed, free, "---\ntitle: Free\nstatus: doing\n---\n\nInitial\n");
    commit(seed, "Initial");
    git(seed, "remote", "add", "origin", remote);
    git(seed, "push", "-qu", "origin", "main");
    const desk = path.join(base, "desk");
    git(base, "clone", "-q", remote, desk);
    const hook = put(desk, ".git/hooks/pre-push", `#!/bin/sh
while read local_ref oid remote_ref remote_oid
do
  refused=0
  for file in ${held} ${partial ? other : ""}; do
    if git show "$oid:$file" | grep -q DO_NOT_PUBLISH; then
      if test "$refused" = 0; then
        printf '%s\\n' 'cit.context-guard.tree/1' "publication-guard: admission: $remote_ref: context admission refused" >&2
      fi
      printf '%s\\n' "::error::$file: synthetic hold" >&2
      refused=1
    fi
  done
  if test "$refused" = 1; then exit 1; fi
done
`);
    chmodSync(hook, 0o755);
    put(desk, held, "DO_NOT_PUBLISH\n");
    if (partial) put(desk, other, "DO_NOT_PUBLISH\n");
    put(desk, free, "---\ntitle: Free\nstatus: doing\n---\n\nFirst save\n");
    commit(desk, "Mixed held and free save");
    const forge = repaired ? localForge(remote) : null;
    const worker = { root: desk, env, debounceMs: 0, clock: { sleep: async () => {} }, fileProblem() {} };
    const status = () => readSyncStatus({ root: desk, env });
    let checkpoint = null;
    if (!repaired) {
      const first = await runPushWorker(worker);
      assert.equal(first.result, "blocked", JSON.stringify(first));
      checkpoint = status().quarantine;
      assert.deepEqual(checkpoint.paths.map(p => p.path).sort(), partial ? [held, other] : [held]);
    }
    if (phase === "after") {
      git(seed, "pull", "-q", "--ff-only");
      put(seed, held, "separate upstream edit\n");
      commit(seed, "Edit withheld path upstream");
      git(seed, "push", "-q");
    }
    const saves = batch ? 205 : 1;
    for (let i = repaired ? 2 : 1; i <= saves; i++) {
      if (repaired && i < saves) {
        git(desk, "commit", "-q", "--allow-empty", "-m", `Save ${i}`);
        continue;
      }
      put(desk, free, `---\ntitle: Free\nstatus: doing\n---\n\nEligible save ${i}\n`);
      if (partial) put(desk, `saves/${i}.txt`, `Eligible save ${i}\n`);
      if (batch && i === saves) put(desk, held, "repaired\n");
      commit(desk, `Eligible save ${i}`);
    }
    const tip = () => git(remote, "rev-parse", "main");
    const oldTip = tip();
    const local = git(desk, "rev-parse", "HEAD");
    assert.equal(Number(git(desk, "rev-list", "--count", `${checkpoint?.base_head ?? oldTip}..HEAD`)), saves);
    const at200 = repaired ? git(desk, "rev-parse", "HEAD~5") : null;
    if (repaired) assert.equal(git(desk, "show", `${at200}:${held}`), "DO_NOT_PUBLISH");
    const updates = put(remote, "updates", "");
    chmodSync(put(remote, "hooks/post-receive", "#!/bin/sh\ncat >> updates\n"), 0o755);
    const receipts = () => readFileSync(updates, "utf8").trim().split("\n").filter(Boolean);
    function unsent() {
      assert.equal(tip(), oldTip);
      assert.deepEqual(receipts(), []);
      assert.equal(git(desk, "rev-parse", "HEAD"), local);
      assert.deepEqual(status()?.quarantine ?? null, checkpoint);
      assert.equal(forge?.merges.length ?? 0, 0);
    }
    const hits = [], waits = [], targetLimits = [];
    let replayed = 0, attemptStart = 0, pushes = 0, successfulPushes = 0, matches = 0, refused200 = 0;
    const spawnGit = (file, args, opts) => {
      if (forge && (file === "gh" || args.includes("get-url"))) return forge.answer(file, args);
      assert.equal(file, "git");
      const picked = replayed - attemptStart;
      const exactRead = args.includes("-z") && args.includes(held) &&
        (read === "upstream" ? picked === 0 && args.includes(oldTip) :
         read === "base" ? picked === 0 && args.includes(checkpoint.base_head) : picked > 0);
      const target = args.includes(command) && (command === "ls-tree" ? exactRead :
        command === "commit-tree" ? args.includes(repaired ? "desk: publish repaired workspace changes" : "desk: publish reconciled workspace changes") :
        opts.env.GIT_INDEX_FILE?.includes("desk-isolate-index-") && (phase === "after") === (picked > 0));
      if (target) {
        matches++;
        targetLimits.push(opts.timeout);
        if (!(operation === "internal" && hits.length) && !(operation.startsWith("recover") && waits.length)) {
          unsent();
          assert.equal(picked, partial ? 205 : phase === "after" ? 1 : 0);
          if (repaired) assert.equal(refused200, waits.length + 1);
          const hit = { limitMs: opts.timeout, attempt: waits.length + 1, picked, pushes };
          hits.push(hit);
          if (operation.includes("reject")) {
            const result = spawnSync(file, args, { ...opts, env: { ...opts.env, GIT_DIR: path.join(base, "missing.git") } });
            assert.equal(result.status, 128);
            assert.match(String(result.stderr), /not a git repository/);
            assert.ok(!result.error);
            hit.exit = result.status;
            return result;
          }
          const result = operation.includes("zero") ? spawnSync(file, args, opts) : { status: null, stdout: "", stderr: "" };
          if (operation.includes("zero")) assert.equal(result.status, 0);
          hit.exit = result.status;
          hit.error = "ETIMEDOUT";
          return { ...result, error: timeout() };
        }
      }
      const result = spawnSync(file, args, opts);
      if (args.includes("cherry-pick") && result.status === 0) replayed++;
      if (args.includes("push")) {
        pushes++;
        if (result.status === 0) successfulPushes++;
        else if (repaired) {
          assert.ok(args.at(-1).startsWith(`${at200}:`), JSON.stringify(args));
          assert.match(String(result.stderr), /synthetic hold/);
          refused200++;
        } else assert.match(String(result.stderr), /synthetic hold/);
      }
      return result;
    };
    const direct = operation.startsWith("direct");
    const publicationClock = forge?.clock;
    const outcome = direct ? deliver({ root: desk, env, quarantine: checkpoint, spawnGit, publicationClock }) :
      await runPushWorker({ ...worker, spawnGit, publicationClock, retryRefused: true, clock: { sleep: async ms => {
        if (ms > 0 && status()?.reason === "deadline") {
          unsent();
          waits.push({ ms, reason: status().reason, checkpointRetained: repaired ? null : true, updates: receipts().length, pushes });
          attemptStart = replayed;
        }
      } } });
    const published = Number(git(remote, "rev-list", "--count", `${oldTip}..main`));
    const retained = repaired ? null : isDeepStrictEqual(status()?.quarantine, checkpoint);
    const record = { route, operation, saves, hits, waits, matches, targetLimits, replayed, pushes, successfulPushes,
      refused200, localForgeMerges: forge?.merges.length,
      refUpdates: receipts().length, published, outcome: outcome.result ?? outcome.state, reason: outcome.reason,
      message: typeof outcome.error === "string" ? outcome.error.replaceAll(install, "<install>") : undefined,
      savedReason: status()?.reason, originalCheckpointAtEnd: retained };
    assert.ok(hits.length, JSON.stringify(record));
    if (!published) {
      unsent();
      if (direct) assert.deepEqual(outcome.quarantine ?? null, checkpoint);
      assert.equal(pushes, refused200);
    } else {
      assert.equal(published, 1);
      assert.equal(git(remote, "rev-parse", "main^"), oldTip);
      assert.equal(successfulPushes, 1);
      if (repaired) {
        assert.deepEqual(forge.merges, [tip()]);
        assert.equal(receipts().length, 1);
        assert.ok(receipts()[0].startsWith(`${"0".repeat(40)} ${tip()} refs/heads/`));
        assert.equal(git(remote, "rev-parse", "main^{tree}"), git(desk, "rev-parse", `${local}^{tree}`));
      } else assert.deepEqual(receipts(), [`${oldTip} ${tip()} refs/heads/main`]);
      assert.equal(git(remote, "show", `main:${free}`), git(desk, "show", `${local}:${free}`));
      if (partial) assert.equal(git(remote, "rev-parse", "main:saves"), git(desk, "rev-parse", `${local}:saves`));
      const paths = git(remote, "diff", "--name-only", oldTip, "main").split("\n").sort();
      assert.deepEqual(paths, partial ? [held, free, ...Array.from({length: 205}, (_,i) => `saves/${i+1}.txt`)].sort() : repaired ? [held, free].sort() : [free]);
    }
    assert.equal(git(remote, "show", `main:${held}`), published && batch ? "repaired" : phase === "after" ? "separate upstream edit" : "original");
    assert.equal(git(desk, "show", `HEAD:${held}`), batch ? "repaired" : "DO_NOT_PUBLISH");
    assert.equal(readFileSync(path.join(desk, held), "utf8"), batch ? "repaired\n" : "DO_NOT_PUBLISH\n");
    if (partial) {
      assert.equal(git(remote, "show", `main:${other}`), "unchanged");
      assert.equal(git(desk, "show", `HEAD:${other}`), "DO_NOT_PUBLISH");
      assert.equal(readFileSync(path.join(desk, other), "utf8"), "DO_NOT_PUBLISH\n");
    }
    publicLine({ ...record, oldTip, finalTip: tip(), checkpointAtFault: repaired ? null : true, updatesAtFault: 0,
      eligibleContentVerified: !!published, local: batch ? partial ? "repaired + held" : "repaired" : "held",
      remote: batch && published ? partial ? "repaired + unchanged" : "repaired" : phase === "after" ? "upstream" : "original" });
}

for (const c of cases) {
  if (subset !== "all" && !subset.split(",").includes(c.filter(Boolean).join("-"))) continue;
  const ops = operations === "all" ? ["direct-timeout", "direct-reject", "direct-zero", "recover", "recover-zero", "reject", "exhaust", ...(c[1] === "commit-tree" ? ["internal"] : [])] : operations.split(",");
  for (const op of ops) await observe(c, op);
}
