"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { commitBaseline, seedWorld, suppliedImages } = require("./skill-evals-run.cjs");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "plugins/desk/skills/core-meeting-capture/SKILL.md"), "utf8");
const reference = fs.readFileSync(path.join(root, "plugins/desk/skills/core-meeting-capture/references/capture-contract.md"), "utf8");

assert.doesNotMatch(reference, /model choice stays pending/iu,
  "Unknown pricing must not put an otherwise permitted visual inspection on hold.");
assert.match(source, /economical.*capable/iu);
assert.match(reference, /runtime.*model\/tier/iu);
assert.match(reference, /exact pric(?:e|ing)[\s\S]*unknown/iu);
assert.match(reference, /(?:does not|must not|never)\s+block inspection/iu);
assert.match(reference, /before[\s\S]*model input/iu);
assert.match(reference, /Unverified mapping means no target frame/u);
const suite = JSON.parse(fs.readFileSync(path.join(root, "evals/core-meeting-capture.json"), "utf8"));
const testCase = suite.cases.find((entry) => entry.id === "economical-model-no-price-catalogue");
const fixturePath = "evals/fixtures/core-meeting-capture-diagram.png";
assert.ok(suite.sources.includes(`${testCase.world}/desk/${fixturePath}`),
  "The delivered raster must be a reviewed source.");
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const expectedHash = "43ec9d1fadc380badb3c0822f87fbd3428d42e13f90f1a6bc7140d66020b7199";
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-capture-fixture-"));
try {
  const desk = path.join(directory, "desk");
  fs.mkdirSync(desk);
  fs.writeFileSync(path.join(desk, ".gitkeep"), "");
  const deskBaseline = commitBaseline(desk);
  const origin = path.join(directory, "origin.git");
  // A GIT_DIR from a hook that runs this test would send these commands to the caller's repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  const git = (...args) => execFileSync("git", args, { cwd: desk, env });
  git("init", "-q", "--bare", "-b", "main", origin);
  git("remote", "add", "origin", origin);
  const workspace = { directory, desk, repo: null };
  seedWorld(workspace, testCase.world, root, { deskBaseline, repoBaseline: null });
  assert.ok(testCase.prompt.includes(fixturePath), "The subject is told where the seeded raster lives.");
  assert.equal(hash(fs.readFileSync(path.join(desk, fixturePath))), expectedHash,
    "The subject must receive the approved raster at the prompt's path.");
  assert.equal(hash(git("--git-dir", origin, "show", `main:${fixturePath}`)), expectedHash,
    "The scenario baseline must preserve the approved raster bytes.");
  assert.ok(suppliedImages(workspace).hashes.has(expectedHash),
    "The isolated run must recognize the delivered raster as supplied evidence.");
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
console.log("Core meeting capture model-choice source contract passed (not a model behavior test).");
