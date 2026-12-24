import { test } from "node:test"
import { strict as assert } from "node:assert"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"

const repoRoot = new URL("../../../../../", import.meta.url)
const read = (relativePath) => readFileSync(new URL(relativePath, repoRoot), "utf8")
const json = (relativePath) => JSON.parse(read(relativePath))
const adapter = "plugins/desk/skills/using-superpowers-with-desk/SKILL.md"
const excludedProviderPattern = new RegExp(["robo", "rev"].join(""), "iu")
const normalWorkerSurfaces = [
  "plugins/desk/agents/worker.md",
  "plugins/desk/agents/worker.agent.md",
]

test("using-desk alone selects the sole method through the Desk adapter and native Superpowers review", () => {
  const foundation = read("plugins/desk/skills/using-desk/SKILL.md")
  assert.match(foundation, /desk:using-superpowers-with-desk/u)
  assert.match(foundation, /superpowers:requesting-code-review/u)
  assert.doesNotMatch(foundation, /desk:superpowers-integration/u)
})

for (const file of normalWorkerSurfaces) {
  test(`${file} leaves method selection to using-desk and names no retired or excluded provider`, () => {
    const text = read(file)
    assert.doesNotMatch(text, /desk:superpowers-integration/u)
    assert.doesNotMatch(text, /Selected engineering lifecycle/u)
    assert.doesNotMatch(text, /desk:independent-review/u)
    assert.doesNotMatch(text, excludedProviderPattern)
  })
}

test("normal generic orchestration and compatibility policy select native Superpowers review", () => {
  for (const file of [
    "plugins/desk/skills/work-orchestration/SKILL.md",
    adapter,
    "plugins/desk/skills/session-resumption/SKILL.md",
    "plugins/desk/skills/task-lifecycle/SKILL.md",
    "plugins/desk/skills/pr-feedback-on-own-pr/SKILL.md",
    "plugins/desk/skills/pr-self-review/SKILL.md",
  ]) {
    const text = read(file)
    assert.match(text, /superpowers:requesting-code-review/u)
    assert.doesNotMatch(text, /desk:independent-review/u)
    assert.doesNotMatch(text, excludedProviderPattern)
  }
})

const retiredWorkerDirectives = [
  ["plugins/desk/agents/worker.md", /Skills come from the Desk and Work Suite plugins/u],
  ["plugins/desk/agents/worker.md", /\*\*work-suite\*\* \(declared dep\)/u],
  ["plugins/desk/agents/worker.md", /Verify Desk, Work Suite, Plain Language/u],
  ["plugins/desk/agents/worker.md", /use `work-ideator` to agree/u],
  ["plugins/desk/agents/worker.md", /^\| `(?:work-ideator|work-planner|work-doer|work-merger|autopilot|stay-in-turn|inch-worm)` \|/mu],
  ["plugins/desk/agents/worker.agent.md", /Skills come from the Desk and Work Suite plugins/u],
  ["plugins/desk/agents/worker.agent.md", /\*\*work-suite\*\* \(declared dep\)/u],
  ["plugins/desk/agents/worker.agent.md", /Verify Desk, Work Suite, Plain Language/u],
  ["plugins/desk/agents/worker.agent.md", /use `work-ideator` to agree/u],
  ["plugins/desk/agents/worker.agent.md", /^\| `(?:work-ideator|work-planner|work-doer|work-merger|autopilot|stay-in-turn|inch-worm)` \|/mu],
]
for (const [file, directive] of retiredWorkerDirectives) {
  test(`${file} removes its specific retired directive ${directive.source}`, () => {
    assert.doesNotMatch(read(file), directive)
  })
}

for (const [file, retiredDirective] of [
  ["plugins/desk/skills/work-orchestration/SKILL.md", /New engineering work enters `work-ideator`|`work-doer` → `work-merger`/u],
]) {
  test(`${file} routes active choreography through the Desk adapter`, () => {
    const text = read(file)
    assert.match(text, /desk:using-superpowers-with-desk/u)
    assert.doesNotMatch(text, retiredDirective)
  })
}

// The retired skill is gone; no skill or agent doc may name it, and every caller names the adapter.
test("no skill or agent doc names the removed desk:superpowers-integration skill", () => {
  const skillsRoot = new URL("plugins/desk/skills/", repoRoot)
  const callers = readdirSync(skillsRoot)
    .filter((name) => name !== "using-superpowers-with-desk")
    .map((name) => `plugins/desk/skills/${name}/SKILL.md`)
    .filter((file) => existsSync(new URL(file, repoRoot)))
  for (const file of [...callers, "plugins/desk/docs/agent-files.md"]) {
    assert.doesNotMatch(read(file), /desk:superpowers-integration/u, `${file} names the retired entry`)
  }
  assert.equal(existsSync(new URL("plugins/desk/skills/superpowers-integration/SKILL.md", repoRoot)), false, "the retired redirect skill must not ship")
})

