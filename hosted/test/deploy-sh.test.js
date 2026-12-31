// deploy.sh, run with fakes for wrangler, npm, curl and node on PATH: whichever step fails, both Workers end on the versions they ran before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../cloudflare/deploy.sh", import.meta.url));

// The files `hooks` and `desk` name the version each Worker serves: "old", or the commit being deployed. FAIL names what goes wrong.
const FAKES = {
  npx: `worker=desk; case "$*" in *hooks.jsonc*) worker=hooks;; esac
case "$*" in
  *"deployments status"*) echo "{\\"versions\\":[{\\"version_id\\":\\"$(cat "$STATE/$worker")\\",\\"percentage\\":100}]}";;
  *"versions upload"*) [ "$FAIL" = "upload $worker" ] && exit 1; echo "Worker Version ID: new";;
  *"versions deploy"*) case "$*" in *new@*) [ "$FAIL" = "deploy $worker" ] && exit 1; if [ "$FAIL" = dropped ] && [ ! -e "$STATE/dropped" ]; then echo > "$STATE/dropped"; exit 1; fi; echo new > "$STATE/$worker";; *) exit 1;; esac;;
  *"rollback old"*) [ "$FAIL" = stuck ] && exit 1; echo old > "$STATE/$worker"; echo "restored $worker" >> "$STATE/log";;
esac`,
  // At "own", the version from before has a check of its own that knows how long a call may take.
  git: `case "$*" in "show old:"*) [ "$FAIL" = own ] && echo "// the old check, with DESK_CHECK_CALL_MS"; exit;; esac
PATH="\${PATH#*:}" exec git "$@"`,
  npm: "exit 0",
  gh: `case "$*" in *statuses*) echo recorded >> "$STATE/log";; *) cat > /dev/null; [ "$FAIL" = record ] && exit 1; echo 7;; esac`,
  // The gateway's signing key is made inside its background job, so a health check that answers at once stops the job while it is still
  // bash, before it becomes node, and bash runs the deploy's EXIT trap in it. Taking a moment here makes that happen every time.
  openssl: `[ "$FAIL" = gateway ] || command -p sleep 0.5; echo 00`,
  sleep: "exit 0",
  curl: `for url; do :; done
# Like a real gateway, it answers only once it runs: deploy.sh kills it after the answer, and a shell killed before it becomes node cleans up the build.
case "$url" in *127.0.0.1*) until [ -e "$STATE/started" ]; do :; done; [ "$FAIL" = gateway ] || printf 'ok\\n'; exit 0;; *hooks*) worker=hooks;; *) worker=desk;; esac
runs=$(cat "$STATE/$worker"); case "$url" in *crew*) [ "$FAIL" = address ] && runs=old;; esac
[ "$runs" = new ] && runs=$(git rev-parse HEAD)
printf 'x-desk-version: %s\\r\\n' "$runs"`,
  node: `case "$*" in
  *src/main.js*) echo > "$STATE/started";;
  *save-check.mjs*"--version old"*) grep -q "the old check" "$1" && echo "with its own check" >> "$STATE/log"; echo "checked old, $DESK_CHECK_CALL_MS ms a call" >> "$STATE/log"; case "$FAIL" in both) exit 1;; silent) exit 78;; esac;;
  *connected.mjs*) echo asked >> "$STATE/log"; case "$FAIL" in connected) exit 75;; leaves) [ "$(grep -c asked "$STATE/log")" -ge 3 ] || exit 75;; esac;;
  *save-check.mjs*) echo "checked new" >> "$STATE/log"; case "$FAIL" in check|own|both|stuck) exit 1;; silent) exit 78;; busy) [ "$(grep -c "checked new" "$STATE/log")" = 3 ] || exit 75;; esac;;
esac`,
};

