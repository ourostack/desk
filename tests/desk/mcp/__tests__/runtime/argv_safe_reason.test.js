// argvSafeReason (fix round, spec.md §1 Part 5): the one shared narrowing
// every failure-contract caller runs its raw text through before it becomes
// an argument on the detached filer's own command line, which `ps` shows to
// every account on the machine. This lives in its own module, not
// util/redact.js, because redact.js is loaded on the session-start path from
// a minimal, hand-copied subset of this plugin that does not include the
// rest of factory/ (see startup_direction.test.js's Agency-session test);
// argvSafeReason's own factory/desk-problem-template.js dependency would
// have broken that path even though nothing on it ever calls argvSafeReason.
import { test } from "node:test"
import { strict as assert } from "node:assert"
import { argvSafeReason, redactMachineText, scrubGitFailureDetail, scrubPublicGitText } from "../../../../../plugins/desk/mcp/src/runtime/argv-safe-reason.js"
import { isGeneric } from "../../../../../plugins/desk/mcp/src/factory/kaizen-file.js"
import { deskProblemCard } from "../../../../../plugins/desk/mcp/src/factory/desk-problem-template.js"

test("argvSafeReason strips a real-shaped desk task path", () => {
  const safe = argvSafeReason("engineering/fix-thing/2026-09-28-cover-reset/planning.md unexpectedly staged")
  assert.doesNotMatch(safe, /fix-thing/u)
  assert.doesNotMatch(safe, /cover-reset/u)
})