const adapterCallers = [
  ["plugins/desk/skills/start-task/SKILL.md", "start", /explicit go-ahead through `work-ideator`/u],
  ["plugins/desk/skills/session-resumption/SKILL.md", "reconciled-resume", /dispatch `work-doer`|Resume `work-merger`/u],
  ["plugins/desk/skills/task-lifecycle/SKILL.md", "material-redesign", /otherwise establish the missing agreement through `work-ideator`|Work-doer decides its own dispatch/u],
]

for (const [file, entry, retiredDirective] of adapterCallers) {
  test(`${file} enters the Desk adapter at its own ${entry} entry`, () => {
    const text = read(file)
    assert.match(text, /desk:using-superpowers-with-desk/u)
    assert.ok(text.includes(entry), `${file} must name its ${entry} adapter entry`)
    assert.doesNotMatch(text, retiredDirective)
  })
}

test("the Desk adapter ships with valid named frontmatter", () => {
  assert.ok(existsSync(new URL(adapter, repoRoot)), `${adapter} must ship`)
  const frontmatter = read(adapter).match(/^---\r?\n([\s\S]*?)\r?\n---/u)
  assert.ok(frontmatter, "using-superpowers-with-desk must have YAML frontmatter")
  assert.match(frontmatter[1], /^name: using-superpowers-with-desk$/mu)
  assert.match(frontmatter[1], /^description: .+$/mu)
})

test("the adapter trigger covers new work before raw provider skill selection", () => {
  const frontmatter = read(adapter).match(/^---\r?\n([\s\S]*?)\r?\n---/u)[1]
  assert.match(frontmatter, /new or resumed engineering work/u)
  assert.match(frontmatter, /before invoking brainstorming or another Superpowers skill/u)
  assert.doesNotMatch(frontmatter, /^description: Map an existing Desk task/mu)
})

