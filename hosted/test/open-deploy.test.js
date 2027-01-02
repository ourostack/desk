import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const version = "12345678-1234-1234-1234-123456789abc";
const scripts = JSON.parse(readFileSync(new URL("../open/package.json", import.meta.url), "utf8")).scripts;

function deploy(t, fail = "", args = []) {
  const dir = mkdtempSync(join(tmpdir(), "desk-open-deploy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ["bin", "hosted/open", "hosted/infra"]) mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, "hosted/open/package.json"), JSON.stringify({ scripts }));
  copyFileSync(new URL("../open/deploy.sh", import.meta.url), join(dir, "hosted/open/deploy.sh"));
  writeFileSync(join(dir, "serving"), "old");
  writeFileSync(join(dir, "log"), "");
  const state = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const file = (name) => join(process.env.FIXTURE, name);
const log = (event) => appendFileSync(file("log"), event + "\\n");
const fail = process.env.FAIL;
`;
  writeFileSync(join(dir, "wrangler.mjs"), `${state}
const args = process.argv.slice(2);
log(args.join(" "));
switch (args.join(" ")) {
  case "versions upload":
    writeFileSync(file("saving"), "a save began during upload");
    if (fail === "upload") process.exit(1);
    if (fail !== "missing") console.log("Worker Version ID: ${version}");
    if (fail === "multiple") console.log("Worker Version ID: ${version}");
    if (fail === "malformed") console.log("Worker Version ID: not-a-version");
    break;
  case "versions deploy ${version}@100% -y":
    if (fail === "switch") process.exit(1);
    writeFileSync(file("serving"), "${version}");
    break;
  case "triggers deploy":
    if (fail === "triggers") process.exit(1);
    break;
  default:
    throw new Error("unexpected wrangler command");
}
`);
  writeFileSync(join(dir, "bin/wrangler"), '#!/usr/bin/env bash\nexec node "$FIXTURE/wrangler.mjs" "$@"\n', { mode: 0o755 });
  writeFileSync(join(dir, "hosted/infra/connected.mjs"), `${state}
log("checked: " + readFileSync(file("saving"), "utf8"));
if (fail === "busy") process.exit(75);
if (fail === "unread") process.exit(78);
`);
  writeFileSync(join(dir, "record.mjs"), `${state}
log("record " + process.argv.slice(2).join(" "));
if (fail === "record") process.exit(1);
`);
  writeFileSync(join(dir, "hosted/infra/record-live.sh"), '#!/usr/bin/env bash\nexec node "$FIXTURE/record.mjs" "$@"\n');
  const result = spawnSync("bash", ["-c", 'bin="$1"; if command -v cygpath >/dev/null; then bin=$(cygpath -u "$bin"); fi; export PATH="$bin:$PATH"; cd "$2"; npm --script-shell=bash run deploy -- "${@:3}"', "_", join(dir, "bin"), join(dir, "hosted/open"), ...args], {
    env: { ...process.env, FIXTURE: dir, FAIL: fail },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.ifError(result.error);
  return {
    status: result.status,
    stderr: result.stderr,
    serving: readFileSync(join(dir, "serving"), "utf8"),
    log: readFileSync(join(dir, "log"), "utf8").trim().split("\n").filter(Boolean),
  };
}

const uploaded = ["versions upload"];
const checked = [...uploaded, "checked: a save began during upload"];
const switched = [...checked, `versions deploy ${version}@100% -y`];
const triggered = [...switched, "triggers deploy"];
const recorded = [...triggered, "record my-ouro-bot my.ouro.bot"];

test("npm deploy uploads, checks just before switching, applies triggers and records the release", (t) => {
  const { status, stderr, serving, log } = deploy(t);
  assert.equal(status, 0, stderr);
  assert.equal(serving, version);
  assert.deepEqual(log, recorded);
});

for (const args of [["--dry-run"], ["--config", "another-worker.jsonc"]]) {
  test(`unsupported arguments (${args.join(" ")}) never upload, switch or record a release`, (t) => {
    const { status, stderr, serving, log } = deploy(t, "", args);
    assert.notEqual(status, 0);
    assert.equal(serving, "old");
    assert.deepEqual(log, []);
    assert.match(stderr, /not-deployed: .*npx wrangler versions upload --dry-run/);
  });
}

for (const fail of ["busy", "unread"]) {
  test(`a check that says ${fail} after upload leaves the serving version and triggers unchanged, without a release record`, (t) => {
    const { status, serving, log } = deploy(t, fail);
    assert.notEqual(status, 0);
    assert.equal(serving, "old");
    assert.deepEqual(log, checked);
  });
}

for (const fail of ["upload", "missing", "multiple", "malformed"]) {
  test(`a failed upload (${fail}) never checks, switches or records a release`, (t) => {
    const { status, stderr, serving, log } = deploy(t, fail);
    assert.notEqual(status, 0);
    assert.equal(serving, "old");
    assert.deepEqual(log, uploaded);
    if (fail !== "upload") assert.match(stderr, /not-switched: .*run npm run deploy again/);
  });
}

for (const [fail, expected] of [["switch", switched], ["triggers", triggered], ["record", recorded]]) {
  test(`a ${fail} failure is reported instead of a successful deployment`, (t) => {
    const { status, serving, log } = deploy(t, fail);
    assert.notEqual(status, 0);
    assert.equal(serving, fail === "switch" ? "old" : version);
    assert.deepEqual(log, expected);
  });
}