test("argvSafeReason strips an absolute machine path", () => {
  for (const text of [
    "boom: failed to read /Users/ari/personal-desk/track/task/notes.md",
    "boom: failed to read /home/ari/project/notes.md",
    "~/secret-project/notes.txt was staged unexpectedly",
    "C:\\Users\\ari\\project\\file.txt could not be read",
  ]) {
    const safe = argvSafeReason(text)
    assert.doesNotMatch(safe, /\/Users\//u, text)
    assert.doesNotMatch(safe, /\/home\//u, text)
    assert.doesNotMatch(safe, /~[\\/]/u, text)
    assert.doesNotMatch(safe, /[A-Za-z]:\\/u, text)
  }
})

test("argvSafeReason strips a token-like string", () => {
  const safe = argvSafeReason("token leak ghp_1234567890abcdef1234567890abcdef1234 in the output")
  assert.doesNotMatch(safe, /ghp_1234567890abcdef1234567890abcdef1234/u)
})

test("argvSafeReason collapses to one line and caps the length", () => {
  assert.doesNotMatch(argvSafeReason("first line\nsecond line\nthird line"), /\n/u)
  const long = argvSafeReason("x".repeat(500))
  assert.ok(long.length <= 301, long.length)
})

test("argvSafeReason never throws on a non-string, nullish or empty input", () => {
  assert.equal(argvSafeReason(undefined), "")
  assert.equal(argvSafeReason(null), "")
  assert.equal(argvSafeReason(42), "42")
  assert.equal(argvSafeReason(""), "")
})

test("redactMachineText keeps line breaks and desk-relative paths, and renders a missing or non-string value as text", () => {
  assert.equal(redactMachineText("cannot lock .git/index.lock\nunder /Users/ari/desk"), "cannot lock .git/index.lock\nunder <redacted path>")
  assert.equal(redactMachineText(undefined), "")
  assert.equal(redactMachineText(42), "42")
})

test("scrubPublicGitText strips private URLs, hosts, emails, paths, refs, and SHAs while keeping generic Git causes", () => {
  assert.equal(scrubPublicGitText(""), "")
  assert.equal(scrubPublicGitText(null), "")
  assert.equal(scrubPublicGitText("hint: only a hint line\n"), "hint: only a hint line")
  assert.equal(scrubPublicGitText("warning: only a warning line\n"), "warning: only a warning line")
  assert.equal(
    scrubPublicGitText("hint: skip me\nwarning: refname 'secret-branch' is ambiguous.\nfatal: ambiguous argument '@{u}...HEAD': unknown revision or path not in the working tree.\nUse '--'"),
    "fatal: ambiguous argument '<upstream>...HEAD': unknown revision or path not in the working tree.",
  )
  const fakeToken = ["ghp", "1234567890abcdef1234"].join("_")
  const cases = [
    [`fatal: unable to access 'https://alice:${fakeToken}@git.corp.internal/acme/secret-desk.git/': Could not resolve host: git.corp.internal`, ["alice", fakeToken, "git.corp.internal", "acme", "secret-desk"]],
    ["fatal: remote 'corp-origin' url git@corp.example.com:acme/secret.git refused for alice@acme.com", ["corp-origin", "corp.example.com", "acme", "secret", "alice@"]],
    ["fatal: detected dubious ownership in repository at '/Volumes/Work/acme-desk' and 'C:\\Users\\alice\\desk' and 'D:/work/acme' and '\\\\fileserver\\share\\desk'", ["Volumes", "acme-desk", "alice", "fileserver", "share"]],
    ["fatal: no upstream configured for branch 'secret-client-acme' (ref refs/remotes/origin/secret-client-acme...HEAD)", ["secret-client-acme"]],
    ["fatal: Unable to create '~/secret-desk/.git/index.lock' with token=supersecret123", ["secret-desk", "supersecret123"]],
    ["fatal: bad object 0123456789abcdef0123456789abcdef01234567 in 'secret-rev'", ["0123456789abcdef", "secret-rev"]],
  ]
  for (const [input, forbidden] of cases) {
    const clean = scrubPublicGitText(input)
    assert.equal(isGeneric(clean), true, clean)
    assert.equal(scrubPublicGitText(clean), clean, `scrubPublicGitText must be idempotent for: ${clean}`)
    for (const piece of forbidden) assert.equal(clean.includes(piece), false, `${piece} leaked in ${clean}`)
  }
  assert.equal(
    scrubPublicGitText("fatal: Unable to create '~/secret-desk/.git/index.lock' with token=supersecret123"),
    "fatal: Unable to create '<redacted path>' with <redacted secret>",
  )
  assert.equal(
    scrubPublicGitText("fatal: ambiguous argument '0123456789abcdef0123456789abcdef01234567...fedcba9876543210fedcba9876543210fedcba98': unknown revision or path not in the working tree."),
    "fatal: ambiguous argument '<redacted ref>': unknown revision or path not in the working tree.",
  )
  assert.equal(scrubPublicGitText("fatal: bad object 0123456789abcdef0123456789abcdef01234567"), "fatal: bad object <oid>")
  assert.equal(scrubPublicGitText("fatal: password is hunter2!"), "(stderr withheld by public-safe scrub)")
  const long = scrubPublicGitText(`fatal: ${"word ".repeat(60)}`, { maxLength: 80 })
  assert.ok(long.length <= 81 && long.endsWith("…"), long)
})

test("scrubGitFailureDetail formats exit codes, signals, errnos, retries, and fallbacks into public-safe summaries", () => {
  assert.equal(scrubGitFailureDetail(), "git failed (status unknown)")
  assert.equal(scrubGitFailureDetail({ command: "git rev-list", status: 1, stderr: "" }), "git rev-list exited 1 (no stderr)")
  assert.equal(
    scrubGitFailureDetail({ command: "git rev-list", status: 128, retried: true, stderr: "fatal: bad revision '@{u}...HEAD'\n" }),
    "git rev-list exited 128 (retried once): fatal: bad revision '<upstream>...HEAD'",
  )
  assert.equal(
    scrubGitFailureDetail({ command: "git rev-list", status: null, code: "ETIMEDOUT", signal: "SIGTERM", retried: true }),
    "git rev-list failed (ETIMEDOUT, signal SIGTERM, retried once)",
  )
  assert.equal(
    scrubGitFailureDetail({ command: "git rev-list", status: null, code: "ENOENT", message: "spawnSync /Users/alice/git ENOENT" }),
    "git rev-list failed (ENOENT)",
  )
  assert.equal(
    scrubGitFailureDetail({ command: "git rev-list", status: null, message: "spawnSync /Users/alice/bin/git failed" }),
    "git rev-list failed (status unknown): spawnSync <redacted path> failed",
  )
  const card = deskProblemCard({
    mechanism: "desk-sync",
    rawText: `pending_unreadable: ${scrubGitFailureDetail({ command: "git rev-list", status: 128, stderr: "fatal: ambiguous argument '@{u}...HEAD': unknown revision or path not in the working tree." })}`,
    fixAttempt: "checked whether the upstream was absent; no replay or push ran",
  })
  assert.match(card.body, /Error: pending_unreadable: git rev-list exited 128: fatal: ambiguous argument '<upstream>\.\.\.HEAD': unknown revision/u)
  assert.doesNotMatch(card.body, /error text withheld/u)
})