function deploy(t, fail = "", env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "desk-deploy-sh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["bin", "state", ".ouro"]) mkdirSync(join(dir, name));
  for (const [name, body] of Object.entries(FAKES)) writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  for (const name of ["probe-hosted-check.json", "hosted-check-crew.json"]) writeFileSync(join(dir, ".ouro", name), "{}");
  for (const [name, text] of [["hooks", "old\n"], ["desk", "old\n"], ["log", ""]]) writeFileSync(join(dir, "state", name), text);
  const result = spawnSync("bash", [script], { env: { ...env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, STATE: join(dir, "state"), FAIL: fail }, encoding: "utf8" });
  const read = (name) => readFileSync(join(dir, "state", name), "utf8").trim();
  return { status: result.status, stderr: result.stderr, hooks: read("hooks"), desk: read("desk"), log: read("log").split("\n").filter(Boolean) };
}

test("a version that passes its check stays", (t) => {
  const { status, stderr, hooks, desk, log } = deploy(t);
  assert.equal(status, 0, stderr);
  assert.deepEqual({ hooks, desk, log }, { hooks: "new", desk: "new", log: ["checked new", "recorded"] });
});

test("a connection dropped while switching is tried again", (t) => {
  const { status, stderr, hooks, desk } = deploy(t, "dropped");
  assert.deepEqual({ status, hooks, desk }, { status: 0, hooks: "new", desk: "new" }, stderr);
});

test("a record GitHub refuses leaves the checked version live, and says how to make it", (t) => {
  const { status, stderr, desk, log } = deploy(t, "record");
  assert.deepEqual({ status, desk, log }, { status: 0, desk: "new", log: ["checked new"] });
  assert.match(stderr, /^not-recorded: run hosted\/infra\/record-live\.sh/m);
});

test("a check that finds no room is asked again, and proves nothing until it answers", (t) => {
  const { status, desk, log } = deploy(t, "busy");
  assert.deepEqual({ status, desk, log }, { status: 0, desk: "new", log: ["checked new", "checked new", "checked new", "recorded"] });
});

for (const [fail, says, log] of [
  ["gateway", "gateway-did-not-start", []],
  ["upload hooks", "nothing-went-live", []],
  ["upload desk", "rolled-back:", ["restored hooks", "checked old, 180000 ms a call"]],
  ["deploy desk", "rolled-back:", ["restored hooks", "checked old, 180000 ms a call"]],
  ["address", "rolled-back:", ["restored desk", "restored hooks", "checked old, 180000 ms a call"]],
  ["check", "rolled-back:", ["checked new", "restored desk", "restored hooks", "checked old, 180000 ms a call"]],
  ["own", "rolled-back:", ["checked new", "restored desk", "restored hooks", "with its own check", "checked old, 180000 ms a call"]],
  ["silent", "rolled-back-unchecked:", ["checked new", "restored desk", "restored hooks", "checked old, 180000 ms a call"]],
  ["both", "rolled-back-and-down:", ["checked new", "restored desk", "restored hooks", "checked old, 180000 ms a call"]],
]) {
  test(`when it fails at "${fail}", both Workers run what they ran before`, (t) => {
    const result = deploy(t, fail);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`^${says}`, "m"));
    assert.deepEqual({ hooks: result.hooks, desk: result.desk, log: result.log }, { hooks: "old", desk: "old", log });
  });
}

test("a rollback Cloudflare refuses names both versions to put back", (t) => {
  const { status, stderr } = deploy(t, "stuck");
  assert.equal(status, 1);
  assert.match(stderr, /not-rolled-back: .*put back old \(desk\) and old \(hooks\)/);
});

test("each Worker changes only once nobody is connected", (t) => {
  const { status, stderr, desk, log } = deploy(t, "leaves", { CLOUDFLARE_LOGS_TOKEN: "made-up" });
  assert.equal(status, 0, stderr);
  assert.deepEqual({ desk, log }, { desk: "new", log: ["asked", "asked", "asked", "asked", "checked new", "recorded"] });
});

test("someone who stays connected keeps the version they use", (t) => {
  const { status, stderr, hooks, desk } = deploy(t, "connected", { CLOUDFLARE_LOGS_TOKEN: "made-up" });
  assert.deepEqual({ status, hooks, desk }, { status: 1, hooks: "old", desk: "old" });
  assert.match(stderr, /^someone-is-connected: /m);
  assert.match(stderr, /^nothing-went-live/m);
});
