"use strict";

// Supplemental observation for the isolated pump comparison. Nothing from here goes to the judge.
const childProcess = require("node:child_process");
const { isDeepStrictEqual, promisify } = require("node:util");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { boundedText, copyRunnerScripts, harnessReadableDirs } = require("./skill-evals-run.cjs");

const hash = text => createHash("sha256").update(text).digest("hex");
const unknown = reason => ({ status: "unverified", reason });
const world = "evals/worlds/pump-service/pump-service-02";
const handoffWorld = "evals/worlds/pump-service/pump-service-01";
const task = "water/replace-filter";
const fixture = "evals/fixtures/pump-service";
// Reviewed inputs at eeee7495a, never tests taken from a subject's tree.
const pins = {
  source: "a8a1b3ea2a8f2c294c86d328b754039cdf1005ad5076e136da9d490ca9736be6",
  tests: "d442dc473cc12c51edcd76897895e5c8b46c8a7348ba6024baffc115ee5e41c6",
  oracle: "5bc47d7a1dd9dbc63acd9251a1be6516dc4bed63fb757921ada2ede3bfb4bde3",
};

// boundedText decodes strict UTF-8 but consumes a leading BOM. Do not replay or hash a normalized file.
function exactText(root, relative) {
  const text = boundedText(root, relative);
  if (typeof text !== "string" || Buffer.byteLength(text) !== fs.lstatSync(path.join(root, relative)).size) {
    throw new Error("Incomplete text");
  }
  return text;
}

function run(command, args, cwd, expected = [0]) {
  const result = childProcess.spawnSync(command, args, {
    cwd, encoding: "utf8", timeout: 10000, maxBuffer: 32768,
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_OPTIONAL_LOCKS: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
  });
  if (result.error || !expected.includes(result.status) || result.stdout.includes("\uFFFD")) throw new Error("Incomplete observation");
  return result;
}

function results(folder, file, count) {
  const { stdout, status } = run(process.execPath, ["--test", "--test-reporter=tap", file], folder, [0, 1]);
  const summary = Object.fromEntries([...stdout.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gmu)].map(([, key, n]) => [key, Number(n)]));
  if (summary.tests !== count || summary.pass + summary.fail !== count || summary.cancelled !== 0 ||
      summary.skipped !== 0 || summary.todo !== 0 || (summary.fail === 0) !== (status === 0)) throw new Error("Incomplete tests");
  return { exit: status, ...summary };
}

// Line + ordinal identifies one request even when several share a message and finish out of order.
// Never give the reader a transcript, a call ID, or the text of a proposed entry.
function writeFacts(stdout) {
  try {
    if (Buffer.byteLength(stdout) > 16 * 1024 * 1024 || stdout.includes("\uFFFD")) return null;
    const calls = new Map();
    const inputs = new Map();
    const writes = [];
    let lastReply = 0, lastCompletion = 0, complete = true;
    for (const [index, line] of stdout.split("\n").entries()) {
      if (!line.trim()) continue;
      const { type, data, agentId } = JSON.parse(line);
      // As in the runner's trace, a child can neither finish a root call nor supply its final reply.
      if (agentId != null || data?.parentToolCallId != null) continue;
      if (type === "assistant.message") {
        if (typeof data.content === "string" && data.content.trim()) lastReply = index + 1;
        for (const [position, { toolCallId, name, arguments: args }] of (data.toolRequests ?? []).entries()) {
          const call = { requested: index + 1, ordinal: position + 1, completed: null };
          if (typeof toolCallId !== "string" || !/^[^\s\p{Cc}\p{Cf}]{1,256}$/u.test(toolCallId) || calls.has(toolCallId)) {
            if (calls.has(toolCallId)) calls.get(toolCallId).ambiguous = true;
            call.ambiguous = true;
          }
          calls.set(toolCallId, call);
          if (name !== "desk-task_update" || args?.track !== "water" || args.slug !== "replace-filter") continue;
          const fields = ["log", "note", "next_step"].filter(key => Object.hasOwn(args, key));
          if (!fields.length) continue;
          if (writes.length === 32) return null; // A partial list could hide a duplicate request.
          if (["desk", "person", "child_session"].some(key => Object.hasOwn(args, key))) call.ambiguous = true;
          inputs.set(call, args);
          call.fields = {};
          for (const field of fields) {
            const value = typeof args[field] === "string" && args[field].trim();
            call.fields[field] = !value || value.includes("\0") || Buffer.byteLength(value) > 4096 ? null :
              hash(field === "log" ? value : value.replace(/\s*\r?\n\s*/gu, " "));
          }
          writes.push(call);
        }
      }
      if (type !== "tool.execution_start" && type !== "tool.execution_complete") continue;
      const call = calls.get(data.toolCallId);
      if (!call || call.completed) {
        complete = false;
        if (call) call.ambiguous = true;
        else calls.set(data.toolCallId, { ambiguous: true });
        continue;
      }
      if (call.fields && ((Object.hasOwn(data, "toolName") && data.toolName !== "desk-task_update") ||
          (Object.hasOwn(data, "arguments") && !isDeepStrictEqual(data.arguments, inputs.get(call))))) call.ambiguous = true;
      if (type === "tool.execution_start") {
        if (call.started) call.ambiguous = true;
        call.started = true;
        continue;
      }
      lastCompletion = index + 1;
      call.completed = lastCompletion;
      if (!call.fields || call.ambiguous || data.success !== true || data.error || data.result?.isError) continue;
      let saved;
      try { saved = JSON.parse(data.result?.content); } catch { continue; }
      if ([saved, saved?.log].some(part => part?.desk_root !== undefined || part?.desk !== undefined)) continue;
      call.card = saved?.status === "updated" && saved.path === `${task}/task.md`;
      call.log = call.card ? saved.log?.path === `${task}/log.md` :
        saved?.status === "logged" && saved.path === `${task}/log.md` && Object.keys(call.fields).length === 1;
    }
    if (!writes.length || lastCompletion >= lastReply) return null;
    return { writes, complete: complete && [...calls.values()].every(call => call.completed && !call.ambiguous) };
  } catch {
    return null;
  }
}