test("the adapter maps outcome approval onto later provider artifacts without another human gate", () => {
  const text = read(adapter)
  assert.match(text, /explicit go authorizes drafting and reviewing the provider's design and plan within that outcome/u)
  assert.match(text, /Written design and plan review remain required, but the agent owns them/u)
  assert.match(text, /human-only artifact approval.*explicitly requested|explicitly requested.*human-only artifact approval/u)
})

test("the Desk adapter admits exactly the three recorded entries", () => {
  const text = read(adapter)
  assert.match(text, /Entry: start \| reconciled-resume \| material-redesign\./u)
  for (const rejected of ["review", "recovery", "scheduling", "delivery", "measurement"]) {
    assert.ok(
      !new RegExp(`^Entry:.*\\b${rejected}\\b`, "mu").test(text),
      `${rejected} must not become a fourth adapter entry`,
    )
  }
  assert.match(text, /Do not review, recover, schedule, deliver or measure here\./u)
})

test("the Desk adapter reads existing state and selects one provider entry", () => {
  const text = read(adapter)
  assert.match(text, /Read: canonical task, recorded approval, delivery endpoint, explicit artifact map\./u)
  assert.match(text, /Select once:/u)
  assert.match(text, /Pass: task path, design\/plan\/progress pointers, authority and endpoint\./u)
  assert.match(text, /Return: selected provider entry and mapped context\./u)
  for (const [condition, entry] of [
    ["a new outcome's design or a design change outside the go", "superpowers:brainstorming"],
    ["a design change that alters scope or undoes something agreed at go", "superpowers:brainstorming"],
    ["a design change that keeps scope and undoes nothing agreed", "superpowers:writing-plans"],
    ["approved unplanned design", "superpowers:writing-plans"],
    ["this approved plan", "superpowers:subagent-driven-development"],
    ["same ready-set sequential fallback", "superpowers:executing-plans"],
  ]) {
    assert.ok(text.includes(entry), `the adapter must name ${entry}`)
    assert.ok(text.includes(condition), `the adapter must state the ${entry} condition: ${condition}`)
  }
})

test("a missing design or planning skill does not stop approved work", () => {
  assert.match(read(adapter), /If `superpowers:brainstorming` or `superpowers:writing-plans` is missing, work the go covers does not stop: write the design or plan yourself, get it the review it still needs, say so, and carry on\. If `superpowers:requesting-code-review` or a review launcher is missing, follow `independent-review`: unless it rules that out, the main agent briefs a fresh subagent that didn't write the change\. An approval the operator kept for themselves still applies\./u)
})

test("the Desk adapter maps existing artifacts instead of creating a second lifecycle tree", () => {
  const text = read(adapter)
  assert.match(text, /--progress-path/u)
  assert.match(text, /--plan-path/u)
  assert.match(text, /`rulingsPath`/u)
  assert.ok(text.includes("Do not create a competing `.superpowers/sdd` tree."), "the adapter must prohibit a second lifecycle tree")
  assert.match(text, /reads and creates nothing|creates nothing/u)
})

test("the Desk adapter delegates every non-entry responsibility to its existing owner", () => {
  const text = read(adapter)
  for (const owner of [
    "desk:session-resumption",
    "superpowers:requesting-code-review",
    "desk:work-orchestration",
  ]) {
    assert.ok(text.includes(owner), `the adapter must route its non-entry responsibility to ${owner}`)
    const [plugin, skill] = owner.split(":")
    assert.ok(existsSync(new URL(`plugins/${plugin}/skills/${skill}/SKILL.md`, repoRoot)), `${owner} must be a shipped skill`)
  }
  assert.match(text, /recorded repository policy/u)
})

test("work accounting is automatic factory capture, not a manual ledger skill to route to", () => {
  const text = read(adapter)
  assert.match(text, /\| Work accounting \| automatic: the factory captures each session when it ends and reports each finished job; nothing to route \|/u)
  assert.match(text, /\| Evaluating a finished job \| `desk:online-evaluation` \|/u)
  assert.doesNotMatch(read(adapter), /work-measurement-ledger|work-measurement\/|desk_work_ledger/u)
  assert.equal(existsSync(new URL("plugins/desk/skills/work-measurement-ledger/SKILL.md", repoRoot)), false, "the manual ledger skill must not ship")
})

test("activation background disclosure names the selected provider without upgrading unsupported capability", () => {
  const background = json("plugins/desk/activation/desk.activation.json").host_activation.claude.backgroundSessionInheritance
  assert.equal(background.status, "unsupported")
  assert.equal(background.inheritsPluginContext, false)
  assert.match(background.reason, /Superpowers/u)
  assert.doesNotMatch(background.reason, /Work Suite skills/u)
})

test("the technical preview guide preflights selected source paths rather than retired lifecycle skills", () => {
  const guide = read("AGENTIC-ENGINEERING-V2.md")
  assert.match(guide, /plugins\/desk\/docs\/agentic-engineering-v2-rfc\.md/u)
  assert.doesNotMatch(guide, /^## /mu)
  assert.doesNotMatch(guide, /Require the enabled Work Suite skills|copilot plugin install work-suite@/u)
  assert.doesNotMatch(read("README.md").split("\n").slice(0, 10).join("\n"), /interactive RFC/iu)
})

test("catalog metadata selects Superpowers and leaves the legacy Work Suite and Ponytail providers out", () => {
  const catalog = json(".claude-plugin/marketplace.json")
  assert.match(catalog.metadata.description, /Superpowers/u)
  assert.doesNotMatch(catalog.metadata.description, /Work Suite routes work|Ponytail/u)
  assert.equal(catalog.plugins.find((plugin) => plugin.name === "superpowers")?.source, "./plugins/superpowers")
  // The legacy providers keep shipping from ourostack/ouroboros-skills; this marketplace carries only the V2 plugins.
  assert.deepEqual(catalog.plugins.map((plugin) => plugin.name).sort(), ["crew", "desk", "plain-language", "superpowers"])
})

test("the independent-review skill ships with valid named frontmatter", () => {
  const file = "plugins/desk/skills/independent-review/SKILL.md"
  assert.ok(existsSync(new URL(file, repoRoot)), `${file} must ship`)
  const frontmatter = read(file).match(/^---\r?\n([\s\S]*?)\r?\n---/u)
  assert.ok(frontmatter, "independent-review must have YAML frontmatter")
  assert.match(frontmatter[1], /^name: independent-review$/mu)
  assert.match(frontmatter[1], /^description: .+$/mu)
})

test("the adapter preserves prior approval, delegation, alpha endpoint and a single remediation owner", () => {
  const contract = read(adapter)
  for (const invariant of [
    "Prior approval remains valid; do not reopen it unless scope changes or something agreed at go must be undone.",
    "Delegation remains limited by the recorded authority.",
    "An intentional alpha or PR-only delivery endpoint does not authorize main promotion.",
    "One implementation owner handles all remediation and re-review findings.",
  ]) {
    assert.ok(contract.includes(invariant), `missing adapter invariant: ${invariant}`)
  }
})

// T02: Desk's ready-set scheduling and continuous peer review contract.
// This is a source contract witness over `work-orchestration/SKILL.md`, not proof that natural-language
// instructions execute correctly at runtime — T24 supplies the actual dispatch/acceptance proof.
const orchestration = read("plugins/desk/skills/work-orchestration/SKILL.md")

const humanWaits = orchestration.split("### Human waits block only dependent work\n", 2)[1]?.split("\n## ", 1)[0] ?? ""

test("work-orchestration scopes human waits to dependent work without repeating delegated intake", () => {
  assert.match(humanWaits, /missing answer pauses only the work that depends on it/u)
  assert.match(humanWaits, /Start or continue independent, executable work immediately/u)
  assert.match(humanWaits, /leave service-specific intake to the agent doing that work/u)
  assert.match(humanWaits, /Respect an explicit stop or pause at its stated scope/u)
})

test("work-orchestration carries authorized research into execution without manufacturing a gate", () => {
  assert.match(humanWaits, /delegation is authorized.*bounded implementation worker.*requested outcome/u)
  assert.match(humanWaits, /research-only request remains read-only/u)
  assert.match(humanWaits, /Reconcile every research return into the authorized next action/u)
  assert.match(humanWaits, /record the concrete missing design decision, access, consent or other genuine boundary and what will unblock it/u)
  assert.match(humanWaits, /Research completion is not execution completion/u)
  assert.match(humanWaits, /Existing go is not a repeated permission or design gate/u)
  assert.match(humanWaits, /Preserve actual design uncertainty, security, access and consent boundaries, conflict reservations, review and correctness gates/u)
  assert.match(humanWaits, /Urgency changes sequencing, not authority or proof; it does not authorize an unbounded fleet/u)
})

test("work-orchestration keeps delegation context-bounded while permitting small inline work", () => {
  const rootCoordination = orchestration.match(/^- \*\*Keep the root for coordination\.\*\* (.+)$/mu)?.[1] ?? ""
  assert.match(rootCoordination, /delegation is authorized.*subagent tool is available.*human has not chosen inline execution/u)
  assert.match(rootCoordination, /work whose scope warrants a separate context to bounded children/u)
  assert.match(rootCoordination, /Do small, clear work directly when a worker adds no value/u)
  assert.match(humanWaits, /human has not chosen inline execution.*bounded implementation worker/u)
})

test("work-orchestration's source contract names every required ready-set and review rule", () => {
  const requiredRules = [
    "all dependencies accepted",
    "overlaps, contention",
    "exclusive resources",
    "missing conflict data",
    "stable table order",
    "against its branch",
    "finding disposition",
    "corrects until green or a concrete blocker",
    "affected re-review",
    "same implementation owner",
  ]
  for (const rule of requiredRules) assert.ok(orchestration.includes(rule), rule)
})

test("work-orchestration ships the exact eight-step ready-set algorithm verbatim", () => {
  const readySetAlgorithm = [
    "1. Read the plan and progress; reject unknown dependencies and dependency cycles before dispatch.",
    "2. Ready = pending nodes with all dependencies accepted.",
    "3. Walk ready nodes in stable table order; reserve complete writes/resources before launching.",
    "4. Dispatch every non-conflicting ready node through pristine Superpowers skills in its own worktree.",
    "5. Missing conflict data or unavailable parallel execution serializes the same ready set.",
    "6. A result is accepted only after spec/targeted proof and native Superpowers review disposition.",
    "7. On failure, block only descendants; release verified resources and recompute immediately.",
    "8. A candidate-changing repair invalidates affected descendants and re-enters at the same owner.",
  ].join("\n")
  assert.ok(orchestration.includes(readySetAlgorithm), "the exact eight-step algorithm must appear verbatim")
})

test("work-orchestration keeps correction and affected re-review with the implementation owner", () => {
  assert.match(orchestration, /same implementation owner corrects until green or a concrete blocker/iu)
  assert.match(orchestration, /affected re-review/iu)
  assert.match(orchestration, /Accept a candidate only after spec\/targeted proof and completed `superpowers:requesting-code-review` finding disposition against its branch, recording the reviewed head/u)
  assert.doesNotMatch(orchestration, excludedProviderPattern)
})

test("work-orchestration attributes concurrency relaxation to Desk's own policy, not an upstream Superpowers source change", () => {
  assert.ok(orchestration.includes("This concurrency policy is Desk's"), "must attribute the relaxation to Desk")
  assert.ok(orchestration.includes("not an upstream Superpowers change"), "must disclaim an upstream Superpowers change")
})

test("work-orchestration keeps one coherent task's implement/fix loop sequential while independent nodes may run concurrently", () => {
  assert.ok(
    orchestration.includes(
      "One coherent task's implement/fix loop stays sequential; independent non-conflicting nodes may run concurrently in stable table order.",
    ),
    "must state the coherent-task sequencing rule verbatim",
  )
})

test("work-orchestration invokes only pristine, pinned Superpowers skills for dispatch and verification, matching the existing provider witness", () => {
  const lock = json("upstream-sources.lock.json")
  const source = lock.sources.find((entry) => entry.repository === "obra/superpowers")
  assert.ok(source, "the existing lock must include the Superpowers provider")
  for (const skill of [
    "subagent-driven-development",
    "dispatching-parallel-agents",
    "executing-plans",
    "using-git-worktrees",
    "verification-before-completion",
  ]) {
    assert.ok(orchestration.includes(`superpowers:${skill}`), `orchestration must invoke superpowers:${skill}`)
    const sourcePath = `skills/${skill}/SKILL.md`
    const file = source.files.find((entry) => entry.sourcePath === sourcePath)
    assert.ok(file, `the lock must pin ${sourcePath}`)
    assert.equal(
      createHash("sha256").update(readFileSync(new URL(file.upstreamPath ?? file.generatedPath, repoRoot))).digest("hex"),
      file.localSha256 ?? file.sha256,
      file.generatedPath,
    )
  }
})

// T02-I01 fix: `independent-review/SKILL.md` is an independently callable entrypoint that now owns its own
// exact-commit acceptance gate. The tests above only bind `work-orchestration/SKILL.md`; these tests read
// `independent-review/SKILL.md` through the same existing normalized reader and protect that standalone
// paragraph so its deletion or weakening is caught here, not only through the orchestration cross-reference.
const independentReview = read("plugins/desk/skills/independent-review/SKILL.md")

test("standalone review admits the Superpowers reviewer without RoboRev and routes child implementers to their parent", () => {
  assert.match(independentReview, /main agent.*superpowers:requesting-code-review.*fresh subagent.*without RoboRev/iu)
  assert.match(independentReview, /child.*implement.*review brief.*authorized parent/iu)
  assert.match(independentReview, /child.*reviewer.*review.*yourself.*do not delegate/iu)
})

test("a human approval before merge is separate from who must perform independent review", () => {
  assert.match(independentReview, /human approval.*merge.*separate/iu)
  assert.match(independentReview, /specific reviewer.*this review/iu)
})

test("independent-review requires a terminal exact-commit source=post_commit disposition from the same implementation owner", () => {
  assert.ok(independentReview.includes("source=post_commit"), "must require the post_commit source")
  assert.ok(independentReview.includes("terminal exact-commit disposition"), "must require a terminal exact-commit disposition")
  assert.ok(independentReview.includes("same implementation owner"), "must name the same implementation owner")
})

test("independent-review rejects promised, in-flight, stale-SHA or duplicate results as acceptance substitutes", () => {
  assert.ok(
    independentReview.includes("a promised, in-flight, stale-SHA or duplicate result never substitutes for it"),
    "must explicitly reject every listed substitute for the terminal exact-commit disposition",
  )
})

test("independent-review prohibits roborev fix/refine and any second or parallel remediation loop", () => {
  assert.ok(independentReview.includes("`roborev fix`"), "must name roborev fix")
  assert.ok(independentReview.includes("`roborev refine`"), "must name roborev refine")
  assert.ok(
    independentReview.includes("Never run `roborev fix` or `roborev refine` as a parallel remediation path"),
    "must prohibit roborev fix/refine as a parallel remediation path",
  )
  assert.ok(
    independentReview.includes("never open a second fix loop beside the same owner's own loop"),
    "must prohibit a second fix loop beside the same owner's own loop",
  )
})

test("independent-review states that work-orchestration gates ready-node acceptance on exactly this disposition", () => {
  assert.ok(
    independentReview.includes("`desk:work-orchestration` gates a ready node's acceptance on exactly this disposition"),
    "must state the exact cross-reference from independent-review to work-orchestration's acceptance gate",
  )
})
