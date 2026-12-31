// What check.mjs says, against the real Worker in Cloudflare's simulator, with `gh` reading the made-up repository.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startService } from "./service.js";

const CHECK = fileURLToPath(new URL("../check.mjs", import.meta.url));
const key = randomBytes(24).toString("base64url");
let service, repository, home;
before(async () => {
  service = await startService();
  repository = service.github.make("ours/check");
  home = mkdtempSync(join(tmpdir(), "open-check-"));
  const git = (...command) => execFileSync("git", ["-C", home, "-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...command], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "Start");
  git("push", "-q", repository.at, "main");
  await service.rows(`INSERT INTO accounts (id, ours, created, last, name, github) VALUES ('check', 1, '2026-12-25', '2026-12-25', 'Check', '${JSON.stringify({ installation: repository.installation, id: repository.id, name: "ours/check" })}'); INSERT INTO links VALUES ('${createHash("sha256").update(key).digest("hex")}', 'check', 'sam')`);
  mkdirSync(join(home, ".ouro"));
});
after(async () => { await service?.close(); rmSync(home, { recursive: true, force: true }); });

// `gh` is the script that stands in for GitHub's API.
function check({ link = `${service.url}/mcp/${key}`, gh = `path=\${2#*/contents/}; git -C ${repository.at} show "main:\${path%\\?ref=main}" || { echo "HTTP 404" >&2; exit 1; }` } = {}) {
  writeFileSync(join(home, ".ouro/hosted-open-check.json"), JSON.stringify({ url: link, folder: "ours/check/desks/sam" }));
  writeFileSync(join(home, "gh"), `#!/bin/sh\n${gh}\n`);
  chmodSync(join(home, "gh"), 0o755);
  return new Promise((done) => execFile(process.execPath, [CHECK], { env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}` } }, (error, said, more) => { assert.ok(!`${said}${more}`.includes(key), "it never prints the link"); done({ said, code: error?.code ?? 0 }); }));
}

test("it makes its note, and changes the same one the next time", async () => {
  for (let run = 0; run < 2; run += 1) {
    const { said, code } = await check();
    assert.match(said, /^OK .* \(\d+\.\d s\)\n$/);
    assert.equal(code, 0);
  }
  assert.deepEqual(execFileSync("git", ["-C", repository.at, "ls-tree", "-r", "--name-only", "main"]).toString().trim().split("\n"), ["desks/sam/checks/desk-check.md"]);
  assert.deepEqual(await service.rows("SELECT 1 FROM in_use WHERE kind = 'person'"), [], "a deploy doesn't wait for it");
});

test("a link that opens nothing is DOWN, and GitHub not answering this machine isn't", async () => {
  const lost = await check({ link: `${service.url}/mcp/${"x".repeat(32)}` });
  assert.match(lost.said, /^DOWN desk-not-working: connect: HTTP 404\n$/);
  assert.equal(lost.code, 1);
  const { said, code } = await check({ gh: "echo 'could not resolve host' >&2; exit 1" });
  assert.match(said, /^UNREAD not-checked: GitHub did not answer this machine\n$/);
  assert.equal(code, 78);
});