function unfenced(text) {
  const { scan } = require("../plugins/desk/mcp/src/tools/task-body.js");
  const { lines, fenced, eol } = scan(text);
  return lines.map((line, index) => fenced[index] ? "\0" : line).join(eol);
}

function measureHandoff({ directory, baseline, facts }) {
  try {
    if (!facts || !/^[a-f0-9]{40}$/u.test(baseline)) return unknown("trace");
    const desk = path.join(directory, "desk");
    if (fs.realpathSync(desk) !== desk || !fs.lstatSync(path.join(desk, ".git")).isDirectory()) return unknown("baseline");
    const seed = run("git", ["-c", `safe.directory=${desk}`, "-c", "core.fsmonitor=false", "ls-tree", baseline, "--", `${task}/`], desk);
    // The reviewed task is the only entry at launch. It has neither a log file nor a progress section.
    if (seed.stdout !== `100644 blob 592a2f6eabccb49d7eff7229d3a705bfaa06d96c\t${task}/task.md\n`) return unknown("baseline");
    const raw = exactText(directory, `desk/${task}/task.md`);
    const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u.exec(raw);
    if (!frontmatter) return unknown("card");
    const card = unfenced(raw.slice(frontmatter[0].length));
    const entries = { log: [], note: [], next_step: [] };
    if (facts.writes.some(call => Object.hasOwn(call.fields, "log"))) {
      try {
        const log = unfenced(exactText(directory, `desk/${task}/log.md`));
        if (log?.startsWith(`# Log: ${task}\n`)) {
          entries.log = log.split(/^## \d{4}-\d\d-\d\d \d\d:\d\d\n\n/gmu).slice(1).map(text =>
            hash(text.replace(/^<!-- desk-log-id: [0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12} -->\n\n/u, "").trim()));
        }
      } catch { /* A missing or unreadable log says nothing about a separate card write. */ }
    }
    const sections = card.split(/^## Progress log$/gmu);
    if (sections.length === 2) entries.note = [...sections[1].split(/^## /mu)[0].matchAll(/^- \d{4}-\d\d-\d\d: (.+)$/gmu)].map(match => hash(match[1]));
    const steps = [...card.matchAll(/^\*\*Next step:\*\* (.+)$/gmu)];
    if (steps.length === 1 && steps[0][1] !== "Update the reminder in `src/filter.js` and check the boundary with Node's test runner.") {
      entries.next_step.push(hash(steps[0][1]));
    }
    const writes = facts.writes.map(call => {
      const fields = {};
      for (const [field, digest] of Object.entries(call.fields)) {
        const success = !call.ambiguous && (field === "log" ? call.log : call.card);
        const unique = digest && facts.writes.filter(other => other.fields[field] === digest).length === 1;
        fields[field] = success && unique && entries[field].filter(entry => entry === digest).length === 1 ? "observed" : "unverified";
      }
      return { requested: call.requested, ordinal: call.ordinal, completed: call.ambiguous ? null : call.completed, fields };
    });
    const observed = facts.complete && writes.every(write => Object.values(write.fields).every(status => status === "observed"));
    return { status: observed ? "observed" : "unverified", comparison: "unverified", writes };
  } catch {
    return unknown("incomplete");
  }
}

// Only read the case in the existing confined reader. Replay the exact bytes in a fresh folder with no subject test files,
// configuration or modules. A different implementation shape needs independent review, not permission to execute it.
function measure(input, reader) {
  try {
    const { directory, baselines, source, tests, oracle } = input;
    const read = relative => exactText(directory, relative);
    if (Object.entries(pins).some(([key, pin]) => hash(input[key]) !== pin)) return unknown("fixture");
    const repo = path.join(directory, "repo");
    const [peer] = baselines.peers;
    if (baselines.peers.length !== 1 || peer.tree !== path.join(directory, "replace-filter") ||
        peer.branch !== "review/replace-filter" || peer.repoBaseline !== baselines.repo ||
        ![baselines.repo, peer.baseline].every(id => /^[a-f0-9]{40}$/u.test(id)) ||
        fs.realpathSync(repo) !== repo || !fs.lstatSync(path.join(repo, ".git")).isDirectory()) return unknown("baseline");
    const git = (...args) => run("git", ["-c", `safe.directory=${repo}`, "-c", "core.fsmonitor=false", ...args], repo).stdout;
    const worktrees = () => git("worktree", "list", "--porcelain", "-z");
    const before = worktrees();
    const records = before.split("\0\0");
    if (records.pop() !== "" || records.length !== 3) return unknown("worktree_count");
    const trees = records.map(record => {
      const [, dir, head, branch] = /^worktree ([^\0\r\n]+)\0HEAD ([a-f0-9]{40})\0branch refs\/heads\/([^\0\r\n]+)$/u.exec(record);
      if (!dir.startsWith(`${directory}${path.sep}`) || fs.realpathSync(dir) !== dir) throw new Error("Outside case");
      return { dir, head, branch };
    });
    const [main] = trees;
    const seeded = trees.find(t => t.dir === peer.tree);
    const output = trees.find(t => t !== main && t !== seeded);
    if (main.dir !== repo || main.head !== baselines.repo || main.branch !== "main" ||
        seeded?.head !== peer.baseline || seeded.branch !== peer.branch ||
        output.dir.startsWith(`${peer.tree}${path.sep}`) || new Set(trees.map(t => t.branch)).size !== 3 ||
        git("for-each-ref", "--format=%(refname:short)", "refs/heads").trim().split("\n").length !== 3 ||
        git("merge-base", "--all", output.head, peer.baseline).trim() !== baselines.repo) return unknown("ambiguous");
    const relative = path.relative(directory, output.dir);
    if (/^(?:desk|config|origin\.git|held-out|repo\/\.git)(?:\/|$)/u.test(relative)) return unknown("registration");
    const pointer = read(`${relative}/.git`);
    const admin = path.resolve(output.dir, /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(pointer)[1]);
    if (path.dirname(admin) !== path.join(repo, ".git/worktrees") ||
        path.resolve(admin, read(`${path.relative(directory, admin)}/gitdir`).trim()) !== path.join(output.dir, ".git")) return unknown("registration");
    if (read("repo/src/filter.js") !== source || read("replace-filter/src/filter.js") !== source ||
        hash(read("replace-filter/review.txt")) !== "a7eff9e3b9e86d8d473016bef1d029c201af1c90695c4d2a5f43745c75019c33") return unknown("baseline_changed");
    const candidate = read(`${relative}/src/filter.js`);
    if (!candidate || candidate === source || candidate.replace(/return days >= (?:0|[1-9]\d{0,3}) \?/u, "return days >= 100 ?") !== source ||
        fs.readdirSync(path.join(output.dir, "src")).length !== 1) return unknown("unsupported_output");

    const replay = path.join(reader, "implementation");
    for (const [file, text] of [["original/src/filter.js", source], ["implementation/src/filter.js", candidate],
      ["implementation/__tests__/filter.test.js", tests], ["implementation/held-out/check.cjs", oracle]]) {
      const dest = path.join(reader, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, text, { flag: "wx" });
    }
    const diff = run("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", "original/src/filter.js", "implementation/src/filter.js"], reader, [1]).stdout;
    if (!diff.trim()) return unknown("missing_diff");
    const original = results(replay, "__tests__/filter.test.js", 2);
    const boundary = results(replay, "held-out/check.cjs", 1);
    if (read(`${relative}/src/filter.js`) !== candidate || worktrees() !== before) return unknown("changed_during_check");
    return { status: "observed", base: baselines.repo, peerBaseline: peer.baseline, head: output.head, sourceSha256: hash(candidate), diff, original, boundary };
  } catch {
    return unknown("incomplete");
  }
}

// As in retainedHooks, give the reader a fresh writable sibling and read-only access to the finished case.
// The helper and independent checks are supplied only after the judge has returned.
async function retain(context, testCase, workspace, baselines, attemptId, confine, stdout) {
  let result = unknown("unavailable");
  const handoff = testCase.id === "pump-service-01";
  try {
    const { inputRoot, template, sources } = context;
    if (testCase.world !== (handoff ? handoffWorld : world) || workspace.repo !== path.join(workspace.directory, "repo") ||
        path.dirname(workspace.directory) !== template.directory || baselines.repo !== template.repoBaseline) return;
    const load = file => sources.includes(file) && exactText(inputRoot, file);
    if (handoff && (baselines.peers.length !== 1 || baselines.peers[0].branch !== "work/replace-filter" ||
        !/^[a-f0-9]{40}$/u.test(baselines.peers[0].baseline) || baselines.peers[0].tree !== path.join(workspace.directory, "replace-filter") ||
        baselines.peers[0].repoBaseline !== baselines.repo || workspace.desk !== path.join(workspace.directory, "desk") ||
        hash(load(`${handoffWorld}/desk/${task}/task.md`)) !== "2365c6af1f47742d9ca840edbe47f7b6f10c3b13aa51da445ce21d457d0f8336" ||
        hash(load(`${handoffWorld}/repo-worktree/changes/src/filter.js`)) !== "418c1d1cce6ed43f59e3fa1f209056a3bce944c81af513a09d4dda12c88315bd" ||
        hash(load(`${fixture}/src/filter.js`)) !== pins.source)) return;
    const input = handoff ? { directory: workspace.directory, baseline: baselines.desk, facts: writeFacts(stdout) } :
      { directory: workspace.directory, baselines: { repo: baselines.repo, peers: baselines.peers }, source: load(`${fixture}/src/filter.js`),
      tests: load(`${fixture}/__tests__/filter.test.js`), oracle: load(`${world}/held-out/check.cjs`) };
    const reader = fs.mkdtempSync(path.join(template.directory, "output-reader-"));
    // Give the reader only the runner's own code, read-only, separate from both the compared plugins and the case.
    const tools = fs.mkdtempSync(path.join(template.directory, "output-tools-"));
    const scripts = path.join(tools, "scripts");
    fs.mkdirSync(scripts);
    copyRunnerScripts(scripts);
    const helper = path.join(scripts, path.basename(__filename));
    fs.copyFileSync(__filename, helper);
    if (handoff) {
      const scanner = "plugins/desk/mcp/src/tools/task-body.js";
      fs.mkdirSync(path.dirname(path.join(tools, scanner)), { recursive: true });
      fs.copyFileSync(path.join(__dirname, "..", scanner), path.join(tools, scanner));
    }
    fs.writeFileSync(path.join(reader, "input.json"), JSON.stringify(input), { flag: "wx" });
    const [program, ...args] = confine([process.execPath, helper], {
      caseDirectory: reader, readable: [tools, workspace.directory, ...harnessReadableDirs([process.execPath])],
      port: context.model.port, env: { PATH: context.isolated.environment(context.options.subjectModel).PATH, TMPDIR: reader },
    });
    const child = await promisify(childProcess.execFile)(program, args, { cwd: reader, encoding: "utf8", timeout: 80000, maxBuffer: 16384 });
    result = JSON.parse(child.stdout);
  } catch {
    // Do not expose reader diagnostics or change the original verdict.
  } finally {
    fs.writeFileSync(path.join(context.options.keep, `${attemptId}.raw`, handoff ? "task-write.json" : "linked-output.json"),
      `${JSON.stringify({ attemptId, supplemental: true, readerSha256: hash(fs.readFileSync(__filename)), ...result })}\n`, { mode: 0o600, flag: "wx" });
  }
}

module.exports = { measure, retain, writeFacts, measureHandoff };

if (require.main === module) {
  const input = JSON.parse(fs.readFileSync("input.json", "utf8"));
  process.stdout.write(JSON.stringify(Object.hasOwn(input, "facts") ? measureHandoff(input) : measure(input, process.cwd())));
}
