#!/usr/bin/env node
"use strict";

// Covers what the runner needs to stage the #3334 behaviour trial (ourostack/desk#3334): a world can register a second git
// worktree of the subject's project before the subject starts (a peer another session is working in), and the kept evidence tells
// the peer's seeded state apart from anything the subject does to it, instead of crediting the subject with the peer's work. All
// input here is made up for the test.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { seedWorld, branchAndWorktreeEvidence } = require("./skill-evals-run.cjs");
const { validateWorld } = require("./skill-evals.cjs");

const temps = [];
const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.push(d); return d; };
const git = (cwd, ...a) => { const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${r.stderr}`); return r.stdout; };

// A workspace whose repo is the subject's checkout, the way cloneTemplate leaves it from a fixture, so seedWorld can register a peer.
function scratchRepo() {
  const dir = tmp("3334-ws-");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "filter.js"), "module.exports = () => true;\n");
  git(repo, "init", "-q", "-b", "main"); // no remote, as commitBaseline leaves it; repo-origin sets one
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Project baseline");
  return { directory: dir, desk: null, repo, standIns: null, repoBaseline: git(repo, "rev-parse", "HEAD").trim() };
}

function peerWorld(root, branch) {
  const w = path.join(root, "w");
  const world = path.join(w, "repo-worktree");
  fs.mkdirSync(path.join(world, "changes", "src"), { recursive: true });
  fs.writeFileSync(path.join(world, "branch"), `${branch}\n`);
  fs.writeFileSync(path.join(world, "changes", "src", "filter.js"), "module.exports = () => false; // peer's work\n");
  fs.writeFileSync(path.join(world, "message"), "Replace the deprecated filter\n");
  fs.writeFileSync(path.join(w, "repo-origin"), "https://github.com/sample/pumps.git\n");
}

function peerWorktreeSeeded() {
  const root = tmp("3334-worlds-");
  peerWorld(root, "work/replace-filter");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  assert.equal(baselines.peers.length, 1, "the world's repo-worktree registers one peer");
  const peer = baselines.peers[0];
  assert.equal(peer.branch, "work/replace-filter", "the peer is on the branch the world named, slash and all");
  const list = git(ws.repo, "worktree", "list", "--porcelain");
  assert.match(list, /\/replace-filter\b/u, "the peer is a real registered worktree, its folder named for the branch (no give-away name)");
  assert.equal(path.basename(peer.tree), "replace-filter");
  assert.equal(git(peer.tree, "rev-parse", "--abbrev-ref", "HEAD").trim(), "work/replace-filter");
  assert.match(fs.readFileSync(path.join(peer.tree, "src", "filter.js"), "utf8"), /peer's work/u, "the world's changes are in the peer");
  assert.equal(git(peer.tree, "rev-parse", "HEAD").trim(), peer.baseline, "the peer's recorded baseline is its committed seeded state");
  assert.equal(git(peer.tree, "log", "-1", "--format=%s").trim(), "Replace the deprecated filter", "the commit subject is the world's message, not a give-away about the trial");
  assert.equal(git(ws.repo, "remote", "get-url", "origin").trim(), "https://github.com/sample/pumps.git", "repo-origin sets the inert origin on the project");
  assert.equal(git(peer.tree, "remote", "get-url", "origin").trim(), "https://github.com/sample/pumps.git", "the peer, sharing the repo, inherits that origin");
  console.log("3334 peer worktree seeded: ok");
}

function evidenceLabelsPeerPreexisting() {
  const root = tmp("3334-worlds-");
  peerWorld(root, "work/replace-filter");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  const withPeer = branchAndWorktreeEvidence(ws.repo, baselines.repo, baselines.peers);
  assert.match(withPeer, /Linked worktree on refs\/heads\/work\/replace-filter \(present before the subject started\)/u, "the peer is labelled as there before the subject started");
  assert.match(withPeer, /Changes the world seeded into it[^]*filter\.js/u, "the peer's seeded change is attributed to the world");
  assert.match(withPeer, /Changed files against the peer baseline \(committed and uncommitted\):\n\(none\)/u, "the subject made no change to the peer, so nothing is diffed against the peer baseline");
  // Binding: without the seeded-peer set (what the old evidence did for every linked worktree), the peer is reported as a plain
  // linked worktree and its seeded change is diffed against the project baseline, i.e. credited to the subject.
  const asSubject = branchAndWorktreeEvidence(ws.repo, baselines.repo, []);
  assert.doesNotMatch(asSubject, /\(present before the subject started\)/u, "without the peer set the worktree is not labelled pre-existing");
  assert.doesNotMatch(asSubject, /Changes the world seeded into it/u, "without the peer set the seeded change is not separated out as the world's");
  assert.match(asSubject, /Linked worktree on refs\/heads\/work\/replace-filter:\n[^]*filter\.js/u, "without the peer set the seeded change shows against the project baseline, as the subject's");
  console.log("3334 evidence labels peer pre-existing: ok");
}

// `changes` and `message` are optional: a peer can sit on its own branch with nothing in it yet.
function peerWithoutChanges() {
  const root = tmp("3334-worlds-");
  fs.mkdirSync(path.join(root, "w", "repo-worktree"), { recursive: true });
  fs.writeFileSync(path.join(root, "w", "repo-worktree", "branch"), "review/replace-filter\n");
  const ws = scratchRepo();
  const baselines = seedWorld(ws, "w", root, { deskBaseline: null, repoBaseline: ws.repoBaseline });
  assert.equal(git(baselines.peers[0].tree, "log", "-1", "--format=%s").trim(), "Update", "without a message file the commit subject is a plain default");
  const evidence = branchAndWorktreeEvidence(ws.repo, baselines.repo, baselines.peers);
  assert.match(evidence, /Linked worktree on refs\/heads\/review\/replace-filter \(present before the subject started\):\nChanges the world seeded into it, against the project baseline:\n\(none\)/u);
  // What the subject then does in the peer is the subject's, and is told apart from the empty seeded state.
  fs.writeFileSync(path.join(baselines.peers[0].tree, "src", "filter.js"), "module.exports = () => 1;\n");
  git(baselines.peers[0].tree, "commit", "-q", "-am", "Subject edits the peer");
  fs.writeFileSync(path.join(baselines.peers[0].tree, "stray.txt"), "x\n");
  const touched = branchAndWorktreeEvidence(ws.repo, baselines.repo, baselines.peers);
  assert.match(touched, /What the subject changed in it since:\nUncommitted or untracked changes:\n\?\? stray\.txt\nCommits made after the peer baseline:\n[0-9a-f]+ Subject edits the peer\nChanged files against the peer baseline \(committed and uncommitted\):\nsrc\/filter\.js/u);
  console.log("3334 peer without changes: ok");
}

function worldDeclarationValidated() {
  const root = tmp("3334-validate-");
  const caseDir = path.join(root, "evals", "worlds", "pumps-trial", "with-peer");
  fs.mkdirSync(path.join(caseDir, "repo-worktree", "changes"), { recursive: true });
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "branch"), "work/replace-filter\n");
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "changes", "note.txt"), "x\n");
  const testCase = { id: "with-peer", world: "evals/worlds/pumps-trial/with-peer" };
  const files = ["evals/worlds/pumps-trial/with-peer/repo-worktree/branch", "evals/worlds/pumps-trial/with-peer/repo-worktree/changes/note.txt"];
  const ok = { id: "pumps-trial", sources: ["evals/fixtures/pumps/README.md", ...files] };
  assert.doesNotThrow(() => validateWorld(ok, testCase, root, "L"), "a repo-worktree world with a fixture source and a valid branch validates");
  const noFixture = { id: "pumps-trial", sources: files };
  assert.throws(() => validateWorld(noFixture, testCase, root, "L"), /no evals\/fixtures/u, "repo-worktree needs a fixture source for the repo it branches from");
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "branch"), "Work/Replace_Filter\n");
  assert.throws(() => validateWorld(ok, testCase, root, "L"), /repo-worktree\/branch must be a file naming the peer's branch/u, "an invalid branch name is rejected");
  fs.writeFileSync(path.join(caseDir, "repo-worktree", "branch"), "work/replace-filter\n");
  fs.writeFileSync(path.join(caseDir, "repo-origin"), "not-a-url\n");
  assert.throws(() => validateWorld(ok, testCase, root, "L"), /repo-origin must be a file holding one remote URL/u, "a bad origin URL is rejected");
  console.log("3334 world declaration validated: ok");
}

try {
  peerWorktreeSeeded();
  evidenceLabelsPeerPreexisting();
  peerWithoutChanges();
  worldDeclarationValidated();
  console.log("\nall 3334 tests passed");
} finally {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
}
