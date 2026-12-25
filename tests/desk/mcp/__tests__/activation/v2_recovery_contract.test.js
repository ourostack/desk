import { test } from "node:test"
import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"

const pluginRoot = new URL("../../../../../plugins/desk/", import.meta.url)
const read = (relativePath) => readFileSync(new URL(relativePath, pluginRoot), "utf8")

test("session-resumption and task-lifecycle own bounded process continuity and delivery", () => {
  const resumption = read("skills/session-resumption/SKILL.md")
  assert.match(resumption, /## Bounded execution and recovery/u)
  assert.match(resumption, /mapped `progressPath` and `rulingsPath`/u)
  assert.match(resumption, /entire writer tree is released/u)
  const lifecycle = read("skills/task-lifecycle/SKILL.md")
  assert.match(lifecycle, /`cleanup_pending` is a Markdown delivery state while the canonical task status stays `validating`/u)
  assert.match(lifecycle, /A process exit, merged PR or successful build is not completion/u)
  assert.match(lifecycle, /cleanup through `desk:git-hygiene`/u)
})

for (const agent of ["agents/worker.md", "agents/worker.agent.md"]) {
  test(`${agent} leaves process continuity and delivery to their owning skills`, () => {
    const source = read(agent)
    assert.doesNotMatch(source, /Long-lived work, bounded processes/u)
    assert.doesNotMatch(source, /Delivery has an owner/u)
    assert.doesNotMatch(source, /cleanup_pending/u)
  })
}

test("resumption preserves actual source and unfinished work before a handoff", () => {
  const source = read("skills/session-resumption/SKILL.md")
  assert.match(source, /## Checkpoint before handoff/u)
  for (const requirement of [
    /same work-item identity/u,
    /exact repository.*revisions/u,
    /uncommitted.*untracked/u,
    /local-only commits/u,
    /pending external side effects/u,
    /hashes.*read-back/u,
    /same-host.*not.*off-host/u,
  ]) assert.match(source, requirement)
})

test("resumption binds the explicit provider map and continuous task/job identity", () => {
  const source = read("skills/session-resumption/SKILL.md")
  for (const requirement of [
    /mapped `progressPath`.*`rulingsPath`/u,
    /explicit provider progress.*not.*universal `doing\.md`/u,
    /--progress-path.*existing `doing\.md`.*`task\.md`/u,
    /canonical task.*factory job identity/u,
    /exact source and unfinished-file hashes/u,
    /step\/attempt.*findings.*active writers.*unresolved.*next expected step/u,
    /new attempt.*preserve.*earlier/u,
    /private measurement, customer data\) stays outside Git/u,
  ]) assert.match(source, requirement)
  assert.doesNotMatch(source, /same work-item identity, task card and existing doing record|canonical doing record/u)
  assert.doesNotMatch(source, /work-ledger|work-measurement-ledger/u)
})

test("recovery admission distinguishes owner release from stale process labels", () => {
  const source = read("skills/session-resumption/SKILL.md")
  assert.match(source, /## Fresh-process recovery/u)
  for (const requirement of [
    /process generation/u,
    /descendants/u,
    /before.*writer/u,
    /fresh process.*bounded handoff/u,
    /do not replay.*transcript/u,
    /reconcile.*external side effects/u,
    /missing, corrupt, stale/u,
  ]) assert.match(source, requirement)
})

test("session-resumption owns bounded execution without creating a second lifecycle", () => {
  const source = read("skills/session-resumption/SKILL.md")
  assert.match(source, /## Bounded execution and recovery/u)
  assert.match(source, /completed integration.*delegation/u)
  assert.match(source, /before.*unattended/u)
  assert.match(source, /compaction.*failure/u)
  assert.match(source, /outside.*worker process/u)
  assert.match(source, /two consecutive.*interruption.*recovery/u)
  assert.match(source, /session-resumption/u)
  assert.match(source, /bounded findings.*artifact pointers/u)
  assert.match(source, /Context-token usage is not JavaScript heap usage/u)
  assert.match(source, /no new go or lifecycle/u)
  assert.match(source, /T16.*host lifecycle implementation/u)
  assert.match(source, /not.*watchdog.*restart service/u)
})

test("task lifecycle uses mapped progress and retains validating until cleanup is accounted for", () => {
  const source = read("skills/task-lifecycle/SKILL.md")
  assert.match(source, /mapped `progressPath`.*`rulingsPath`/u)
  assert.doesNotMatch(source, /canonical doing record|canonical doing.*same Desk file/u)
  assert.match(source, /`cleanup_pending`.*Markdown.*canonical.*`validating`/u)
  assert.match(source, /not a ninth.*state/u)
  assert.match(source, /resources.*at creation/u)
  for (const disposition of ["removed-and-absent", "named transfer", "retained-with-trigger"]) {
    assert.ok(source.includes(disposition), `missing resource disposition: ${disposition}`)
  }
  assert.match(source, /Every resource.*before.*`done`/u)
  assert.match(source, /No delivery daemon or schema/u)
})

test("delivery and resources have one canonical definition and mapped progress home", () => {
  const source = read("skills/task-lifecycle/SKILL.md")
  assert.ok(source.includes("The mapped progress record (`progressPath`) is the single canonical home"))
  assert.ok(source.includes("If `progressPath` resolves to `task.md`, keep the tables there, not in a second record."))
  assert.ok(source.includes("Markdown convention, not task frontmatter, a ninth state, a database schema or a universal lifecycle schema"))
  for (const heading of ["Delivery", "Resources"]) {
    assert.equal(source.split(`\n## ${heading}\n`).length - 1, 1, `${heading} must have one definition`)
    for (const owner of ["session-resumption", "git-hygiene"]) {
      assert.ok(!read(`skills/${owner}/SKILL.md`).includes(`\n## ${heading}\n`), `${owner} must not duplicate ${heading}`)
    }
  }
})

for (const [heading, columns] of [
  ["Delivery", ["State", "Recorded endpoint / policy / authority", "Required gate / evidence", "Responsible owner", "Next action"]],
  ["Resources", ["Exact resource / generation identity", "Owning task / attempt / generation", "Active writers / consumers", "Intended disposition", "Evidence pointer", "Terminal disposition details"]],
]) {
  test(`${heading} defines the required Markdown columns and one illustrative row`, () => {
    const source = read("skills/task-lifecycle/SKILL.md")
    const table = source.split(`\n## ${heading}\n\n`)[1]?.split("\n\n")[0]
    assert.ok(table, `${heading} table must exist`)
    const rows = table.split("\n").filter(line => line.startsWith("|")).map(line => line.split("|").slice(1, -1).map(cell => cell.trim()))
    assert.equal(rows.length, 3, "header, separator and one illustrative row")
    assert.deepEqual(rows[0], columns)
    assert.equal(rows[2].length, columns.length)
    assert.match(rows[2].join(" "), /<[^>]+>/u)
    if (heading === "Delivery") {
      assert.equal(rows[2][0], "cleanup_pending")
    } else {
      for (const detail of ["removed-and-absent", "absence readback", "named transfer", "transferee", "acknowledgement", "retained-with-trigger", "reason", "owner", "cleanup trigger"]) {
        assert.ok(rows[2].at(-1).includes(detail), `missing terminal detail: ${detail}`)
      }
    }
  })
}

for (const owner of ["session-resumption", "git-hygiene"]) {
  test(`${owner} uses the canonical task-lifecycle table definition`, () => {
    const source = read(`skills/${owner}/SKILL.md`)
    assert.ok(source.includes("task-lifecycle/SKILL.md#delivery-and-resource-accounting"))
    assert.match(source, /mapped progress record.*`## Delivery`.*`## Resources`/u)
    assert.doesNotMatch(source, /existing Markdown (?:delivery and resources tables|resources table|tables)/u)
  })
}

test("delivery uses known repository policy, not a late provider finishing menu", () => {
  const source = read("skills/git-hygiene/SKILL.md")
  assert.match(source, /recorded repository policy.*literal finishing menu/u)
  assert.match(source, /repo-handling.*PR.*host-specific skills/u)
  assert.match(source, /Where the recorded repository or task policy requires human approval, wait for it.*once recorded.*resume the existing gates, merge and clean up.*without a second go/u)
  assert.match(source, /An intentional alpha-only endpoint still forbids plugin main merge/u)
  assert.match(source, /Neither technical access nor a provider's finishing options extends publication authority/u)
  assert.doesNotMatch(source, /\*\*At the delivery endpoint\*\*: use `desk:superpowers-integration`/u)
})

test("cleanup is exact-owned and absence-verified, not pattern-based or merge-only", () => {
  const source = read("skills/git-hygiene/SKILL.md")
  assert.match(source, /Never.*process-name patterns/u)
  assert.match(source, /exact.*process generation.*descendants/u)
  assert.match(source, /before deleting a worktree.*ownership.*absence.*writers/iu)
  assert.match(source, /uncommitted.*untracked.*local-only commits/u)
  assert.match(source, /removed-and-absent.*readback/u)
  assert.match(source, /named transfer.*retained-with-trigger/u)
})

test("delivery gates do not reopen satisfied approval or require unauthorized publication", () => {
  const lifecycle = read("skills/task-lifecycle/SKILL.md")
  const resumption = read("skills/session-resumption/SKILL.md")
  const git = read("skills/git-hygiene/SKILL.md")
  assert.doesNotMatch(lifecycle, /resumption is operator-initiated|implementation is complete; opens PR/u)
  const humanGate = resumption.split("\n").find(line => line.startsWith("| `collaborating` |"))
  assert.match(humanGate, /satisfied, correct the card and resume the recorded phase without another go/u)
  assert.doesNotMatch(git, /If the agent changed a file, it's committed and pushed/u)
  assert.match(git, /no-push.*preserve.*exact/u)
})

test("a matching upstream diff is not independent cleanup authority", () => {
  const source = read("skills/git-hygiene/SKILL.md")
  assert.doesNotMatch(source, /Empty diff →.*safe to delete/u)
  assert.match(source, /Empty diff.*content evidence.*not deletion authority/u)
  assert.match(source, /A commit hash is evidence only/u)
  assert.doesNotMatch(source, /frozen base|frozen SHA/u)
})

test("continuation does not require keeping an exhausted runtime alive", () => {
  const source = read("skills/session-resumption/SKILL.md")
  assert.match(source, /Verified resource exhaustion is not a phantom limit/u)
  assert.match(source, /process handoff continues.*mandate/u)
  assert.match(source, /not permission to return control/u)
})
