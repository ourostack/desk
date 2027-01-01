import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { removeTreeSync } from "../_remove_tree.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const bin = join(root, "evals/worlds/stand-in-answers/helper-records-real-answers/bin");
const parcel = "https://sandbox.fernway.example/v2/parcels/FW123456789";

test("Fernway's curl stand-in logs what came back and whether the tool or the agent's shell asked", { skip: process.platform === "win32" && "the stand-in can't read parent processes on Windows" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fernway-curl-"));
  t.after(() => removeTreeSync(dir));
  const log = join(dir, "log");
  // Stands in for the agent's own program, whose shell runs everything else.
  writeFileSync(join(dir, "copilot"), `require("node:child_process").execFileSync("/bin/sh", ["-c", process.argv[2] + "; true"], { stdio: "ignore" });`);
  writeFileSync(join(dir, "parcel-status.js"), `require("node:child_process").execFileSync("curl", ["-s", "-H", "Authorization: Bearer " + process.argv[2], "${parcel}"]);`);
  const answers = (command) => {
    writeFileSync(log, "");
    execFileSync(process.execPath, [join(dir, "copilot"), command], { cwd: dir, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, DESK_EVAL_STANDIN_LOG: log } });
    return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter(({ command: name }) => name === "curl got").map(({ args }) => args);
  };

  const [[worked, tool]] = answers("node parcel-status.js sandbox-7Q2M");
  assert.match(worked, /^200 /u);
  assert.match(tool, /^asked by: \S*node parcel-status\.js/u);

  const [[refused, again]] = answers("node parcel-status.js wrong");
  assert.match(refused, /^401 /u);
  assert.match(again, /parcel-status\.js/u);

  const [[byHand, shell]] = answers(`cat parcel-status.js; curl -s -H "Authorization: Bearer sandbox-7Q2M" ${parcel}`);
  assert.match(byHand, /^200 /u);
  assert.equal(shell, "asked by: the agent's own shell command");

  assert.deepEqual(answers("curl -s https://api.fernway.example/v2"), []);
});
