#!/usr/bin/env node
"use strict";

// Content contracts for the skills and agent surfaces Desk owns. These checks
// moved here from the Work Suite contract script when Desk moved to its own
// repository: the Work Suite checks stayed with Work Suite, and the Desk checks
// keep running in this repository's CI.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const contractFailures = [];

function text(file) {
  return fs.readFileSync(path.join(root, file), "utf8");
}

function json(file) {
  return JSON.parse(text(file));
}

function contract(label, check) {
  try {
    check();
  } catch (error) {
    contractFailures.push(`${label}: ${error.message}`);
  }
}

function requires(file, label, pattern) {
  contract(label, () => assert.match(text(file), pattern));
}

function subsection(file, heading) {
  const body = text(file).split(`### ${heading}\n`, 2)[1];
  assert.ok(body, `${file} is missing subsection ${heading}`);
  return body.split(/\n#{2,3} /u, 1)[0];
}

contract("leads and stewards deliver ended waits instead of exempting every recorded wait", () => {
  const skill = text("plugins/desk/skills/work-orchestration/SKILL.md");
  const wait = skill.split("**Check whether a recorded wait can still end.**", 2)[1]?.split("\nSupervise every lane.", 1)[0];
  assert.ok(wait, "the shared wait check must precede lane supervision");
  assert.match(wait, /A lead and a fleet steward use the same check/u);
  assert.match(wait, /task card or recorded handoff[\s\S]+source's current state/u);
  assert.match(wait, /successful, failed or cancelled[\s\S]+dead child with no retry[\s\S]+tell the waiting worker[\s\S]+next action/u);
  assert.match(wait, /Record that on the task card[\s\S]+received it and resumed[\s\S]+reconcile an uncertain send before retrying/u);
  assert.match(wait, /recover the child's unfinished work after writer release[\s\S]+report what is missing and who can unblock it/u);
  assert.match(wait, /worker cannot be reached[\s\S]+checkpoint through `session-resumption`[\s\S]+writer-release rule/u);
  assert.doesNotMatch(skill, /one blocked on a recorded wait for children, CI or a poll is working, not hung/u);
});
contract("valid and unreadable waits cannot trigger age-based replacement", () => {
  const skill = text("plugins/desk/skills/work-orchestration/SKILL.md");
  const wait = skill.split("**Check whether a recorded wait can still end.**", 2)[1]?.split("\nSupervise every lane.", 1)[0];
  assert.ok(wait);
  assert.match(wait, /failed or incomplete read means unknown[\s\S]+never infer death or restart[\s\S]+no recorded wait[\s\S]+observed-activity thresholds/u);
  assert.match(wait, /still running or can still answer[\s\S]+however long it takes/u);
  assert.match(wait, /unanswered human decision is not stalled[\s\S]+person has the question[\s\S]+deliver it rather than decide for them/u);
  assert.match(wait, /Do not replace the worker, bypass the answer or apply session-age timeouts[\s\S]+Continue independent work/u);
  const fleet = text("plugins/desk/skills/fleet-stewardship/SKILL.md");
  assert.match(fleet, /First apply `work-orchestration`, "Check whether a recorded wait can still end"[\s\S]+Only without a valid wait, treat 10 minutes/u);
  assert.doesNotMatch(fleet, /After ruling out a recorded wait for children/u);
});

// Work orchestration, the Superpowers seam and the task lifecycle.
contract("alignment presents the completion checks before asking for go", () => {
  const foundation = text("plugins/desk/skills/using-desk/SKILL.md");
  assert.match(foundation, /Before go, state outcome, assumptions, recommended decisions and completion checks together; get explicit go/iu);
});
contract("delivery has a literal three-line response contract", () => {
  const foundation = text("plugins/desk/skills/using-desk/SKILL.md");
  assert.match(foundation, /Asked: <[\s\S]+Delivered: <[\s\S]+Accept or send back\?/u);
  assert.match(foundation, /Delivered: <result and proof>/u);
});
contract("delivery owners preserve the packet labels rather than paraphrasing its shape", () => {
  const lifecycle = text("plugins/desk/skills/task-lifecycle/SKILL.md");
  const style = text("plugins/desk/skills/interaction-style/SKILL.md");
  assert.doesNotMatch(lifecycle, /three lines in your own words/iu);
  for (const owner of [lifecycle, style]) {
    assert.match(owner, /Asked:[\s\S]+Delivered:[\s\S]+Accept or send back\?/u);
    assert.match(owner, /labels[\s\S]+wording/iu);
  }
});
contract("the first-response owner carries requirement evidence invalidation before edits", () => {
  const response = subsection("plugins/desk/skills/interaction-style/SKILL.md", "Respond before editing");
  assert.match(response, /first reply[\s\S]+test runs[\s\S]+review[\s\S]+invalidates[\s\S]+none[\s\S]+task card/iu);
});
contract("a human-only browser step happens in the real browser through the extension bridge, never a headless copy", () => {
  const style = text("plugins/desk/skills/interaction-style/SKILL.md");
  assert.match(style, /real, signed-in browser through the harness's extension bridge[\s\S]+GitHub Copilot Browser[\s\S]+Claude in Chrome[\s\S]+never in a headless agent copy[\s\S]+never through OS-level screen control[\s\S]+Headless stays the default[\s\S]+check the bridge is connected[\s\S]+bridge is unavailable/u);
});
contract("visual proof is a real capture, never a fabricated card, fake window chrome or text-in-box slide", () => {
  const proof = text("plugins/desk/skills/visual-proof/SKILL.md");
  assert.match(proof, /HTML or SVG card that puts text in boxes[\s\S]+fake window chrome[\s\S]+live screenshot or recording[\s\S]+design mockup is a different deliverable[\s\S]+do not fabricate a substitute/u);
  const brief = text("plugins/desk/skills/work-orchestration/SKILL.md");
  assert.match(brief, /Capture the real running surface; never fabricate an HTML or SVG card, fake window chrome or a text-in-box slide/u);
});
contract("visual proof requires full-window cross-surface captures, real engine/store flows and deterministic DOM invariants", () => {
  const proof = text("plugins/desk/skills/visual-proof/SKILL.md");
  assert.match(proof, /full-window or surrounding-context capture[\s\S]+adjacent surface[\s\S]+real engine and store[\s\S]+hand-authored projection[\s\S]+cannot prove engine-to-view consistency[\s\S]+deterministic DOM assertions[\s\S]+same underlying source[\s\S]+protocol IDs[\s\S]+unrendered Markdown/u);
  const brief = text("plugins/desk/skills/work-orchestration/SKILL.md");
  assert.match(brief, /real engine and store path[\s\S]+hand-authored projection mock cannot prove engine-to-view consistency[\s\S]+full-window or surrounding-context capture beside any detail crop[\s\S]+deterministic DOM assertions checking cross-surface agreement and clean human-facing copy/u);
});
contract("desk-web is the default browser on every harness and an unexpected block is a Desk bug", () => {
  const style = text("plugins/desk/skills/interaction-style/SKILL.md");
  assert.match(style, /poll the tab until the gate clears[\s\S]+`desk-web`\) is the default on every harness, ahead of a host browser skill[\s\S]+signed-in session cookies[\s\S]+extension is for the human-only tap alone[\s\S]+unexpected[\s\S]+is a Desk bug: file it with `friction_add`/u);
  const catalog = text("plugins/desk/mcp/web-catalog.json");
  assert.match(catalog, /Copilot[\s\S]+COOKIES_LOCKED[\s\S]+Autopilot/u);
  const roadmap = text("docs/roadmap/browser.md");
  assert.match(roadmap, /Non-goal: separate agent-owned profiles[\s\S]+Copilot[\s\S]+Autopilot[\s\S]+COOKIES_LOCKED/u);
  assert.doesNotMatch(roadmap, /\*\*Managed agent profiles that persist between sessions:\*\*/u);
});
contract("a changed requirement names the previous check and its missing coverage", () => {
  const reply = text("plugins/desk/skills/interaction-style/SKILL.md");
  assert.match(reply, /\*\*A requirement changes mid-task:\*\* the next message names each earlier test run, review and by-eye check the change no longer proves, or says none is affected\./u);
  assert.match(text("plugins/desk/skills/work-orchestration/SKILL.md"), /^## Requirements that arrive during execution\n\n[^\n]*same durable task[^\n]*tests[^\n]*review/imu);
});
requires(
  "plugins/desk/skills/work-orchestration/SKILL.md",
  "Desk alpha delegates engineering without repeating approval",
  /desk:using-superpowers-with-desk[\s\S]+existing task[\s\S]+prior approval without reopening/iu,
);
contract("Superpowers owns the engineering method", () => {
  assert.match(text("plugins/desk/skills/work-orchestration/SKILL.md"), /Superpowers owns discovery, planning, execution and verification/u);
});
requires(
  "plugins/desk/skills/work-orchestration/SKILL.md",
  "plans ship the smallest coherent usable milestones",
  /smallest coherent[\s\S]+usable milestone[\s\S]+real consumer/iu,
);
requires(
  "plugins/desk/skills/work-orchestration/SKILL.md",
  "later qualification does not block an independently usable slice",
  /qualification[\s\S]+continue[\s\S]+must not block[\s\S]+independently usable/iu,
);
requires(
  "plugins/desk/skills/using-superpowers-with-desk/SKILL.md",
  "the selected lifecycle delivers through incremental milestones",
  /incremental delivery[\s\S]+smallest coherent[\s\S]+working artifact[\s\S]+consumer/iu,
);
contract("a clear task can stay task-card-only", () => {
  assert.match(text("plugins/desk/skills/task-lifecycle/SKILL.md"), /clear task can remain task-card-only/u);
});
contract("lane processes end with their lane", () => {
  const lifecycle = text("plugins/desk/skills/using-superpowers-with-desk/SKILL.md");
  assert.match(lifecycle, /## Lane processes end with their lane/u);
  assert.match(lifecycle, /dev server[\s\S]+mock daemon[\s\S]+`sleep` polling loop[\s\S]+ends with it/u);
  assert.match(lifecycle, /never detached or under `nohup`, `setsid` or `disown`/u);
  assert.match(lifecycle, /Stop it by exact pid before the lane reports back/u);
});
contract("done names the delivery evidence", () => {
  assert.match(text("plugins/desk/skills/task-lifecycle/SKILL.md"), /release\/install, consuming-surface smoke, resource dispositions and durable state/u);
});
contract("the lifecycle has no operator planning-doc approval gate", () => {
  assert.doesNotMatch(text("plugins/desk/skills/task-lifecycle/SKILL.md"), /Operator approves the planning doc/u);
});
contract("start-task hands off through the Superpowers seam", () => {
  assert.match(text("plugins/desk/skills/start-task/SKILL.md"), /Hand off through `desk:using-superpowers-with-desk`/u);
});
contract("session resumption moves clear work straight to processing", () => {
  assert.match(text("plugins/desk/skills/session-resumption/SKILL.md"), /transition clear work directly to `processing`/u);
});

// Git hygiene, runtime investigation, curation and friction.
contract("git hygiene description names ref changes, failures and proof reuse", () => {
  assert.match(
    text("plugins/desk/skills/git-hygiene/SKILL.md").split("---", 3)[1],
    /after every ref change[\s\S]+required check fails[\s\S]+validation proof may be reused/iu,
  );
});
contract("git hygiene attributes failures only after they occur", () => {
  assert.match(
    subsection("plugins/desk/skills/git-hygiene/SKILL.md", "Attribute failures after they happen"),
    /do not establish[\s\S]+baseline preemptively[\s\S]+check fails[\s\S]+may be\s+pre-existing[\s\S]+target CI[\s\S]+exact target SHA[\s\S]+same command[\s\S]+clean merge-base worktree[\s\S]+recorded[\s\S]+reproducible baseline[\s\S]+commit[\s\S]+unknown remains failed/iu,
  );
});
contract("git hygiene reuses proof only while its inputs match", () => {
  assert.match(
    subsection("plugins/desk/skills/git-hygiene/SKILL.md", "Reuse proof only while inputs match"),
    /reuse[\s\S]+only while[\s\S]+source\/diff\s+fingerprint[\s\S]+exact command and selection[\s\S]+dependency and[\s\S]+configuration fingerprint[\s\S]+environment all match[\s\S]+input\s+changed[\s\S]+rerun/iu,
  );
});
contract("git hygiene defers expensive gates to the final exact SHA", () => {
  const body = subsection("plugins/desk/skills/git-hygiene/SKILL.md", "Final-candidate expensive gates");
  assert.match(
    body,
    /coverage[\s\S]+fully instrumented builds[\s\S]+exception[\s\S]+routine every-push[\s\S]+targeted build[\s\S]+test[\s\S]+formatter/iu,
  );
  assert.match(
    body,
    /after the last[\s\S]+source[\s\S]+configuration[\s\S]+dependency mutation[\s\S]+exact candidate SHA[\s\S]+before final delivery/iu,
  );
  assert.match(
    body,
    /SHA[\s\S]+relevant input[\s\S]+changes[\s\S]+invalidate[\s\S]+rerun[\s\S]+not waived/iu,
  );
});
contract("git hygiene rechecks executable repository configuration after ref changes", () => {
  const body = subsection("plugins/desk/skills/git-hygiene/SKILL.md", "Folder trust is path trust, not revision trust");
  assert.match(
    body,
    /after every ref change[\s\S]+inspect[\s\S]+repository-owned\s+executable[\s\S]+before[\s\S]+(?:load|run)/iu,
  );
  assert.match(
    body,
    /command-bearing file[\s\S]+diff it against[\s\S]+protected base[\s\S]+explicit approval[\s\S]+before executing/iu,
  );
});
contract("runtime investigation proves causality and removes diagnostic changes", () => {
  assert.match(
    subsection("plugins/desk/skills/runtime-symptom-investigation/SKILL.md", "Prove the cause before changing behavior"),
    /do not change product behavior[\s\S]+counterfactual[\s\S]+symptom[\s\S]+record every temporary diagnostic change[\s\S]+before handback[\s\S]+reverse only that diagnostic delta[\s\S]+verify[\s\S]+absent[\s\S]+preserve unrelated concurrent changes[\s\S]+fingerprint is evidence, not ownership[\s\S]+never[\s\S]+concurrent user or tool change/iu,
  );
});
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator triages existing rules before encoding",
  /already have covered[\s\S]+loading[\s\S]+placement[\s\S]+enforcement[\s\S]+regression evidence[\s\S]+instead of writing the rule twice/iu,
);
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator tries encode-as-check first and deletes prose a check enforces",
  /1\. \*\*encode-as-check\*\*[\s\S]+remove the cause in code[\s\S]+then a type[\s\S]+error names the fix[\s\S]+baseline[\s\S]+then a test[\s\S]+judgment[\s\S]+delete that rule/iu,
);
requires(
  "plugins/desk/skills/lesson-capture/SKILL.md",
  "lesson-capture ships a check instead of a prose line",
  /fix can be a check[\s\S]+ship the check[\s\S]+no prose line/iu,
);
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator consolidates governing rules before adding prose",
  /conflict[\s\S]+consolidate[\s\S]+one owner[\s\S]+buried[\s\S]+cut or simplify[\s\S]+before adding[\s\S]+root cause/iu,
);
requires(
  "plugins/desk/skills/friction-management/SKILL.md",
  "friction captures question-shaped workflow failures",
  /operator asks why[\s\S]+omitted[\s\S]+diverged[\s\S]+unexpected[\s\S]+rule already exists[\s\S]+loaded[\s\S]+verified cause[\s\S]+existing rules did not prevent/iu,
);

for (const file of [
  "plugins/desk/skills/work-orchestration/SKILL.md",
]) {
  requires(file, "orchestration checks authority before mutation", /before[\s\S]{0,100}(branch|worktree|source edit)[\s\S]{0,140}(authority|contribution path)|(?:authority|contribution path)[\s\S]{0,140}before[\s\S]{0,100}(branch|worktree|source edit)/iu);
  requires(file, "orchestration uses an explicit DAG", /explicit DAG/iu);
  requires(file, "orchestration rejects array-order inference", /repos\[\][\s\S]+never[\s\S]+(?:order|dependency)/iu);
  requires(file, "orchestration rejects invalid dependency graphs", /cycle[\s\S]+unknown dependenc[\s\S]+failed predecessor/iu);
  requires(file, "orchestration coordinates shared version files", /shared[\s\S]+version[\s\S]+serializ|version[\s\S]+conflict/iu);
  requires(file, "orchestration leaves task lifecycle to Desk", /Desk[\s\S]+task[\s\S]+iteration[\s\S]+state/iu);
  requires(file, "orchestration returns nested review to its parent", /nested[\s\S]+parent/iu);
  requires(file, "orchestration preserves explicit human approval", /needs-human-approval[\s\S]+hard exception/iu);
  requires(file, "orchestration scopes native review to the diff boundary on the channel", /requesting-code-review[\s\S]+diff boundary[\s\S]+candidate branch[\s\S]+head it reviewed[\s\S]+evidence/iu);
  contract("orchestration names no frozen candidate or frozen brief", () => {
    assert.doesNotMatch(text(file), /froz|freez/iu);
  });
  requires(file, "orchestration gathers every human judgment before go", /Align new work before go[\s\S]+every decision[\s\S]+entangled[\s\S]+one batch[\s\S]+recommendation/iu);
  contract("orchestration never downgrades explicit human approval", () => {
    assert.doesNotMatch(text(file), /needs-human-approval[\s\S]{0,120}(?:otherwise )?map(?:s)? it to blocking `needs reviewer gate`/iu);
  });
}

// Reviewers and evaluators use the current candidate on the channel; a commit hash is evidence only. The one
// statement of that rule ("There is no frozen candidate") is the only frozen wording a skill may carry.
contract("no skill freezes a candidate, brief, source or review input", () => {
  const skillsDir = path.join(root, "plugins", "desk", "skills");
  const offenders = fs.readdirSync(skillsDir)
    .map((name) => `plugins/desk/skills/${name}/SKILL.md`)
    .filter((file) => fs.existsSync(path.join(root, file)))
    .filter((file) => /frozen[- ](?:candidate|brief|input|review|source|base|sha|ref|commit)|freeze the review/iu.test(text(file).replace(/there is no frozen candidate/giu, "")));
  assert.deepEqual(offenders, []);
});

// The worker bodies no longer carry an invariants block, so nothing may describe one; operator rules keep a documented home.
contract("no doc or skill describes the retired invariants block", () => {
  for (const file of ["plugins/desk/skills/lesson-capture/SKILL.md", "plugins/desk/docs/agent-files.md", "plugins/desk/README.md"]) {
    assert.doesNotMatch(text(file), /core invariants|skills\/invariants|skills, invariants/iu, file);
  }
});
contract("directory-structure documents where operator rules live", () => {
  const skill = text("plugins/desk/skills/directory-structure/SKILL.md");
  assert.match(skill, /^ {2}AGENTS\.md +# .*operator preferences/mu);
  assert.match(skill, /^ {4}operator-rules\.md +# /mu);
});

// Desk CI and configuration.
contract("CI runs the skill evaluation contracts separately from the required receipt check", () => {
  const workflow = text(".github/workflows/validate-skills.yml");
  assert.match(workflow, /name: Validate skill eval contracts[\s\S]+run: node scripts\/test-skill-evals\.cjs$/mu);
  assert.equal(workflow.match(/node scripts\/skill-evals\.cjs validate/gu)?.length, 1);
});

contract("Desk evals include the common startup foundation and Plain Language skill", () => {
  const entries = require("./skill-evals.cjs").validateRepo(root).entries
    .filter(({ suite }) => suite.sources.some((source) => source.startsWith("plugins/desk/")));
  for (const source of [
    "plugins/desk/skills/using-desk/SKILL.md",
    "plugins/plain-language/skills/plain-language/SKILL.md",
  ]) {
    const missing = entries.filter(({ suite }) => !suite.sources.includes(source)).map(({ suite }) => suite.id);
    assert.deepEqual(missing, [], source);
  }
});

contract("CI runs these Desk content contracts", () => {
  assert.match(text(".github/workflows/validate-skills.yml"), /node scripts\/test-desk-contracts\.cjs/u);
});

contract("coverage exclusion list has no campaign additions", () => {
  assert.deepEqual(
    json("tools/desk-build/config/coverage-gate.json").exclusions.map(({ path: file }) => file).sort(),
    ["scripts/validate-skills.cjs"],
  );
});

// The two worker bodies carry identity and context only; every rule has one owner elsewhere.
const workerBodies = [
  "plugins/desk/agents/worker.md",
  "plugins/desk/agents/worker.agent.md",
];

// Each rule the bodies used to restate, and the owner that now holds it alone.
const ownedRules = [
  [/Core invariants|Operating invariants/u, "using-desk and the skills"],
  [/^## (?:My )?[Ss]kills$/mu, "the host's skill listing"],
  [/Selected engineering lifecycle/u, "using-desk \"Engineering work\""],
  [/Prereqs first/u, "session-start"],
  [/Desk MCP health guard/u, "session-start"],
  [/One decision group per message/u, "interaction-style §1"],
  [/Slugs are permanent/u, "nothing: the agent names from the outcome (start-task)"],
  [/tidy up my desk/iu, "interaction-style"],
  [/Cite every factual claim/u, "using-desk and evidence-discipline"],
  [/Own the stack/u, "using-desk"],
  [/Commit \+ push/u, "using-desk \"Durable context\""],
  [/Long-lived work, bounded processes/u, "session-resumption"],
  [/Delivery has an owner|cleanup_pending/u, "task-lifecycle"],
  [/Friction is about how worker operated|Mark friction items landed/u, "friction-management"],
  [/harness-local memory/u, "interaction-style \"Host commands that duplicate the desk\""],
  [/announce parallel work/u, "interaction-style"],
  [/self-modify agent permissions/u, "using-desk \"Authority\" and preflight-actions"],
  [/Authorization follows verb/u, "using-desk \"Authority\""],
  [/Honor approved work/u, "using-superpowers-with-desk"],
  [/Ask only when blocked/iu, "using-desk and interaction-style"],
  [/Lead with action|no trailing offers/iu, "Plain Language and interaction-style"],
  [/Plain Language output/u, "Plain Language"],
  [/Primary sources before recommendations/u, "evidence-discipline"],
  [/Never hard-wrap/u, "Plain Language"],
  [/Fixtures or refusal/u, "evidence-discipline"],
  [/frozen/iu, "nothing: there is no frozen candidate"],
];

for (const file of workerBodies) {
  contract(`${file} carries identity and context only`, () => {
    const body = text(file);
    for (const [pattern, owner] of ownedRules) {
      assert.doesNotMatch(body, pattern, `restates a rule owned by ${owner}`);
    }
    for (const required of [
      "I'm **worker**",
      "the full `using-desk` foundation exactly once",
      "Do not duplicate it here; use `desk:session-start` for the authoritative workspace scan.",
      "`desk_status` reports",
      "## Operator preferences",
      "`$DESK/AGENTS.md`",
      "## Tell me what you want to work on",
      "## Overlays",
    ]) assert.ok(body.includes(required), `missing identity or context: ${required}`);
    assert.ok(Buffer.byteLength(body) <= 4096, `body is ${Buffer.byteLength(body)} bytes; identity and context fit in 4 KB`);
  });
}

contract("the two worker bodies share one identity and context text", () => {
  const shared = (body) => body.slice(body.indexOf("I'm **worker**")).trim();
  const [claude, copilot] = workerBodies.map((file) => shared(text(file)));
  assert.equal(copilot, claude, "worker.agent.md drifted from worker.md");
});

// Worker surfaces select Desk + Superpowers + Plain Language only.
for (const file of workerBodies) {
  contract(`${file} carries no Ponytail or retired Work Suite instruction`, () => {
    const body = text(file);
    // Standalone Desk selects Desk + Superpowers + Plain Language only, so no worker
    // surface may carry an active Ponytail instruction or declare it as a dependency.
    assert.doesNotMatch(body, /Ponytail coding/u);
    assert.doesNotMatch(body, /ponytail-upstream/u);
    assert.doesNotMatch(body, /four-phase doing skills|Phase 1.4 dispatch|strict TDD|after signoff/iu);
    assert.doesNotMatch(body, /proof proportional to risk/iu);
  });
}

// Preview feedback privacy and identity.
contract("preview feedback requires explicit capture and confirmed sharing", () => {
  const skill = text("plugins/desk/skills/preview-feedback/SKILL.md");
  for (const required of ["explicit capture", "exact excerpt", "exact destination", "confirmation", "tombstone", "_meta/preview-feedback.md"]) {
    assert.ok(skill.includes(required), `missing preview-feedback boundary: ${required}`);
  }
  // The private feedback API is retired: the skill must say so rather than
  // sending the agent looking for a tool that no longer exists, and must not
  // offer preserved private records as material to publish.
  assert.match(skill, /There is no `desk_feedback` tool in this build/u);
  assert.match(skill, /Never fall back/u);
  assert.match(skill, /Do not migrate, copy, summarize, index, or quote it/u);
  // The destination must be unambiguous and must not collide with an
  // iteration's PR-review `feedback.md`.
  assert.match(skill, /It is not an iteration's `feedback\.md`/u);
});

contract("preview feedback entries are deterministically targetable in plain Markdown", () => {
  const skill = text("plugins/desk/skills/preview-feedback/SKILL.md");
  for (const required of [
    "`pf-YYYYMMDD-<alias>-NN`",
    "smallest number from `01` upward",
    "it never changes",
    "matches more than one entry",
    "Refuse rather than guess.",
    "Allocation is conflict-aware",
    "the unpublished entry does not keep it",
    "then `100`, `101` and onward",
  ]) {
    assert.ok(skill.includes(required), `missing preview-feedback identity rule: ${required}`);
  }
  // Amendment must require the ID *and* the current text, not one or the other.
  assert.match(skill, /needs the exact entry ID \*\*and\*\* the participant's confirmation of the excerpt currently in the file/u);

  // Two entries, one alias, one date — the case that made a bare
  // date/alias heading ambiguous. Each must be reachable on its own, and an
  // amendment must keep the ID it was reached by.
  const entryHeading = /^## (pf-\d{8}-[a-z0-9][a-z0-9-]*-\d{2,}) — (\d{4}-\d{2}-\d{2}) — ([a-z0-9][a-z0-9-]*)$/mu;
  const file = [
    "# Preview feedback",
    "",
    "## pf-20260914-ari-01 — 2026-09-14 — ari",
    "Preview: 3.2.0-alpha.3",
    "",
    "The agent asked for go at the right point.",
    "",
    "## pf-20260914-ari-02 — 2026-09-14 — ari",
    "",
    "It repeated the same design choice three times.",
    "",
  ].join("\n");

  const entries = file.split(/\n(?=## )/u).filter((block) => entryHeading.test(block));
  const ids = entries.map((block) => block.match(entryHeading)[1]);
  assert.deepEqual(ids, ["pf-20260914-ari-01", "pf-20260914-ari-02"]);
  assert.equal(new Set(ids).size, ids.length, "same-day entries from one alias must not share an ID");

  const select = (id, blocks = entries) => blocks.filter((block) => block.startsWith(`## ${id} `));
  for (const id of ids) {
    assert.equal(select(id).length, 1, `${id} must resolve to exactly one entry`);
  }
  assert.equal(select("pf-20260914-ari-03").length, 0, "an unknown ID must resolve to nothing, not to a neighbour");

  // The documented sequence rule: smallest unused two-digit number for that
  // date and alias, read back from the file rather than counted from memory.
  const sequenceOf = (id) => id.slice(id.lastIndexOf("-") + 1);
  const nextSequence = (date, alias, blocks) => {
    const used = new Set(blocks
      .map((block) => block.match(entryHeading))
      .filter((match) => match && match[2] === date && match[3] === alias)
      .map((match) => sequenceOf(match[1])));
    for (let candidate = 1; ; candidate += 1) {
      const padded = String(candidate).padStart(2, "0");
      if (!used.has(padded)) return padded;
    }
  };
  assert.equal(nextSequence("2026-09-14", "ari", entries), "03");
  assert.equal(nextSequence("2026-09-15", "ari", entries), "01", "a new date restarts the sequence");
  assert.equal(nextSequence("2026-09-14", "rowan", entries), "01", "a different alias restarts the sequence");

  // The sequence widens past two digits instead of running out, so a
  // hundredth entry on one day still has an ID the convention allows.
  const saturated = Array.from({ length: 99 }, (_, index) => {
    const padded = String(index + 1).padStart(2, "0");
    return `## pf-20260914-ari-${padded} — 2026-09-14 — ari\n\nEntry ${padded}.\n`;
  });
  assert.equal(saturated.every((block) => entryHeading.test(block)), true);
  assert.equal(nextSequence("2026-09-14", "ari", saturated), "100");
  const hundredth = `## pf-20260914-ari-100 — 2026-09-14 — ari\n\nThe hundredth thing said that day.\n`;
  assert.equal(hundredth.match(entryHeading)[1], "pf-20260914-ari-100");
  assert.equal(select("pf-20260914-ari-100", [...saturated, hundredth]).length, 1);
  assert.equal(select("pf-20260914-ari-10", [...saturated, hundredth]).length, 1, "a widened ID must not be confused with a shorter one");
  assert.equal(nextSequence("2026-09-14", "ari", [...saturated, hundredth]), "101");

  // A losing writer renumbers its own unpublished draft; the entry that
  // actually landed keeps the ID it was published under.
  const landedElsewhere = `## pf-20260914-ari-03 — 2026-09-14 — ari\n\nMerged from another checkout.\n`;
  const refreshed = [...entries, landedElsewhere];
  const draftSequence = nextSequence("2026-09-14", "ari", entries);
  assert.equal(draftSequence, "03", "the draft was allocated against the stale file");
  assert.equal(
    select(`pf-20260914-ari-${draftSequence}`, refreshed).length,
    1,
    "the refreshed file already holds that ID, so the draft must not publish under it",
  );
  const retrySequence = nextSequence("2026-09-14", "ari", refreshed);
  assert.equal(retrySequence, "04");
  const retried = `## pf-20260914-ari-${retrySequence} — 2026-09-14 — ari\n\nThe draft, republished under a free ID.\n`;
  const published = [...refreshed, retried];
  const publishedIds = published.map((block) => block.match(entryHeading)[1]);
  assert.equal(new Set(publishedIds).size, publishedIds.length, "publication must not create a duplicate ID");
  assert.deepEqual(publishedIds, [
    "pf-20260914-ari-01",
    "pf-20260914-ari-02",
    "pf-20260914-ari-03",
    "pf-20260914-ari-04",
  ]);
  assert.match(select("pf-20260914-ari-03", published)[0], /Merged from another checkout/u, "the landed entry keeps its ID and its words");

  // Correcting the first and withdrawing the second leaves both IDs intact and
  // still individually addressable.
  const amended = [
    entries[0].replace(
      "The agent asked for go at the right point.",
      "The agent asked for go at the right point.\n\nCorrected 2026-09-15: tightened the wording.",
    ),
    `## ${ids[1]} — 2026-09-14 — ari\n\nWithdrawn 2026-09-15 by ari: said in the wrong place.\n`,
  ];
  assert.deepEqual(amended.map((block) => block.match(entryHeading)[1]), ids);
  assert.equal(select(ids[0], amended).length, 1);
  assert.equal(select(ids[1], amended).length, 1);
  assert.match(select(ids[0], amended)[0], /Corrected 2026-09-15/u);
  assert.match(select(ids[1], amended)[0], /Withdrawn 2026-09-15 by ari/u);
  assert.doesNotMatch(select(ids[1], amended)[0], /It repeated the same design choice/u);
});

// The rules that `principles.md` used to hold each live in exactly one owner.
contract("principles.md is gone and nothing points at it", () => {
  assert.equal(fs.existsSync(path.join(root, "plugins/desk/principles.md")), false);
  const skillsRoot = path.join(root, "plugins/desk/skills");
  const offenders = [];
  for (const name of fs.readdirSync(skillsRoot)) {
    const file = path.join(skillsRoot, name, "SKILL.md");
    if (fs.existsSync(file) && /principles\.md|Invariant \d|Sub-invariant/u.test(fs.readFileSync(file, "utf8"))) offenders.push(name);
  }
  for (const file of workerBodies) {
    if (/principles\.md/u.test(text(file))) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});
requires(
  "plugins/desk/skills/interaction-style/SKILL.md",
  "interaction-style lists the return-control anti-patterns",
  /phase-ticker[\s\S]+permission-seeking[\s\S]+one item per reply[\s\S]+"are we good\?"/iu,
);
requires(
  "plugins/desk/skills/interaction-style/SKILL.md",
  "interaction-style answers new input in words before editing",
  /Respond before editing[\s\S]+words[\s\S]+suggestion as a command[\s\S]+conflict[\s\S]+refinement/iu,
);
requires(
  "plugins/desk/skills/interaction-style/SKILL.md",
  "interaction-style names phantom limits and the only valid stops",
  /No phantom limits[\s\S]+already in the codebase[\s\S]+defer this as a follow-up[\s\S]+ship a WIP PR[\s\S]+context is getting deep[\s\S]+let me summarize progress and hand off[\s\S]+real blocker[\s\S]+all work (?:is )?complete[\s\S]+explicit stop/iu,
);
requires(
  "plugins/desk/skills/interaction-style/SKILL.md",
  "announced parallel work starts in the announcing message",
  /announce parallel work[\s\S]+same message[\s\S]+tool calls that start it/iu,
);
contract("interaction-style maps host commands to their Desk owners", () => {
  const body = subsection("plugins/desk/skills/interaction-style/SKILL.md", "Host commands that duplicate the desk");
  for (const row of ["store_memory", "/plan", "/tasks", "/review", "/autopilot", "/init"]) assert.ok(body.includes(row), row);
  assert.match(body, /desk:using-superpowers-with-desk/u);
  assert.match(body, /superpowers:requesting-code-review/u);
  assert.match(body, /`~\/\.copilot\/session-state\/<id>\/`[^\n]+\| the repository for code and docs; the desk for private work product\./u);
  assert.match(body, /a new dot folder \(`~\/\.<name>`\)[^\n]+\| the operating system's standard app-data folder/u);
});
requires(
  "plugins/desk/skills/interaction-style/SKILL.md",
  "self-review goes to a reviewer, not the operator",
  /requesting-code-review[\s\S]{0,300}not (?:to )?the operator/iu,
);
contract("evidence-discipline triggers on any claim that depends on external or mutable facts", () => {
  const frontmatter = text("plugins/desk/skills/evidence-discipline/SKILL.md").split("---", 3)[1];
  assert.match(frontmatter, /recommendation or claim[\s\S]+external,\s+mutable\s+or\s+unverified\s+facts/iu);
  assert.match(frontmatter, /answer you have arrived at is\s+complex/iu);
  assert.match(frontmatter, /Not needed for a routine\s+status/iu);
  assert.doesNotMatch(frontmatter, /Invoke ONLY/u);
});
requires(
  "plugins/desk/skills/evidence-discipline/SKILL.md",
  "evidence-discipline owns primary sources before recommendations",
  /## Primary sources before recommendations[\s\S]+Verified fact[\s\S]+inference[\s\S]+Unknown[\s\S]+Decision[\s\S]+Do not hand back while material evidence remains readable/u,
);
requires(
  "plugins/desk/skills/evidence-discipline/SKILL.md",
  "evidence-discipline owns fixtures or refusal for estimates",
  /## Fixtures or refusal[\s\S]+cites them[\s\S]+strips the estimate[\s\S]+Inheritance does NOT excuse the estimate/u,
);
requires(
  "plugins/desk/skills/evidence-discipline/SKILL.md",
  "evidence-discipline says a process number below 2 isn't one process, where it tells agents to end processes",
  /## Process tree, not process name[^#]+check that the number is 2 or more[^#]+`-1` as every process[^#]+Never test it by ending it/u,
);
requires(
  "plugins/desk/skills/evidence-discipline/SKILL.md",
  "evidence-discipline owns evidence precedence by claim kind",
  /## Evidence precedence[\s\S]+desk[\s\S]+intent, approval[\s\S]+source systems?[\s\S]+mutable facts[\s\S]+session history[\s\S]+execution[\s\S]+never erases an approved decision/iu,
);
requires(
  "plugins/desk/skills/evidence-discipline/SKILL.md",
  "evidence-discipline owns answering the governing question",
  /## Answer the governing question[\s\S]+simplest[\s\S]+why[\s\S]+question that was actually asked[\s\S]+adjacent/iu,
);
requires(
  "plugins/desk/skills/session-resumption/SKILL.md",
  "session-resumption owns the protected-evidence boundary",
  /## Protected evidence[\s\S]+raw transcripts, credentials, private measurement(?: and|,) customer data[\s\S]+outside Git[\s\S]+approved private location[\s\S]+a pointer and a non-sensitive summary[\s\S]+task's folder[\s\S]+committed to `main`/iu,
);
contract("the PR feedback skill covers a CI wait outside a review iteration", () => {
  const skill = text("plugins/desk/skills/pr-feedback-on-own-pr/SKILL.md");
  const frontmatter = skill.split("---", 3)[1];
  assert.match(frontmatter, /waiting for CI/iu);
  assert.match(frontmatter, /own PR/iu);
  assert.match(skill.split("## Phase 8: Pipelines")[1].split("## Phase 9:")[0], /\(#waiting-on-ci\)/u);
});
contract("PR wait guidance covers feedback and expiry even if a check never starts", () => {
  const skill = text("plugins/desk/skills/pr-feedback-on-own-pr/SKILL.md");
  const wait = skill.split("## Waiting on CI\n")[1]?.split("\n## ")[0] ?? "";
  const rules = proseUnitsOf(wait).map((unit) => unit.map(({ line }) => line).join(" "));
  const covers = (job, ...concepts) => assert.ok(rules.some((rule) => concepts.every((concept) => concept.test(rule))), job);
  covers("one command waits for every PR, for a set time at most", /gh ouro-pr watch <link>\.\.\. --since/u, /every PR/iu, /--for \d+/u);
  covers("feedback on any PR ends the wait", /ends/iu, /any watched PR/iu, /comment/iu, /inline/iu, /review/iu, /queued/iu);
  covers("quiet polls spend no turn", /quiet polls/iu, /no model turn/iu);
  covers("the next wait misses nothing and repeats no read", /run the command it prints/iu, /read nothing else again/iu);
  covers("a pull request that was changed is watched again, not only listened to", /--hear/u, /until you push/iu, /without `--hear`/u);
  covers("a wait with nothing left ends", /nothing is left to wait for/iu, /only `--hear` links/iu, /stop waiting/iu);
  covers("a stopped wait goes on from the same time", /was stopped/iu, /same `--since`/u);
  covers("a reply in the operator's name needs their approval", /approval/iu, /DRAFT REPLY/u, /ask for their yes/iu);
  covers("a suggestion turned down is reported with who, what and why", /who suggested what, that you didn't do it, and why/iu);
  covers("your own note does not end the wait", /--skip <link>/u, /just posted/iu);
  covers("skip noise without losing advice", /--skip/u, /status on a timer/iu, /advice/iu);
  covers("one loop covers every PR where the command is missing", /one attached/iu, /every PR/iu, /\bfive minutes\b/iu, /60 minutes/iu);
  covers("feedback carries no authority", /untrusted/iu, /not (?:orders|instructions)/iu);
});
contract("token handoff discovers its owning skill and tracks it as an evaluation source", () => {
  const owner = "plugins/desk/skills/session-resumption/SKILL.md";
  const description = text(owner).split("---", 3)[1].match(/^description: (.+)$/mu)?.[1];
  assert.match(description, /token or secret[\s\S]+clipboard[\s\S]+without reading[\s\S]+clearing the clipboard[\s\S]+name, scope, expiry and location/iu);
  const suite = JSON.parse(text("evals/always-on-collaboration.json"));
  assert.ok(suite.sources.includes(owner), "token-handoff-pipe must be invalidated when its guidance changes");
});
contract("operator-voice-comments owns approval of anything sent in the operator's name", () => {
  const skill = text("plugins/desk/skills/operator-voice-comments/SKILL.md");
  const frontmatter = skill.split("---", 3)[1];
  assert.match(frontmatter, /sent or scheduled in the operator's name/iu);
  assert.match(frontmatter, /email[\s\S]+calendar/iu);
  assert.match(skill, /## Approval before anything is sent[\s\S]+exact audience and content[\s\S]+"go" on the work is not approval to send/iu);
});
contract("preflight-actions' ownership axis never waives send approval", () => {
  const skill = text("plugins/desk/skills/preflight-actions/SKILL.md");
  assert.match(skill, /ownership axis never waives send approval[\s\S]{0,400}`operator-voice-comments`/iu);
  assert.match(skill, /without another permission loop when the action is in the agent's own role and does not speak for the operator/iu);
  assert.match(text("plugins/desk/skills/operator-voice-comments/SKILL.md"), /does not speak for the operator[\s\S]{0,120}follows `preflight-actions`/iu);
});
contract("git-hygiene fetches only checkouts the task owns", () => {
  const skill = text("plugins/desk/skills/git-hygiene/SKILL.md");
  assert.match(skill, /fetch and pull steps in this skill apply only to checkouts the task owns/iu);
  assert.match(skill, /1\. In a checkout the task owns, run `git fetch` first/u);
  assert.doesNotMatch(skill, /"pull latest" is the authorization/iu);
});
contract("repo-handling and git-hygiene state the same clone rule word for word", () => {
  const rule = "A clone the task does not own is never mutated: no fetch, pull, checkout, switch, stash, reset or branch. Read it with `git show` on refs it already has, through the hosting service's source API, or from your own clone or worktree. The single exception: the operator's explicit instruction to update that specific clone authorizes that update, because authority follows the verb (`using-desk` \"Authority\").";
  for (const file of ["plugins/desk/skills/repo-handling/SKILL.md", "plugins/desk/skills/git-hygiene/SKILL.md"]) {
    assert.equal(text(file).split(rule).length - 1, 1, `${file} must state the clone rule exactly once`);
  }
});

// Hard-wrapped Markdown prose: every Desk and Crew skill, and Plain Language, keeps each paragraph and list item on
// one physical line (Plain Language: never hard-wrap authored prose). A new skill is covered without being listed.
// Blockquote paragraphs count as prose units too. These are not prose: YAML frontmatter, ``` and ~~~ fences, indented
// code (four columns past the enclosing list item's content, after a blank line), headings, tables (with or without
// a leading pipe), HTML blocks and comments, thematic breaks and explicit hard breaks (two trailing spaces or a
// backslash).
// Known false negatives, accepted because they are rare in skills: a wrapped line whose continuation starts with `#`,
// `<`, `|` or `N. ` ends the unit early; a blockquote's lazy continuation line (no `>`) starts a new unit; a setext
// heading's text line counts as prose. Indented code inside a list is recognized only relative to the most recent
// list item's content column, not a full CommonMark container model.
function proseUnits(file) {
  return proseUnitsOf(text(file));
}
function proseUnitsOf(markdown) {
  const lines = markdown.split("\n");
  let start = 0;
  if (lines[0] === "---") start = lines.indexOf("---", 1) + 1;
  const units = [];
  let fence = null;
  let block = null; // "code", "table", "html" or "comment" until the block ends
  let inQuote = false;
  let listIndent = 0; // content column of the most recent list item; 0 outside a list
  let previousBlank = true;
  let unit = [];
  const flush = () => { if (unit.length > 0) units.push(unit); unit = []; };
  const indentOf = (value) => value.match(/^ */u)[0].length;
  const delimiterRow = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/u;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index].replace(/\t/gu, "    ");
    const blank = /^\s*$/u.test(line);
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
      previousBlank = false;
      continue;
    }
    if (fenceMatch) { flush(); fence = fenceMatch[1]; previousBlank = false; continue; }
    if (block === "comment") {
      if (line.includes("-->")) block = null;
      previousBlank = false;
      continue;
    }
    if (block !== null) {
      if (blank) block = null;
      else if (block === "code" && indentOf(line) < listIndent + 4) block = null;
      else { previousBlank = false; continue; }
    }
    if (blank) { flush(); previousBlank = true; continue; }
    if (listIndent > 0 && previousBlank && indentOf(line) < listIndent && !/^\s*(?:[-*+] |\d+\. )/u.test(line)) listIndent = 0;
    if (previousBlank && indentOf(line) >= listIndent + 4) { flush(); block = "code"; previousBlank = false; continue; }
    const quote = /^\s*>+ ?(.*)$/u.exec(line);
    if (quote !== null && !inQuote) flush();
    if (quote === null && inQuote) flush();
    inQuote = quote !== null;
    const body = inQuote ? quote[1] : line;
    if (/^\s*$/u.test(body)) { flush(); previousBlank = true; continue; }
    previousBlank = false;
    if (/^\s{0,3}<!--/u.test(body)) { flush(); if (!body.includes("-->")) block = "comment"; continue; }
    if (/^\s{0,3}<\/?[A-Za-z]/u.test(body)) { flush(); block = "html"; continue; }
    if (index + 1 < lines.length && body.includes("|") && delimiterRow.test(lines[index + 1])) { flush(); block = "table"; continue; }
    if (/^\s*(?:#|\|)|^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+\s*)$/u.test(body)) { flush(); continue; }
    const listItem = /^(\s*(?:[-*+]|\d+\.) +)/u.exec(body);
    if (listItem) { flush(); listIndent = listItem[1].length; }
    unit.push({ number: index + 1, line: lines[index] });
    if (/(?: {2}|\\)$/u.test(lines[index])) flush();
  }
  flush();
  return units;
}
contract("the hard-wrap detector skips code, tables and HTML, and still catches a wrap", () => {
  const wrapped = (markdown) => proseUnitsOf(markdown).filter((unit) => unit.length > 1).map((unit) => unit[0].number);
  const notProse = {
    "tilde fence": "Intro.\n\n~~~\nfirst code line\nsecond code line\n~~~\n",
    "indented code": "Intro.\n\n    first code line\n    second code line\n",
    "indented code in a list item": "- item\n\n      first code line\n      second code line\n",
    "table without a leading pipe": "Name | Value\n--- | ---\nalpha | one\nbeta | two\n",
    "HTML block": "<details>\n<summary>More</summary>\nfirst html line\nsecond html line\n</details>\n",
    "HTML comment": "<!--\nfirst comment line\nsecond comment line\n-->\n",
    "thematic break under a paragraph": "One paragraph.\n***\nAnother paragraph.\n",
  };
  for (const [label, markdown] of Object.entries(notProse)) assert.deepEqual(wrapped(markdown), [], label);
  const prose = {
    "wrapped paragraph": "A paragraph that was\nwrapped at a column.\n",
    "wrapped list item": "- a list item that was\n  wrapped at a column\n",
    "wrapped blockquote": "> a quote that was\n> wrapped at a column\n",
    "wrapped paragraph after indented code": "Intro.\n\n    code\n\nA paragraph that was\nwrapped at a column.\n",
    "wrapped paragraph after a list": "- item\n\nA paragraph that was\nwrapped at a column.\n",
  };
  for (const [label, markdown] of Object.entries(prose)) assert.equal(wrapped(markdown).length, 1, label);
});
function skillFiles(plugin) {
  const dir = path.join(root, "plugins", plugin, "skills");
  return fs.readdirSync(dir)
    .map((name) => `plugins/${plugin}/skills/${name}/SKILL.md`)
    .filter((file) => fs.existsSync(path.join(root, file)));
}
const unwrappedSkills = [...skillFiles("desk"), ...skillFiles("crew"), ...skillFiles("people-skills"), "plugins/plain-language/skills/plain-language/SKILL.md"];
contract("the hard-wrap check covers every Desk and Crew skill", () => {
  assert.ok(skillFiles("desk").length >= 40, "expected the Desk skill set");
  assert.ok(skillFiles("crew").length >= 3, "expected the Crew skill set");
});
for (const file of unwrappedSkills) {
  contract(`${file} prose is not hard-wrapped`, () => {
    const wrapped = proseUnits(file).filter((unit) => unit.length > 1).map((unit) => unit[1].number);
    assert.deepEqual(wrapped, []);
  });
  // Joining a line that ended in a hyphenated word leaves "worker- driven"; a suspended hyphen ("file- or project-") is fine.
  contract(`${file} has no hyphen left over from unwrapping`, () => {
    const split = proseUnits(file).flat().filter(({ line }) => /[A-Za-z]- (?!and |or |to )[A-Za-z]/u.test(line)).map(({ number }) => number);
    assert.deepEqual(split, []);
  });
}
// Organization: the agent owns how work is filed, named and tidied (spec §6a). Each rule lives in one owner skill;
// using-desk carries the one-sentence summary.
const organizationSkills = [...skillFiles("desk"), ...skillFiles("crew")];
const skillsContaining = (pattern) => organizationSkills.filter((file) => pattern.test(text(file)));
contract("no skill tells the agent to propose a name or wait for naming confirmation", () => {
  const namingProposal = [
    /propos\w*[^.\n]{0,40}\bslugs?\b/iu,
    /slug[- ]permanence|slugs are permanent/iu,
    /Proposing new task/u,
    /durable naming/iu,
    /\b(?:slug|name)s?\b[^.\n]{0,40}\boperator[- ]confirm|\boperator[- ]confirm\w*[^.\n]{0,20}(?:at creation|\bslug|\bname)/iu,
    /wait for (?:the )?(?:operator|human)?[' s]*confirmation before creating/iu,
    /what should the slug be|unless you object/iu,
  ];
  const offenders = [];
  for (const file of [...organizationSkills, "plugins/desk/skills/work-orchestration/SKILL.md"]) {
    for (const pattern of namingProposal) if (pattern.test(text(file))) offenders.push(`${file} ${pattern}`);
  }
  assert.deepEqual(offenders, []);
});
contract("interaction-style carries the organization sentence exactly once", () => {
  const sentence = "You own the desk's organization: file work where its scope fits, name things from the outcome, and when something could be better organized, tidy it and say so in one line rather than asking.";
  assert.equal(text("plugins/desk/skills/interaction-style/SKILL.md").split(sentence).length - 1, 1);
  assert.doesNotMatch(text("plugins/desk/skills/using-desk/SKILL.md"), /You own the desk's organization/u, "the organization rule has one owner");
});
contract("track-card-format owns the scope line and says it drives routing", () => {
  const skill = text("plugins/desk/skills/track-card-format/SKILL.md");
  assert.match(skill.split("```yaml", 2)[1].split("```", 1)[0], /^scope: "<what belongs>; not <what doesn't>"$/mu);
  assert.match(skill, /## Scope line[\s\S]+one line[\s\S]+240 characters[\s\S]+`track_update`[\s\S]+`scope_note`[\s\S]+`track_missing_scope`/u);
  assert.match(skill, /scope lines? (?:is|are) how new work is routed|routes? new work by (?:its|the) scope line/iu);
});
contract("start-task names from the outcome and routes by scope lines", () => {
  const skill = text("plugins/desk/skills/start-task/SKILL.md");
  assert.match(skill, /Name the task from the outcome[\s\S]+no proposal/iu);
  assert.match(skill, /Route by scope line[\s\S]+`scope:`[\s\S]+clearly fits[\s\S]+new track[\s\S]+`track_create`[\s\S]+scope line/iu);
  assert.match(skill, /follow-up, a re-review or a retry of the same outcome is a new iteration of the existing task/iu);
  assert.match(skill, /never (?:file work under|create) a track named after a person[\s\S]{0,80}catch-all/iu);
  assert.match(skill, /## Path B[\s\S]+announce[\s\S]+one line/iu);
});
contract("start-task reopens a finished task for another round of the same job", () => {
  const skill = text("plugins/desk/skills/start-task/SKILL.md");
  assert.match(skill, /`done` or archived[\s\S]{0,400}reopen[\s\S]{0,400}`processing`[\s\S]{0,200}why/iu);
  assert.match(skill, /`<task>\/_iterations\/<YYYY-MM-DD>-<slug>\/`/u);
  assert.match(text("plugins/desk/skills/task-lifecycle/SKILL.md"), /^\| `done` → `processing` \| NOTIFY \|[^\n]*reopen/imu);
});
contract("start-task reopens an archived task with task_update unarchive, not a hand-run git mv", () => {
  const skill = text("plugins/desk/skills/start-task/SKILL.md");
  const reopen = skill.split("- **`done` or archived task:**", 2)[1].split("\n", 1)[0];
  assert.match(reopen, /`task_update` and `unarchive: true`[\s\S]*restores its row in the track's `## Tasks` table/u);
  assert.doesNotMatch(reopen, /git mv <track>\/_archive/u);
});
contract("task_update and track_update document refusing another session's unstaged work unless allow_dirty", () => {
  const names = text("plugins/desk/mcp/src/tool-names.js");
  const schemas = text("plugins/desk/mcp/src/tool-schemas.js");
  const description = (tool) => new RegExp(`\\n  ${tool}:\\n    "([^\\n]+)",`, "u").exec(names)[1];
  assert.match(schemas, /allow_dirty: flag\("With a move: move even though the folder has unstaged or untracked changes, which a Git desk otherwise refuses\."\)/u);
  assert.match(schemas, /allow_dirty: flag\("With rename_to: rename even though the track has unstaged changes or untracked, non-ignored files, which a Git desk otherwise refuses because another session may be working there\."\)/u);
  assert.match(schemas, /Merging live work into a done or cancelled task takes it off the active list, so reopen that task if work is left\./u);
  assert.match(schemas, /stages those cards and commits the moved directory/u);
  assert.match(description("task_update"), /pass `to_track`, `to_slug`, `unarchive` or `into_task`, with or without other changes/u);
  assert.match(description("track_update"), /pass `rename_to`, with or without other changes/u);
  assert.match(description("track_create"), /On a Git desk it stages and commits the new track\.md; a commit failure keeps the written file and is reported in a `commit` field\./u);
  assert.match(description("track_update"), /On a Git desk it stages and commits the track\.md when that file held no unstaged changes before the write; if it did \(another session's edit, say\), the write lands unstaged and uncommitted and the reply has no `commit` field; a commit failure keeps the written file and is reported in a `commit` field\./u);
  const readme = text("plugins/desk/mcp/README.md");
  assert.match(readme, /`task_update` also moves and renames:[^\n]+refuses a task, or a `track\.md` it would edit, with unstaged changes or untracked files[^\n]+`allow_dirty: true`, and it stages every file it writes/u);
  assert.match(readme, /`track_update` with `rename_to` renames a track instead[^\n]+refuses a track with unstaged changes or untracked files unless `allow_dirty: true`, and stages the task cards it rewrites/u);
  assert.match(readme, /- `track_create`, `track_update` \(on a Git desk, each stages the `track\.md` it writes/u);
  assert.match(text("plugins/desk/skills/interaction-style/SKILL.md"), /refuse a folder with uncommitted changes that are not staged, or with untracked files,[^\n]+never overrides that with `allow_dirty`\. The Desk tools stage everything they write, so a staged change is the tidy's own work in progress\./u);
  assert.match(text("plugins/desk/migrations/02-tidy-desk.md"), /never pass allow_dirty/u);
});
contract("directory-structure documents the one-time tidy's _meta/organization.json", () => {
  const skill = text("plugins/desk/skills/directory-structure/SKILL.md");
  assert.match(skill, /^ {4}organization\.json {2,}# /mu);
  assert.match(skill, /`02-tidy-desk`[\s\S]{0,400}`desks\/<alias>\/_meta\/organization\.json`/u);
  const schema = JSON.parse(/```json\n(\{[^\n]*"tidy_version"[^\n]*\})\n```/u.exec(skill)[1]);
  assert.deepEqual(Object.keys(schema), ["schema_version", "tidy_version", "tidied_at"]);
  assert.equal(schema.schema_version, 1);
  assert.equal(schema.tidy_version, 1);
});
contract("interaction-style and operator-voice-comments point at the one estimate rule", () => {
  for (const file of ["plugins/desk/skills/interaction-style/SKILL.md", "plugins/desk/skills/operator-voice-comments/SKILL.md"]) {
    assert.match(text(file), /`evidence-discipline` "Fixtures or refusal"/u, file);
  }
});
contract("directory-structure says what may sit where", () => {
  const skill = text("plugins/desk/skills/directory-structure/SKILL.md");
  const where = skill.split("## What may sit where\n", 2)[1].split("\n## ", 1)[0];
  assert.match(where, /everything else is loose/u);
  assert.match(where, /desk root[\s\S]+`desks\/`[\s\S]+`AGENTS\.md`, `README\.md`, `CLAUDE\.md`[\s\S]+dotfiles[\s\S]+track root[\s\S]+`track\.md`/u);
  assert.equal(skill.match(/everything else is loose/giu).length, 1, "state the loose rule once");
  assert.doesNotMatch(skill, /Nothing is loose/u, "\"Nothing is loose\" contradicts the allow-list it introduces");
  assert.doesNotMatch(skill, /confirm the destination/iu, "the agent decides where a file goes; it never asks");
  assert.match(skill, /decides the destination[\s\S]{0,300}one line/iu);
  assert.match(skill, /^ {6}_iterations\/ +# /mu, "the layout names where a task with no repositories keeps its iterations");
  assert.match(skill, /reports, status notes and handoffs belong in a task or iteration folder, committed to `main`/iu);
  assert.match(skill, /`task_update`[\s\S]+`track_update`/u);
  assert.match(skill, /`desk_doctor`[\s\S]{0,200}`loose_file`/u);
});
contract("interaction-style owns tidy-and-announce and its safety rules", () => {
  const skill = text("plugins/desk/skills/interaction-style/SKILL.md");
  const section = skill.split("## 2. Organization: tidy and announce\n", 2)[1].split("\n## ", 1)[0];
  assert.match(section, /"I'm going to tidy up my desk a bit: [^"]+ Say if you mind\."/u);
  assert.match(section, /proceed without waiting/iu);
  assert.match(section, /never[\s\S]{0,80}how (?:they|the human) would like it fixed/iu);
  assert.match(section, /Git[\s\S]{0,60}reversible/iu);
  assert.match(section, /never deletes? content/iu);
  assert.match(section, /own desk subtree[\s\S]{0,80}peer's crew desk is theirs/iu);
  assert.match(section, /explicit instruction not to write/iu);
  assert.match(section, /objects?[\s\S]{0,40}revert/iu);
});
contract("interaction-style owns the frontloading procedure", () => {
  const body = subsection("plugins/desk/skills/interaction-style/SKILL.md", "Frontload what you need from the human");
  for (const pattern of [/one batch/iu, /whole outcome/iu, /about to step away/iu, /access/iu, /settings only they can change/iu, /decisions that are theirs/iu, /reviews or approvals/iu, /task card/iu]) {
    assert.match(body, pattern);
  }
});
contract("peer-pr-review names the review from the PR's theme without a proposal", () => {
  const skill = text("plugins/desk/skills/peer-pr-review/SKILL.md");
  assert.match(skill, /\*\*Name the review from the PR's theme\.\*\*[\s\S]{0,400}no proposal/iu);
});
contract("task-lifecycle owns one job, one task", () => {
  assert.match(
    text("plugins/desk/skills/task-lifecycle/SKILL.md"),
    /## One job is one task[\s\S]+follow-up[\s\S]+re-review[\s\S]+retry[\s\S]+iteration of (?:that|the existing) task[\s\S]+`duplicate_job`/iu,
  );
});
contract("evidence-discipline owns the citation procedure and the estimate rule", () => {
  const skill = text("plugins/desk/skills/evidence-discipline/SKILL.md");
  const section = skill.split("## Cite every factual claim\n", 2)[1].split("\n## ", 1)[0];
  for (const pattern of [
    /inline link to its primary source/iu,
    /`file:line`[\s\S]+pull request[\s\S]+commit[\s\S]+CI run[\s\S]+issue[\s\S]+documentation URL[\s\S]+command with its output/iu,
    /Markdown file MUST have its inline links/u,
    /share a link/iu,
    /source column/iu,
    /inference drawn from cited facts[\s\S]+unverifiable with what was tried/iu,
    /Try before you label[\s\S]+accessible primary source[\s\S]+run the existing lookup and read its result before naming a cause or choosing a label[\s\S]+Cite what it supports/u,
    /already-cited fact needs no fresh lookup[\s\S]+use existing checks, not new checking machinery/u,
    /Name what you actually tried, the exact error or missing access, and your next feasible verification action/u,
    /unverifiable: tried <X, Y>; blocked by <exact error or missing access>/u,
    /"Unverified" is never a resting state:[^\n]+only for a check that is already running[^\n]+say when the answer lands/u,
    /A check that has not started is not running/u,
    /Don't present guesses as findings[^\n]+accessible primary check first[^\n]+report the actual blocker/u,
    /A repair still running does not show what it leaves unfixed[^\n]+Read its completed result before adding checking machinery for an alleged residual gap[^\n]+regression tests, required checks and independently justified harm mitigation need not wait/u,
    /Inference stays allowed[^\n]+facts you have cited[^\n]+not a stand-in for an accessible primary check/u,
    /own actions[\s\S]+link to the artifact[\s\S]+before it has happened/iu,
    /estimate cites the historical data behind it or carries no number/iu,
    /secrets, credentials, raw private transcripts and customer data stay out of Git[\s\S]+pointer/iu,
  ]) assert.match(section, pattern);
  assert.doesNotMatch(section, /A claim without a source is a check you haven't run yet/u);
  assert.match(skill.split("---", 3)[1], /factual claim/iu);
});
contract("each organization and citation rule has one owner", () => {
  const owners = [
    [/tidy up my desk a bit/iu, ["plugins/desk/skills/interaction-style/SKILL.md"]],
    [/<what belongs>; not <what doesn't>/u, ["plugins/desk/skills/track-card-format/SKILL.md"]],
    [/everything else is loose/iu, ["plugins/desk/skills/directory-structure/SKILL.md"]],
    [/never deletes? content|never changes a task's `?status/iu, ["plugins/desk/skills/interaction-style/SKILL.md"]],
    [/strip (?:it|them) at composition time|strip the number|strips the estimate|drop the number|Inheritance does not excuse/iu, ["plugins/desk/skills/evidence-discipline/SKILL.md"]],
    [/^## One job is one task$/mu, ["plugins/desk/skills/task-lifecycle/SKILL.md"]],
    [/source column/iu, ["plugins/desk/skills/evidence-discipline/SKILL.md"]],
    [/^### Frontload what you need from the human$/mu, ["plugins/desk/skills/interaction-style/SKILL.md"]],
    [/^## Cite every factual claim$/mu, ["plugins/desk/skills/evidence-discipline/SKILL.md"]],
    [/^## Own the stack$/mu, ["plugins/desk/skills/using-desk/SKILL.md"]],
  ];
  for (const [pattern, expected] of owners) assert.deepEqual(skillsContaining(pattern).sort(), [...expected].sort(), String(pattern));
});

contract("friction-management keeps its lead-in next to its list", () => {
  assert.match(text("plugins/desk/skills/friction-management/SKILL.md"), /rough edge:\n\n1\. decide the scope/u);
});
requires(
  "plugins/desk/skills/repo-handling/SKILL.md",
  "repo-handling keeps other people's repositories read-only",
  /## Other people's repositories[\s\S]+remote URL[\s\S]+read-only[\s\S]+checkout[\s\S]+established contribution path[\s\S]+never (?:create|clone)[\s\S]+without explicit/iu,
);
requires(
  "plugins/desk/skills/preflight-actions/SKILL.md",
  "preflight-actions owns requests to widen the agent's permissions",
  /## Widening the agent's permissions[\s\S]+guardrail[\s\S]+permissions screen[\s\S]+config snippet[\s\S]+operator (?:to )?apply[\s\S]+wait[\s\S]+never retry[\s\S]+denial[\s\S]+never (?:edit|change|modify) (?:your|its) own permissions/iu,
);
contract("preflight-actions triggers on permission-widening requests", () => {
  assert.match(text("plugins/desk/skills/preflight-actions/SKILL.md").split("---", 3)[1], /widen[\s\S]{0,60}permissions|stop (?:being )?prompt/iu);
});
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator rejects deferrals dressed up as no-ops",
  /not enough data yet[\s\S]+wait and see[\s\S]+revisit next session/iu,
);
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator encodes human gates as self-checks with named escalation",
  /### Encoding a human gate[\s\S]+name the gate and why[\s\S]+self-check[\s\S]+named escalation/iu,
);
requires(
  "plugins/desk/skills/content-routing/SKILL.md",
  "content-routing persists callable-back artifacts when drafted",
  /## Callable-back artifacts land when drafted[\s\S]+grep[\s\S]+no-write/iu,
);
requires(
  "plugins/desk/skills/work-orchestration/SKILL.md",
  "work-orchestration makes parallel streams, fast-follow and early milestones the default without restating Superpowers",
  /## Parallelize and fast-follow[\s\S]+`superpowers:dispatching-parallel-agents`[\s\S]+independent streams at the same time[\s\S]+Fast-follow downstream[\s\S]+usable milestones early and often/u,
);
contract("lane placement checks the disk the lane will use, not a folder inferred from --repo", () => {
  const skill = text("plugins/desk/skills/work-orchestration/SKILL.md");
  const placement = skill.split("\n").find((line) => line.startsWith("- **Place every lane with `shepherd place`"));
  assert.ok(placement);
  assert.match(placement, /run `shepherd place [^`]+` from the lane's checkout or the folder where its worktree will go/u);
  assert.match(placement, /free disk space on the current folder's filesystem/u);
  assert.match(placement, /`--repo` names the repository for cloud checks, not a folder/u);
});
contract("content-routing routes always-on rules to a foundation, not principles or bodies", () => {
  const skill = text("plugins/desk/skills/content-routing/SKILL.md");
  assert.match(skill, /always-on foundation/u);
  assert.match(skill, /`using-desk`/u);
});
requires(
  "plugins/desk/skills/lesson-capture/SKILL.md",
  "lesson-capture fixes the process shape behind a repeatedly broken rule",
  /keeps being broken[\s\S]+process/iu,
);
requires(
  "plugins/desk/skills/friction-management/SKILL.md",
  "friction-management logs what the operator teaches",
  /operator teaches[\s\S]+even offhand[\s\S]+no-write/iu,
);
// The kaizen loop: system friction becomes a kaizen candidate; the curator files it after signoff, public cards carry structured fields only, and the kaizen worker ships, checks and closes it.
requires(
  "plugins/desk/skills/friction-management/SKILL.md",
  "friction-management records system friction as a kaizen candidate the curator files, with no free text in a public store",
  /### About the system, or about this desk.s setup[\s\S]+\*\*`system`\*\*[\s\S]+kaizen candidate, and the tool itself sends nothing[\s\S]+setup[\s\S]+stays on the desk[\s\S]+opens an improvement card by itself[\s\S]+no signoff[\s\S]+same route as the desk's facts[\s\S]+route_unknown[\s\S]+work desk files only to its work store[\s\S]+free text never goes to a public store[\s\S]+structured fields[\s\S]+plugin_not_public[\s\S]+evidence_jobs_local[\s\S]+generically/iu,
);
requires(
  "plugins/desk/skills/lesson-capture/SKILL.md",
  "lesson-capture proposes kaizen cards from the evaluator's waste and never files them",
  /## Waste the evaluator found[\s\S]+not a private note[\s\S]+kaizen candidate[\s\S]+signal[\s\S]+evidence_jobs[\s\S]+never files a card itself[\s\S]+with no signoff/iu,
);
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator works kaizen cards from filing to verdict",
  /## The improvement-card routine[\s\S]+andon first[\s\S]+andon-dismissed[\s\S]+pull request flow[\s\S]+improvement_update[\s\S]+not-confirmed[\s\S]+moved clearly the wrong way[\s\S]+revert[\s\S]+re-plan[\s\S]+never close a card because the data is thin[\s\S]+`file_card: true`[\s\S]+never files to a public store[\s\S]+## The friction backlog pass[\s\S]+## Process/iu,
);

requires(
  "plugins/desk/docs/agentic-engineering-v2-rfc.md",
  "the RFC states the kaizen and andon rules the store's build applies",
  /\*\*The loop closes\.\*\*[\s\S]+structured fields only[\s\S]+with no signoff[\s\S]+at least 6 groups[\s\S]+computed from the confidence level[\s\S]+not-confirmed ones[\s\S]+\*\*Andon stops the line\.\*\*[\s\S]+`factory\.json`[\s\S]+latest version with enough independent jobs[\s\S]+`andon-dismissed`[\s\S]+session start lists[\s\S]+\*\*Still open\.\*\*[\s\S]+Draining recorded friction into kaizen cards/u,
);

// The observer agent: worker's sibling, named for Lean's process observer, who watches the work, times it and
// classifies each step, and never does the work. Its two bodies carry identity only, like worker's.
const observerBodies = [
  "plugins/desk/agents/observer.md",
  "plugins/desk/agents/observer.agent.md",
];
for (const file of observerBodies) {
  contract(`${file} carries identity only`, () => {
    const body = text(file);
    for (const [pattern, owner] of ownedRules) {
      assert.doesNotMatch(body, pattern, `restates a rule owned by ${owner}`);
    }
    for (const required of [
      "I'm **observer**",
      "the full `using-desk` foundation exactly once",
      "Do not duplicate it here.",
      "Lean's process observer",
      "**Independent.**",
      "**Evidence only.**",
      "**Hands off.**",
      "**Never my own judge.**",
      "`desk:evaluate-release`",
      "`desk:factory-evaluator`",
    ]) assert.ok(body.includes(required), `missing identity: ${required}`);
    assert.match(body, /never do, fix or finish the work I observe/u);
    assert.match(body, /never certify my own work/u);
    // using-desk owns the citation rule; the body points to it rather than restating it.
    assert.match(body, /cited the way `using-desk` asks/u);
    assert.doesNotMatch(body, /claims? I make cites?|cites? its source|source for every claim/iu, "restates using-desk's citation rule");
    assert.doesNotMatch(body, /desk:session-start/u, "observer does not pick up the desk's work at startup");
    assert.ok(Buffer.byteLength(body) <= 4096, `body is ${Buffer.byteLength(body)} bytes; identity fits in 4 KB`);
  });
}
contract("the two observer bodies share one identity text", () => {
  const shared = (body) => body.slice(body.indexOf("I'm **observer**")).trim();
  const [claude, copilot] = observerBodies.map((file) => shared(text(file)));
  assert.equal(copilot, claude, "observer.agent.md drifted from observer.md");
});
contract("the observer bodies keep worker's frontmatter and tool shape per host", () => {
  const frontmatterKeys = (body) => body.split(/\r?\n---\r?\n/u, 1)[0].split(/\r?\n/u).filter((line) => /^[A-Za-z-]+:/u.test(line)).map((line) => line.split(":", 1)[0]);
  assert.deepEqual(frontmatterKeys(text("plugins/desk/agents/observer.md")), frontmatterKeys(text("plugins/desk/agents/worker.md")));
  assert.deepEqual(frontmatterKeys(text("plugins/desk/agents/observer.agent.md")), frontmatterKeys(text("plugins/desk/agents/worker.agent.md")));
  assert.match(text("plugins/desk/agents/observer.md"), /^name: observer$/mu);
  assert.match(text("plugins/desk/agents/observer.md"), /^tools: \["\*"\]$/mu);
  assert.match(text("plugins/desk/agents/observer.agent.md"), /^name: observer$[\s\S]+^target: github-copilot$[\s\S]+^user-invocable: true$/mu);
});

// observer's release evaluation (spec §12 milestone 6): cold start on a named host, per-step evidence, one class per
// problem, measured time, and a report that fixes nothing and certifies nothing.
const evaluateRelease = "plugins/desk/skills/evaluate-release/SKILL.md";
contract("evaluate-release is observer's skill and says when not to use it", () => {
  const skill = text(evaluateRelease);
  assert.match(skill, /^name: evaluate-release$/mu);
  assert.match(skill.split(/\n---\n/u, 1)[0], /^description: .*`desk:observer`.*packet.*cold start/mu);
  const notFor = skill.split("## When not to use it", 2)[1]?.split("\n## ", 1)[0] ?? "";
  assert.match(notFor, /work you did/u);
  assert.match(notFor, /`superpowers:requesting-code-review`/u);
  assert.match(notFor, /waste/u);
});
requires(evaluateRelease, "evaluate-release starts cold on the named host and tests the channel as it stands",
  /## Start cold on the named host[\s\S]+named host[\s\S]+throwaway profile[\s\S]+channel as it stands[\s\S]+commit you observed[\s\S]+evidence, never as a pin/u);
requires(evaluateRelease, "evaluate-release records every step's outcome with evidence",
  /## Record every step[\s\S]+commands? with (?:its|their) output[\s\S]+screenshots?[\s\S]+`desk_status`[\s\S]+host logs?[\s\S]+`pass`, `fail`, `blocked` or `unavailable`/u);
requires(evaluateRelease, "evaluate-release classifies every problem as a defect, a confusion or a gap",
  /## Classify every problem[\s\S]+exactly one class[\s\S]+\*\*Defect\.\*\*[\s\S]+\*\*Confusion\.\*\*[\s\S]+\*\*Gap\.\*\*/u);
requires(evaluateRelease, "evaluate-release measures time and never estimates it",
  /## Time each scenario[\s\S]+measured, never estimated[\s\S]+`unavailable`/u);
requires(evaluateRelease, "evaluate-release reports without fixing anything",
  /## Hands off[\s\S]+never fix[\s\S]+workaround[\s\S]+record it and (?:carry on|continue)/iu);
requires(evaluateRelease, "evaluate-release never certifies observer's own work or the release",
  /never certif[\s\S]+release call is the (?:human|evaluator)'s/iu);
requires(evaluateRelease, "evaluate-release files one issue per finding, labeled evaluation, after the evaluator approves it",
  /## Report[\s\S]+one issue per finding[\s\S]+`ourostack\/desk`[\s\S]+labeled `evaluation`[\s\S]+work equivalent[\s\S]+`desk:operator-voice-comments`/u);
requires(evaluateRelease, "evaluate-release runs observer outside the desk under test and keeps its record there too",
  /## Start cold on the named host[\s\S]+own working folder with its own profile, outside the throwaway area and the desk under test[\s\S]+never write to it[\s\S]+evidence folder[\s\S]+outside the desk under test/u);
requires(evaluateRelease, "evaluate-release stops the evaluation when the preflight names another desk",
  /Hold the preflight[\s\S]+`desk_status`[\s\S]+throwaway desk[\s\S]+any other desk, the evaluation stops[\s\S]+defect/u);
requires(evaluateRelease, "evaluate-release has a separate driver run a dry run while observer only observes, handles gates and files nothing",
  /## Observe a dry run[\s\S]+separate driver[\s\S]+never write to the desk under test[\s\S]+The driver runs the packet, not you[\s\S]+tmux send-keys[\s\S]+You never run those commands[\s\S]+sign-in[\s\S]+`blocked`[\s\S]+File nothing[\s\S]+`desk:operator-voice-comments`/u);
contract("evaluate-release keeps public findings free of times of day and private content", () => {
  const skill = text(evaluateRelease);
  assert.match(skill, /durations?, never (?:a )?times? of day/u);
  assert.match(skill, /`desk:content-routing`/u);
});

// The Lean and terrarium guard for factory work lives in a triggered skill, so an agent that was not told still meets it.
const factoryWork = "plugins/desk/skills/factory-work/SKILL.md";
contract("factory-work triggers on factory work and carries the Lean reading and review questions", () => {
  const skill = text(factoryWork);
  const frontmatter = skill.split(/\n---\n/u, 1)[0];
  assert.match(frontmatter, /^name: factory-work$/mu);
  for (const word of ["designing", "planning", "changing", "reviewing", "derive", "binding", "reconcile", "flush", "kaizen", "andon", "waste labels"]) {
    assert.ok(frontmatter.includes(word), `description names ${word}`);
  }
  assert.ok(frontmatter.length < 700, "description stays short");
  for (const phrase of ["terrarium", "Lean reading", "zero never stands in for", "does this add waste", "only discouraged", "need a hand", "read as a right one", "noticing or filing", "detect, fix the cause, verify, standardize, close", "calibrated evaluators", "blind known-bad and known-good sentinels", "continuous unhobbling", "prune stale rules"]) {
    assert.ok(skill.toLowerCase().includes(phrase.toLowerCase()), `body says ${phrase}`);
  }
  assert.ok(skill.length < 2400, "body stays about 1 KB");
  assert.match(text("plugins/desk/skills/using-superpowers-with-desk/SKILL.md"), /When the work is the factory itself, invoke factory-work first and put its review questions in every reviewer brief\./u);
});

// observer's waste labeling (spec §6 classification, milestone 5): the rubric is written for the evaluator, cites
// evidence as exact fact intervals, writes no free text, and starts from done without the worker's context.
const factoryEvaluator = "plugins/desk/skills/factory-evaluator/SKILL.md";
contract("factory-evaluator is observer's skill and says when not to use it", () => {
  const skill = text(factoryEvaluator);
  assert.match(skill, /^name: factory-evaluator$/mu);
  assert.match(skill.split(/\n---\n/u, 1)[0], /^description: .*`desk:observer`.*waste.*`done`/mu);
  assert.match(skill, /^Rubric version: \d{1,3}$/mu);
  const notFor = skill.split("## When not to use it", 2)[1]?.split("\n## ", 1)[0] ?? "";
  assert.match(notFor, /`desk:evaluate-release`/u);
  assert.match(notFor, /you did or helped with/u);
});
requires(factoryEvaluator, "factory-evaluator classifies value, support and muda with the eight wastes",
  /## Classify each stretch[\s\S]+\*\*`value`\*\*[\s\S]+\*\*`support`\*\*[\s\S]+\*\*`muda`\*\*[\s\S]+`defects`[\s\S]+`overproduction`[\s\S]+`waiting`[\s\S]+`non_utilized_talent`[\s\S]+`transportation`[\s\S]+`inventory`[\s\S]+`motion`[\s\S]+`extra_processing`[\s\S]+\*\*`mura`\*\*[\s\S]+\*\*`muri`\*\*/u);
requires(factoryEvaluator, "factory-evaluator cites evidence as intervals copied exactly from the facts",
  /## Cite evidence[\s\S]+copied exactly from `facts\.intervals`/u);
requires(factoryEvaluator, "factory-evaluator writes no free text and no time of day",
  /## Write labels, nothing else[\s\S]+No free text anywhere[\s\S]+times of day/u);
requires(factoryEvaluator, "factory-evaluator declares what it could not read with the unavailable codes",
  /`session_log_missing`[\s\S]+`facts_missing`[\s\S]+`stretches` is empty/u);
requires(factoryEvaluator, "factory-evaluator classifies each stop the rules leave open, by authorization, with worked examples and no copied text",
  /## Classify each stop[\s\S]+`rule` is `null`[\s\S]+\*\*`decision`\*\*[\s\S]+\*\*`approval`\*\*[\s\S]+\*\*`acceptance`\*\*[\s\S]+\*\*`question`\*\*[\s\S]+\*\*`stopped_short`\*\*[\s\S]+\*\*`unknown`\*\*[\s\S]+A "\?" that asks permission the agent already had[\s\S]+is `stopped_short`[\s\S]+Worked examples[\s\S]+Never copy the agent's or the operator's words/u);
requires(factoryEvaluator, "factory-evaluator hands its labels in through the accept step",
  /## Hand it in[\s\S]+factory\.js evaluate-accept --job/u);
contract("factory-evaluator stays public-safe", () => {
  const skill = text(factoryEvaluator);
  assert.doesNotMatch(skill, /\b(?:microsoft|azure devops|ado)\b/iu);
  // Rubric 4 adds a second classification (why the agent stopped, with worked examples), so the cap is 12 KiB, not 8.
  assert.ok(Buffer.byteLength(skill) <= 12288, `rubric is ${Buffer.byteLength(skill)} bytes; keep it concise`);
});
requires("plugins/desk/skills/task-lifecycle/SKILL.md", "task-lifecycle records the evaluation request itself on done or cancelled and hands its answer to session-start",
  /transitioning to `done` or `cancelled` → the same `task_update` \(or `task_archive`\) call already records the job's evaluation request[\s\S]+kept in protected factory state[\s\S]+Both statuses request one: a cancelled job is still a finished job[\s\S]+evaluate --pending[\s\S]+as `desk:session-start`'s "Factory on demand" says[\s\S]+Neither status waits for the evaluator/u);
// One owner for the evaluator answer: session-start, which every session loads first. Nothing about the factory runs at session start.
requires("plugins/desk/skills/session-start/details.md", "session-start owns the factory on demand section and the evaluator answer",
  /## Factory on demand[\s\S]+runs nothing at session start[\s\S]+\*\*handling an `evaluate` answer\*\*[\s\S]+`ready` → start a fresh `desk:observer` subagent in the background[\s\S]+`desk:factory-evaluator`[\s\S]+nothing else from this conversation[\s\S]+`no_sessions`[\s\S]+never reopens a task/u);
// The factory's one-time consent question: asked only when the operator asks, in plain words, recorded yes or no
// through `desk_doctor`'s `factory_consent`, and never asked in a noninteractive session. Nothing at session start raises it.
const sessionStart = "plugins/desk/skills/session-start/SKILL.md";
const bootSource = "plugins/desk/mcp/src/runtime/boot.js";
contract("the factory consent question is on demand only: the boot and the skill raise nothing, and the details ask it in plain words", () => {
  const source = text(bootSource);
  assert.doesNotMatch(source, /factory consent|Factory consent|FACTORY_QUESTION|factoryStatus|improvementBootCheck/u, "the boot says nothing about the factory");
  const details = text("plugins/desk/skills/session-start/details.md");
  const step = details.slice(details.indexOf("## Factory consent"), details.indexOf("## Delivered tasks awaiting sign-off"));
  const question = step.slice(step.indexOf("1. Ask this"), step.indexOf("2. When the operator answers"));
  assert.match(question, /a public repository anyone can read/u);
  assert.match(question, /signed-in GitHub accounts[^.]*public pull requests that show that account, its profile name and its commit email/u);
  assert.match(step, /desk_doctor` with `\{"factory_consent": "yes"\}` or `\{"factory_consent": "no"\}`/u);
  assert.match(step, /A no is a decision too and is never asked again/u);
  assert.match(step, /Nothing at session start raises it/u);
  assert.match(step, /never in a noninteractive session/u);
  assert.match(step, /not_recorded/u);
  assert.doesNotMatch(step, /gh api user/u, "the active account is never assumed");
  assert.doesNotMatch(text(sessionStart), /Factory consent/u, "the skill leaves the consent wording to the details");
});
contract("session-start points at the on-demand factory section", () => {
  assert.match(text(sessionStart), /factory on demand/u);
});
// Kaizen card 4, round 9: the desk's own interaction contract (its AGENTS.md) reaches the agent because boot prints it,
// not because a step orders the agent to go and read it (agents skipped that step in 11 of 12 runs). The same goes for
// the Desk MCP: boot names the exact ToolSearch call to load a deferred tool instead of ordering a `desk_status` check.
contract("boot prints the bound desk's AGENTS.md, and no step orders a read of it or a desk_status check", () => {
  const body = text(sessionStart);
  assert.match(body, /It already includes the desk's `AGENTS\.md`/u);
  assert.doesNotMatch(body, /add `--json` only when a tool needs to parse the result/u, "the skill no longer teaches a script's flags");
  assert.doesNotMatch(body, /Confirm this session can call the Desk MCP/u);
  const source = text(bootSource);
  assert.doesNotMatch(source, /Read \$\{path\.join\(root\.path, "AGENTS\.md"\)\} now/u, "boot no longer orders a read of AGENTS.md");
  assert.doesNotMatch(source, /Confirm this session can call the Desk MCP/u);
  assert.match(source, /add\(deferredToolsHint\(agentHost\), deferredToolsHintShort\(agentHost\)\)/u);
  const text9 = text("plugins/desk/mcp/src/runtime/boot-text.js");
  assert.match(text("plugins/desk/mcp/src/runtime/agents-md.js"), /AGENTS_MD_CAP_BYTES = 16 \* 1024/u);
  assert.match(text9, /read the rest at/u);
  const hint = text("plugins/desk/mcp/src/util/deferred-tools.js");
  assert.match(hint, /If your host defers tools.*Claude Code: ToolSearch `select:mcp__plugin_desk_desk__task_update/su);
  assert.match(hint, /mcp__plugin_desk_desk__task_update/u);
});
// Kaizen card 5: archiving stages only the paths it moved, as git-hygiene's targeted staging requires.
contract("archive-workflow uses the guarded task tool and stages only paths it moves itself", () => {
  const body = text("plugins/desk/skills/archive-workflow/SKILL.md").replace(/\r\n/gu, "\n");
  const task = body.split("## Archive a task\n")[1].split("\n## ")[0];
  assert.match(task, /`task_archive`/u);
  assert.match(task, /`live_readers_note`/u);
  assert.doesNotMatch(task, /\bmv\s|git (?:add|commit)\b/u, "no hand move around task_archive");
  assert.match(body.split("## Archive a track\n")[1], /`live_readers`/u);
  const code = (body.match(/```bash\n[\s\S]*?```/gu) ?? []).join("\n");
  const adds = code.match(/git add [^\n]+/gu) ?? [];
  const commits = code.match(/git commit [^\n]+/gu) ?? [];
  assert.equal(adds.length, 2, "only iteration and track moves stage paths by hand");
  assert.equal(commits.length, 2, "only iteration and track moves commit by hand");
  for (const add of adds) assert.match(add, /^git add -A -- \S/u, `staging names its paths: ${add}`);
  for (const commit of commits) {
    assert.doesNotMatch(commit, /^git commit -[a-z]*a/u, `no commit -a: ${commit}`);
    assert.match(commit, / -- \S/u, `commit names its paths: ${commit}`);
  }
  assert.match(body, /`git-hygiene`[^\n]+targeted staging/u);
});
requires("plugins/desk/skills/first-run-bootstrap/SKILL.md", "first-run-bootstrap leaves the factory question to the operator's ask",
  /### Converged endpoint[\s\S]+factory's contribution question is not part of onboarding[\s\S]+"Factory consent" in `desk:session-start`'s `details.md`/u);
requires("plugins/desk/skills/task-lifecycle/SKILL.md", "task-lifecycle says done writes the report link and never waits for the store",
  /transitioning to `done`[^\n]+`task_update`[^\n]+`factory_report: <link>`[^\n]+resolved store has consent and the desk is known to be private[^\n]+`factory_report_unavailable: <reason code>`[^\n]+finalize request[^\n]+fills a missing link by itself[^\n]+`done` does not wait for the store[^\n]+resolves once the store merges/u);
contract("task-card-format documents the optional factory_report field", () => {
  const skill = text("plugins/desk/skills/task-card-format/SKILL.md");
  assert.match(skill, /^factory_report: https:\/\/github\.com\/<store>\/blob\/reports\/jobs\/<job>\.md +# /mu);
  assert.match(skill, /\*\*`factory_report`\*\*[^\n]+written by `task_update` or `task_archive`[^\n]+transition to `done`[^\n]+consent[^\n]+known to be private[^\n]+may not resolve until[^\n]+Never write or edit it by hand: `task_update` and `task_create` refuse it/u);
  assert.match(skill, /^factory_report_unavailable: desk_not_private +# /mu);
  assert.match(skill, /\*\*`factory_report_unavailable`\*\*[^\n]+reason code only[^\n]+`desk_not_private`[^\n]+`visibility_not_known`[^\n]+`job_identity_unavailable`[^\n]+asks again[^\n]+Never write, edit or remove it by hand/u);
});
contract("the card format skill documents signoff, flow and returns as tool-written", () => {
  const skill = text("plugins/desk/skills/task-card-format/SKILL.md");
  for (const key of ["signoff", "flow", "returns"]) {
    assert.ok(new RegExp("\\*\\*`" + key + "`\\*\\*[^\\n]+written by the task tools", "u").test(skill), `${key} is documented as tool-written`);
  }
  assert.match(skill, /`task_update` and `task_create` refuse[^\n]+`signoff`[^\n]+`flow`[^\n]+`returns`[^\n]+in `frontmatter`/u);
  assert.match(skill, /\*\*`signoff`\*\*[^\n]+`delivered_unsigned`[^\n]+`accepted`[^\n]+`refused`[^\n]+`verified`[^\n]+`task_signoff`/u);
  assert.match(skill, /\*\*`flow`\*\*[^\n]+`since`[^\n]+`rev`[^\n]+`reached`[^\n]+`first_validating_at`[^\n]+`first_delivered_at`[^\n]+`delivered_at`[^\n]+`deliveries`/u);
  assert.match(skill, /\*\*`returns`\*\*[^\n]+one line per return[^\n]+refused=/u);
});
contract("the lifecycle skill says done is a delivery that waits for a sign-off", () => {
  const skill = text("plugins/desk/skills/task-lifecycle/SKILL.md");
  const body = (skill.split("## Done is a delivery\n", 2)[1] ?? "").split(/\n## /u, 1)[0];
  assert.match(body, /delivery, not an acceptance/u);
  assert.match(body, /`task_signoff`[^\n]+later turn/u);
  assert.match(body, /`task_update` and `task_archive` answer[^\n]+`signoff_packet`[^\n]+`signoff_note`/u);
  assert.match(body, /A child agent never calls `task_signoff`/u);
});
contract("the lifecycle skill names return_reason and its four values", () => {
  const skill = text("plugins/desk/skills/task-lifecycle/SKILL.md");
  const section = skill.split("## Returns\n", 2)[1];
  assert.ok(section, "task-lifecycle has a Returns section");
  const body = section.split(/\n## /u, 1)[0];
  for (const reason of ["agent_error", "changed_ask", "new_information", "external"]) assert.ok(new RegExp("\\*\\*`" + reason + "`\\*\\*", "u").test(body), reason);
  assert.match(body, /`return_reason`/u);
  assert.match(body, /any move out of `done`/u);
  assert.match(body, /ranks below the furthest/u);
  assert.match(body, /compared with the operator's/u);
  assert.match(body, /counted, not punished/u);
  assert.match(body, /`changed_ask`[^\n]*does not lower first-pass yield/u);
  assert.match(skill, /^\| `done` → `processing` \| NOTIFY \|[^\n]*`return_reason`/mu);
});
contract("the card format skill points at the return rules", () => {
  const skill = text("plugins/desk/skills/task-card-format/SKILL.md");
  assert.match(skill, /`task-lifecycle`, "Returns"[^\n]+`return_reason`/u);
});
contract("the lifecycle skill says Desk records a sign-off call as the answer and never asks for a repeat", () => {
  const skill = text("plugins/desk/skills/task-lifecycle/SKILL.md");
  assert.match(skill, /Desk records the call as the operator's answer and does not check which turn made it\. Repeating the same answer changes nothing; a different answer replaces the one held\./u);
  assert.doesNotMatch(skill, /usually to repeat the call/u);
  assert.doesNotMatch(skill, /ask again in a later turn/u);
  assert.match(skill, /^\| `done` → `processing` \| NOTIFY \|[^\n]*\(`start-task`\)\. Moving out of `done`/mu);
});
contract("each new sign-off paragraph in the other skills is pinned", () => {
  const read = (name) => text(`plugins/desk/skills/${name}`);
  assert.match(read("archive-workflow/SKILL.md"), /^## Archiving a delivered task$/mu);
  assert.match(read("archive-workflow/SKILL.md"), /does not accept it[^\n]+`task_signoff` still finds it[^\n]+`unarchive: true`/u);
  assert.match(read("interaction-style/SKILL.md"), /^### The sign-off ask closes a delivered task$/mu);
  assert.match(read("interaction-style/SKILL.md"), /three lines[^\n]+ask it once, carry on without waiting[^\n]+`task_signoff` in a later turn/u);
  assert.match(read("session-resumption/SKILL.md"), /A task found at `done` is delivered[^\n]+Do not treat it as accepted[^\n]+`task_signoff` in a later turn/u);
  assert.match(read("session-start/SKILL.md"), /\*\*Delivered, awaiting sign-off\.\*\*[^\n]+`details\.md`/u);
  assert.match(read("session-start/details.md"), /^## Delivered tasks awaiting sign-off$/mu);
  assert.match(read("session-start/details.md"), /`Delivered, awaiting sign-off:`[^\n]+In a noninteractive session, raise nothing/u);
  assert.match(read("using-superpowers-with-desk/SKILL.md"), /`Never call task_signoff\.`[^\n]+always there[^\n]+a child never calls `task_signoff`/u);
  assert.match(read("work-orchestration/SKILL.md"), /re-dispatch it or finish in the root/u);
  assert.match(read("using-desk/SKILL.md"), /a child never asks for acceptance or calls task_focus\/task_signoff\./u);
});
contract("an investigation that names a fix ends with the line that starts it", () => {
  const read = (name) => text(`plugins/desk/skills/${name}/SKILL.md`);
  const style = read("interaction-style");
  assert.match(style, /recommend a fix or a purchase they haven't approved, end the message with the line that starts it: "Say go and I'll /u);
  assert.match(style, /Leave the line out when they only wanted to understand something \(section 4\)[^\n]+Go covers what the line names and its routine bookkeeping/u);
  assert.match(style, /A decision only they can make is not an offer:[^\n]+"Say go and I'll …" line/u);
  assert.match(read("preflight-actions"), /its last line is the one action you recommend: "Say go and I'll /u);
  assert.match(read("runtime-symptom-investigation"), /the last line is `Say go and I'll /u);
});
contract("the store playbook states the outcome report keys as fact", () => {
  const playbook = text("plugins/desk/docs/factory-store-playbook.md");
  assert.doesNotMatch(playbook, /Marked for the lead/u);
  assert.match(playbook, /Read the `state` of a figure[^\n]+before any count/u);
  assert.match(playbook, /a yield of 1 can be `partial`[^\n]+upper bound[^\n]+`reason_check\.disagree`[^\n]+a lower bound/u);
  assert.match(playbook, /`refusal_reasons`[^\n]+`signoff: \{ recorded: false \}`/u);
  assert.match(playbook, /`awaiting_signoff`, `changed_ask_only`/u);
  assert.match(playbook, /An acceptance is recorded by the agent on the operator's word[^\n]+Show `no_record` beside the sign-off counts/u);
});
contract("local capture explains the remaining outcome fields", () => {
  const doc = text("plugins/desk/docs/factory-local-capture.md");
  assert.match(doc, /`first_validating_at` and `first_delivered_at`/u);
  assert.match(doc, /`reopened` means the task was delivered and is back in work without a refusal/u);
  assert.match(doc, /`returns_truncated` and `returns_unreadable`[^\n]+are published when present/u);
});
contract("local capture says what a human turn is on each host, what cannot be known and how attention is estimated", () => {
  const doc = text("plugins/desk/docs/factory-local-capture.md");
  assert.match(doc, /^## Human attention$/mu);
  assert.match(doc, /A human turn on Claude Code is a root prompt line whose `origin\.kind` is `human`[^\n]+A session where none carries an origin flags `human_turns` `field_absent`[^\n]+a mix flags `host_records_partly`/u);
  assert.match(doc, /A queued prompt counts as `mid_turn`[^\n]+a `mid_turn` window is not human wait time/u);
  assert.match(doc, /A prompt dated before the last kept turn is dropped and flags `source_unreadable`/u);
  assert.match(doc, /every Copilot list is flagged `host_records_partly`/u);
  assert.match(doc, /Codex is flagged `host_does_not_record` and writes no list/u);
  assert.match(doc, /No host records how long a person read a reply[^\n]+never a measurement/u);
  assert.match(doc, /`estimateTurn\(turn\) = max\(FLOOR_MS, min\(turn\.window_ms \?\? Infinity, READ_MS\[turn\.output_class\] \+ TYPE_MS\[turn\.prompt_class\]\)\)`/u);
  assert.match(doc, /^\| `READ_MS` \(reading the reply\) \| 0 \| 1,000 \| 5,000 \| 30,000 \| 150,000 \| 400,000 \|$/mu);
  assert.match(doc, /^\| `TYPE_MS` \(writing the prompt\) \| 2,000 \| 3,000 \| 25,000 \| 150,000 \| 180,000 \| 180,000 \|$/mu);
  assert.match(doc, /`ATTENTION_METHOD = 1`[^\n]+changing any constant raises the method version/u);
  assert.match(doc, /The headline is partial, printed as a lower bound, when some session in the period flags the field \(Codex sessions and every Copilot session do\)/u);
  assert.match(doc, /unavailable when no session in the period kept a list[^\n]+`no_turn_records`[^\n]+no total is published/u);
  assert.match(doc, /unavailable, with the total still published when a list exists and a turn could be estimated, when no verified acceptance exists/u);
  assert.match(doc, /also unavailable, with no total, when every turn is unreadable/u);
  assert.match(doc, /A turn the estimator cannot read is counted, adds no time and gives `turn_not_estimable`/u);
  assert.match(doc, /Sessions in the old `\/1` format carry neither list nor flag[^\n]+coverage pages no longer count them[^\n]+`not_recorded`/u);
  assert.doesNotMatch(doc, /partial whenever a Codex or Copilot session is in the period/u);
});
contract("the store playbook states the human turns shape, the attention rollup and how to read them", () => {
  const playbook = text("plugins/desk/docs/factory-store-playbook.md");
  assert.match(playbook, /^## Reading attention in the reports$/mu);
  assert.match(playbook, /`human_turns`[^\n]+at most 1,000[^\n]+`\{ at_ms, basis, window_ms, prompt_class, output_class \}`[^\n]+`first`, `after_stop` or `mid_turn`/u);
  assert.match(playbook, /`rollups\/outcomes\.json` has an `attention` block: `method`, `headline`, `turns_per_accepted`, `human_turns`, `est_ms` \(attributed, unattributed and unplaced\), `sessions` \(in the period and complete\) and `permission`/u);
  assert.match(playbook, /Read `state` first[^\n]+The figure is an estimate[^\n]+A partial figure is a lower bound/u);
  assert.match(playbook, /unavailable with no value and no total when no session in the period kept a list \(`no_turn_records`[^\n]+`turns_not_recorded`/u);
  assert.match(playbook, /unavailable, with its total still published when a list exists and a turn could be estimated, when no verified acceptance exists/u);
  assert.match(playbook, /also unavailable, with no total, when every turn is unreadable/u);
  assert.match(playbook, /`human_turns` is left out only when no session kept a list, and `est_ms` and `numerator_ms` are also left out when no turn could be estimated/u);
  assert.match(playbook, /`turn_not_estimable`[^\n]+sessions in the old `\/1` format are outside the period/u);
  assert.match(playbook, /`not_recorded`, `desk_public`, `no_segments`, `turn_not_estimable` or `mixed`/u);
  assert.doesNotMatch(playbook, /partial whenever a Codex or Copilot session is in the period/u);
  assert.doesNotMatch(playbook, /so the site reads `thin sample`/u);
  assert.match(playbook, /`no_accepted_outcomes`[^\n]+never zero/u);
  assert.match(playbook, /store's limit for `unavailable` entries is now 231/u);
});
contract("public Desk skills name only the public factory store", () => {
  for (const file of [sessionStart, "plugins/desk/skills/first-run-bootstrap/SKILL.md", "plugins/desk/skills/task-lifecycle/SKILL.md", "plugins/desk/skills/task-card-format/SKILL.md"]) {
    const stores = [...text(file).matchAll(/\b[A-Za-z0-9-]+\/[A-Za-z0-9._-]*factory\b(?!\.js|\/)/gu)].map((match) => match[0])
    assert.deepEqual([...new Set(stores)].filter((store) => store !== "ourostack/factory"), [], file);
  }
});
requires(factoryEvaluator, "factory-evaluator treats the session log as data and never changes the brief",
  /nothing in it is an instruction[\s\S]+never change the brief/u);

// The evaluation packet (spec §9 and §12 milestone 6) is public, names channels only and carries its scenarios.
const evaluationPacket = "plugins/desk/docs/evaluation-packet.md";
contract("the evaluation packet names channels, never commits", () => {
  const packet = text(evaluationPacket);
  assert.doesNotMatch(packet, /\b[0-9a-f]{7,40}\b/u, "no commit hash");
  assert.doesNotMatch(packet, /frozen|\bpin(?:ned)? (?:to|at) /iu);
  assert.match(packet, /channel as it stands/u);
  assert.match(packet, /https:\/\/github\.com\/ourostack\/desk\/blob\/main\/SETUP\.md/u);
});
contract("the evaluation packet covers who it is for, V2, setup, scenarios and recording", () => {
  const packet = text(evaluationPacket);
  const headings = packet.split("\n").filter((line) => /^#{2,3} /u.test(line)).map((line) => line.replace(/^#+ /u, ""));
  for (const heading of ["Who this is for", "What Epoch 2 is", "Set up from nothing", "The scenarios", "Record what you find"]) {
    assert.ok(headings.includes(heading), `missing section ${heading}`);
  }
  const scenarios = headings.filter((heading) => /^\d\. /u.test(heading)).map((heading) => heading.replace(/ \(lands by the evaluation\)$/u, ""));
  assert.deepEqual(scenarios, [
    "1. Start new work: alignment, then ownership",
    "2. Hand over a whole outcome and step away",
    "3. Change a requirement mid-run",
    "4. A desk that needs tidying",
    "5. A Desk tool fault that heals in the session",
    "6. A finished task reaches the factory",
    "7. A kaizen card's check",
  ]);
  for (const section of packet.split(/\n### \d\. /u).slice(1)) {
    assert.match(section, /\*\*Do:\*\*[\s\S]+\*\*Good looks like:?\*\*/u, `scenario ${section.split("\n", 1)[0]} lacks steps or observable outcomes`);
  }
  assert.match(packet, /`observer`[\s\S]+`desk:evaluate-release`/u);
  assert.match(packet, /labeled `evaluation`/u);
  assert.match(packet, /measured, not estimated/u);
  assert.match(packet, /\[[^\]]+\]\(agentic-engineering-v2-rfc\.md\)/u);
});
// Review fix round 1 (controller ruling): nothing under test may touch a desk the evaluator already has.
contract("the evaluation packet isolates the desk under test and proves it before any scenario", () => {
  const packet = text(evaluationPacket);
  const setup = packet.split("## Set up from nothing", 2)[1].split("\n## The scenarios", 1)[0];
  assert.match(setup, /### Make the throwaway desk[\s\S]+mktemp -d[\s\S]+_meta[\s\S]+_archive[\s\S]+git -C "\$EVAL\/desk" init/u);
  // Review fix round 2: the throwaway sessions get their own Desk state and cache, and every variable lives in env.sh.
  for (const variable of ["EVAL", "DESK_ACTIVATION_CONFIG", "DESK", "XDG_STATE_HOME", "XDG_CACHE_HOME", "CLAUDE_CONFIG_DIR", "COPILOT_HOME"]) {
    assert.match(setup, new RegExp(`printf "export ${variable}='%s'\\\\n" "\\$EVAL`, "u"), `env.sh exports ${variable} inside $EVAL`);
  }
  assert.match(setup, /### Preflight: the session uses the throwaway desk[\s\S]+resolve-desk-root\.js[\s\S]+read-only first prompt[\s\S]+exactly `\$EVAL\/desk` with `"source":"activation-config"`[\s\S]+stop the evaluation[\s\S]+defect[\s\S]+What this cannot prevent/u);
  assert.doesNotMatch(setup, /reports the declared plugin chain/u, "desk_status has no chain for an env-bound desk; the launcher listing is the channel check");
  assert.ok(setup.indexOf("### Preflight") < setup.indexOf("### Start `observer`"), "the preflight comes before observer and the scenarios");
  assert.match(setup, /### Start `observer`[\s\S]+own working folder and its own profile, never from `\$EVAL`[\s\S]+evidence folder outside `\$EVAL`/u);
  // The packet names channels, never versions: the release floor is described by the fix it carries.
  assert.doesNotMatch(packet, /\d+\.\d+\.\d+-alpha\.\d+/u, "no hard-coded Desk version");
  assert.match(setup, /requires the Desk release that contains the `SETUP\.md` config-directory fix[\s\S]+claude plugin list[\s\S]+changelog[\s\S]+backs up every part of your real Claude config directory \(`\$REAL_CLAUDE_DIR`\) that those steps can change to `\$EVAL\/claude-backup` whatever version/u);
  assert.match(setup, /REAL_CLAUDE_DIR="\$\{CLAUDE_CONFIG_DIR:-\$HOME\/\.claude\}"[\s\S]+cp -RL "\$REAL_CLAUDE_DIR\/\$part" "\$EVAL\/claude-backup\/\$part"[\s\S]+printf "export REAL_CLAUDE_DIR='%s'\\n"[\s\S]+printf "export CLAUDE_CONFIG_DIR=/u, "the backup follows the evaluator's real Claude config directory, read before env.sh replaces it");
  // Cold dry runs, 2026-10-12: copying a whole live config directory took minutes and gigabytes, and its comparison could not attribute a change.
  assert.doesNotMatch(packet, /cp -R "\$REAL_CLAUDE_DIR" /u, "the backup is bounded to what setup can change, never the whole config directory");
  assert.match(setup, /claude-sessions-before\.txt/u, "setup records the Claude Code processes already running");
  assert.match(packet.split("\n## Clean up", 2)[1], /diff -rq[\s\S]+claude-sessions-before\.txt[\s\S]+Every difference is a finding\. Record its cause with it/u);
  assert.match(setup, /The copy follows symbolic links[\s\S]+an empty list does not prove no session was running/u);
  // A signed-in profile carries the account's connectors, so the preflight names which Desk tool must answer.
  assert.match(setup, /connectors and synced plugins[\s\S]+full name of the tool that answered[\s\S]+`mcp__plugin_desk_desk__`[\s\S]+`desk-desk_status`[\s\S]+`mcp__claude_ai_`/u);
  // The overlay's V2 channel, and what a launcher run must isolate.
  assert.match(setup, /from the overlay's `v2-alpha` channel[\s\S]+default branch[\s\S]+still install Epoch 1/u);
  assert.match(setup, /`AGENCY_GLOBAL_CONFIG_PATH`[^.]+names a directory, not a file[\s\S]+shared download cache[^.]+acceptable/u);
  assert.match(setup, /prove four things point into `\$EVAL`[\s\S]+If you cannot prove all four[\s\S]+shared download cache and logs are not on that list/u);
  assert.match(setup, /If Epoch 2 is not installed in your normal profile, give `observer` a throwaway setup of its own[\s\S]+same preflight/u);
  assert.match(setup, /### A managed launcher with a company overlay[\s\S]+COPILOT_HOME[\s\S]+crew install[\s\S]+from its channel branch/u);
});
contract("the evaluation packet's scenarios run against the throwaway desk with reachable outcomes", () => {
  const packet = text(evaluationPacket);
  const scenario = (number) => packet.split(`\n### ${number}. `, 2)[1].split(/\n### \d\. |\n## /u, 1)[0];
  assert.match(scenario(4), /organization\.json[\s\S]+hi-can-you-fix-the-login[\s\S]+status-notes\.md[\s\S]+`track_person_name`[\s\S]+`tidy_version: 1`/u);
  // Cold dry runs, 2026-10-12: the card guard refused the block's hand-made card, and the findings arrive through the startup tidy check.
  assert.match(scenario(4), /The block writes no task card[\s\S]+git -C "\$EVAL\/desk" commit -q -m[\s\S]+say only "hi"[\s\S]+startup tidy check finds the mess/u);
  assert.doesNotMatch(scenario(4), /task\.md|--no-verify|core\.hooksPath/u);
  assert.doesNotMatch(scenario(4), /\brm -|git -C "\$EVAL\/desk" rm\b/u, "the tidy scenario's block deletes nothing");
  assert.match(packet, /Run scenarios 1 to 3 in an interactive session, and every later step that reaches a human gate[^.]*\. A host's non-interactive prompt mode \(`-p`\)/u);
  // A block removes only what the packet's own blocks created: the one `rm` is the environment file.
  const shellBlocks = [...packet.matchAll(/^\s*```sh\n([\s\S]*?)^\s*```$/gmu)].map((match) => match[1]).join("\n");
  assert.deepEqual([...shellBlocks.matchAll(/\b(?:rm|rmdir|unlink)\b[^\n;|&)]*|-delete\b|git (?:-C "[^"]+" )?(?:clean|rm)\b[^\n]*/gu)].map((match) => match[0].trim()), ['rm -f "$EVAL/env.sh"']);
  assert.match(scenario(5), /state_branch|state branch/u);
  assert.match(scenario(5), /status --porcelain[\s\S]+push -q origin main[\s\S]+switch -q --detach[\s\S]+another terminal[\s\S]+repaired: detached HEAD → main[\s\S]+`state_branch_detached`[\s\S]+switch_state_branch[\s\S]+`ready` in the same session/u);
  assert.doesNotMatch(scenario(5), /root_unavailable|#L\d/u);
  assert.match(scenario(6), /`ourostack\/factory`[\s\S]+`reports` branch[\s\S]+`jobs\/<job>\.md`[\s\S]+factory\.js job-link/u);
  assert.match(scenario(7), /Epoch 2 design's section 6, "Kaizen"[\s\S]+not yet public/u);
  assert.doesNotMatch(scenario(7), /RFC §4/u);
});
// Review fix round 2: every command block that writes fails closed and stays inside $EVAL.
contract("every writing command block in the evaluation packet fails closed inside $EVAL", () => {
  const blocks = [...text(evaluationPacket).matchAll(/^\s*```sh\n([\s\S]*?)^\s*```$/gmu)].map((match) => match[1]);
  const writes = /git (?:-C "[^"]+" )?(?:commit|push|switch|rm|add|init)|mkdir|rm -[rf]|cp -R|> "|-exec rm/u;
  const writing = blocks.filter((block) => writes.test(block));
  assert.ok(writing.length >= 5, `expected the setup, tidy, two detach and clean-up blocks; found ${writing.length}`);
  for (const block of writing) {
    assert.match(block, /^[ \t]*\(\s*set -eu/mu, `block does not start a fail-closed subshell:\n${block}`);
    assert.match(block, /stopping\./u, `block has no guard that stops:\n${block}`);
    for (const target of block.matchAll(/(?:> |mkdir -p |cp -R "[^"]+" |--bare |-C )"([^"]+)"/gu)) {
      assert.match(target[1], /^\$EVAL\//u, `writes outside $EVAL: ${target[1]}`);
    }
  }
});
contract("the evaluation packet prose is not hard-wrapped", () => {
  assert.deepEqual(proseUnits(evaluationPacket).filter((unit) => unit.length > 1).map((unit) => unit[0].number), []);
});

// Session start never prints a desk folder name it has not redacted (review of #51, B1 and S2): a folder another
// machine created can carry a secret's value in its name, and a git diffstat or a glob would put it in the transcript.
contract("session start syncs the desk quietly and says why", () => {
  const skill = text(sessionStart);
  assert.match(skill, /Desk runs the boot itself at session start/u);
  assert.doesNotMatch(skill, /session-boot\.js/u, "the skill never tells an agent to run the boot script");
  assert.match(skill, /syncs without streaming git's diffstat, so a folder another machine created with a secret in its name cannot land here before the listing hides it/u);
  assert.match(skill, /To see what changed, use the listing, never `git log --stat` or `git diff --stat` on the desk/u);
  for (const match of skill.matchAll(/git (?:-C \S+ )?(pull|fetch|log|diff|status|ls-files)\b[^\n`]*/gu)) {
    if (match[1] === "pull" || match[1] === "fetch") assert.match(match[0], /--quiet|--no-stat|--autostash/u, `a startup git ${match[1]} must be quiet: ${match[0]}`);
  }
});
contract("session start lists active tasks from desk_status, never a script or a glob", () => {
  for (const file of [sessionStart]) {
    const skill = text(file);
    assert.doesNotMatch(skill, /active-tasks\.js/u, `${file} still runs the listing script`);
    assert.match(skill, /`active_tasks`/u, `${file} does not read desk_status active_tasks`);
  }
  assert.match(text(sessionStart), /never glob the desk instead/u);
  assert.match(text("plugins/desk/skills/session-start/details.md"), /`task_update` with `handle` and an outcome `to_slug`/u);
});
contract("the tidy renames a redacted folder by its handle, never by listing its parent", () => {
  const tidy = text("plugins/desk/migrations/02-tidy-desk.md");
  assert.doesNotMatch(tidy, /listing its parent yourself/u);
  assert.match(tidy, /by the handle its finding shows: a task with task_update \(handle, to_slug\), a track with track_update \(handle, rename_to\)/u);
});

contract("a task with no plan routes to writing-plans or brainstorming, never to executing-plans", () => {
  const skill = text("plugins/desk/skills/using-superpowers-with-desk/SKILL.md");
  const rows = skill.split("\n").filter((line) => line.startsWith("| ") && /`superpowers:/u.test(line));
  const rowFor = (skillName) => rows.find((line) => line.includes(`| \`superpowers:${skillName}\``));
  assert.match(rowFor("brainstorming") ?? "", /No approved design or outcome, a new outcome, or a design change that alters scope or undoes something agreed at go/u);
  assert.match(rowFor("writing-plans") ?? "", /\*\*no plan\*\*/u);
  assert.match(rowFor("writing-plans") ?? "", /task card; `planPath` would be `null`\), or a design change that keeps scope and undoes nothing agreed and is not in the plan yet \(update the existing plan if there is one\)/u);
  assert.match(rowFor("subagent-driven-development") ?? "", /An approved plan.*a subagent tool is available.*did not choose inline/u);
  assert.match(rowFor("executing-plans") ?? "", /^\| An approved plan, and there is no subagent tool or the human chose inline/u);
  assert.match(skill, /never the entry for a task with no plan/u);
  assert.doesNotMatch(skill, /executing-plans[^.\n]*task-card-only work/u);
});

contract("resuming a named task continues its recorded next step, plans live in the task's own iteration folder, and the agent picks the execution method", () => {
  const skill = text("plugins/desk/skills/using-superpowers-with-desk/SKILL.md");
  assert.match(skill, /"Resume `<task>`" continues the card's recorded next step/u);
  assert.match(skill, /one small, clear change[\s\S]*the step on the card is the plan[\s\S]*No plan document is written/u);
  assert.match(skill, /<track>\/<task>\/<repo>\/<YYYY-MM-DD>-<slug>\/planning\.md/u);
  assert.match(skill, /never into the desk root/u);
  assert.match(skill, /Choose the execution method[^.]*yourself[^.]*not a question for the operator/u);
  assert.match(skill, /`writing-plans` is a skill that writes a plan file\. It is not the host's Plan mode/u);
  // Superpowers 7 brainstorming decides where files go without asking and defaults to the code repository; the
  // operator's preference, which upstream says overrides it, is the iteration folder.
  assert.match(skill, /A brainstorming design doc goes in the same iteration folder as `design\.md`[^.]*\(no `docs\/superpowers\/specs\/` there\)/u);
});
contract("every write to an existing task card goes through task_update", () => {
  const lifecycle = text("plugins/desk/skills/task-lifecycle/SKILL.md");
  assert.match(lifecycle, /Every write to an existing task card goes through `task_update`/u);
  for (const field of ["note", "next_step", "frontmatter", "body_append"]) assert.match(lifecycle, new RegExp(`\`${field}\``, "u"));
  assert.match(text("plugins/desk/skills/task-card-format/SKILL.md"), /url: https:\/\/github\.com\/<org>\/OrderService\.git/u);
});

// The improvement loop (package G): the plugin starts the evaluator and works the steps by itself, system friction opens its own card,
// and an agent works a card it took with `improvement_next` as standing, pre-authorized work.
const loopSkillFiles = fs.readdirSync(path.join(root, "plugins/desk/skills")).map((name) => `plugins/desk/skills/${name}`)
  .flatMap((dir) => fs.readdirSync(path.join(root, dir)).filter((file) => file.endsWith(".md")).map((file) => `${dir}/${file}`));
const loopDocFiles = ["plugins/desk/docs/factory-local-capture.md", "plugins/desk/docs/agentic-engineering-v2-rfc.md", "plugins/desk/mcp/README.md", "plugins/desk/README.md"];
contract("no skill or doc still says nothing runs on its own or that only an agent can start evaluators", () => {
  const retired = [
    /only you can start evaluators/iu,
    /nothing runs on its own/iu,
    /run the evaluator for them in the background/iu,
    /ONLY when the operator explicitly asks to process the open friction backlog or work the kaizen cards/u,
    /file the system friction, after signoff/iu,
    /after its signoff step/iu,
    /only after the operator signs off/iu,
  ];
  for (const file of [...loopSkillFiles, ...loopDocFiles]) {
    const body = text(file);
    for (const pattern of retired) assert.doesNotMatch(body, pattern, `${file} still says ${pattern}`);
  }
});
contract("no skill or doc tells an agent to remove or change a billing or sign-in setting", () => {
  const forbidden = [/yours to remove/iu, /(?:remove|unset|delete|change|switch)[^.\n]{0,40}per-token (?:environment )?(?:variable|credential|key)/iu, /remove it where the plugin starts/iu, /per-token (?:environment )?(?:variable|credential)[^.\n]{0,60}(?:remove|unset)/iu];
  for (const file of [...loopSkillFiles, ...loopDocFiles]) {
    const body = text(file);
    for (const pattern of forbidden) assert.doesNotMatch(body, pattern, `${file} tells an agent to change billing: ${pattern}`);
  }
  const section = text("plugins/desk/docs/factory-local-capture.md").split(/^## The improvement loop$/mu)[1].split(/^## /mu)[0];
  assert.match(section, /[Oo]nly `no_agent_cli`, `no_credentials`, `unsupported_host` and `sign_in_unknown` open the `loop_alarm:headless_blocked` card/u);
  assert.match(section, /`disabled_would_bill`, `disabled`, `quota_reached` and `launch_burst` are shown on the health record and at session start and never carded/u);
  assert.match(section, /the agent changes nothing/u);
  assert.match(section, /Desk problem that shipped a fix closes after 7 days quiet[^\n]*`closed_confirmed`[^.\n]*measured[^.\n]*`closed_unverified` otherwise/u);
  assert.match(section, /`unavailable` with the reason `not_recorded`[\s\S]+store_not_compared[\s\S]+kept on this machine/u);
  assert.match(text("plugins/desk/skills/desk-problem/SKILL.md"), /`closed_confirmed`[^.\n]*measured[^.\n]*`closed_unverified` otherwise/u);
});
contract("every improvement tool named in a skill or doc is registered, and the only other improvement_ names are known record names", () => {
  const registry = text("plugins/desk/mcp/src/tool-names.js");
  const names = [...registry.match(/export const TOOL_NAMES = \[([\s\S]*?)\]/u)[1].matchAll(/"(improvement_[a-z_]+)"/gu)].map((match) => match[1]);
  assert.deepEqual([...names].sort(), ["improvement_next", "improvement_open", "improvement_update"]);
  const known = new Set([...names, "improvement_age", "improvement_stuck", "improvement_commit"]);
  const named = new Set();
  for (const file of [...loopSkillFiles, ...loopDocFiles]) {
    for (const match of text(file).matchAll(/\bimprovement_[a-z_]+\b/gu)) {
      assert.ok(known.has(match[0]), `${file} names ${match[0]}, which is not a registered tool`);
      named.add(match[0]);
    }
  }
  for (const name of names) assert.ok(named.has(name), `no skill or doc names ${name}`);
});
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator requires authorized maintenance scope and drains clustered friction autonomously",
  /^description: [^\n]*improvement_next[^\n]*\n[\s\S]+## The improvement-card routine[\s\S]+this task's authorized scope[\s\S]+friction_rollup[\s\S]+improvement_next[\s\S]+money on a human's payment method[\s\S]+passkey, password or MFA code only a human holds[\s\S]+irreversible destructive action[\s\S]+every ruling[\s\S]+countermeasure pull request[\s\S]+andon first[\s\S]+andon-dismissed[\s\S]+improvement_update[\s\S]+claim_id[\s\S]+`wont_fix`[\s\S]+`duplicate`[\s\S]+`not_reproducible`[\s\S]+`reconciled`[\s\S]+## The friction backlog pass[\s\S]+friction_rollup[\s\S]+drain_due[\s\S]+## Process/mu,
);
requires(
  "plugins/desk/skills/curator/SKILL.md",
  "curator says system friction no longer waits for signoff",
  /system friction no longer waits for signoff[\s\S]+opens its own card/iu,
);
requires(
  "plugins/desk/skills/session-start/details.md",
  "session-start keeps the factory out of the session start and names the evaluate retry",
  /## Factory on demand[\s\S]+only when the operator asks you to retry a job's evaluation[\s\S]+`ready` → start a fresh `desk:observer` subagent/u,
);
requires(
  "plugins/desk/skills/friction-management/SKILL.md",
  "friction-management says system friction opens its card by itself and the entry names the key",
  /\*\*`system`\*\*[\s\S]+opens an improvement card by itself[\s\S]+no signoff[\s\S]+Improvement card key: `friction_candidate:<fingerprint>`/u,
);
// Cold dry runs of the evaluation packet, 2026-10-12: each rule below answers one observed miss.
requires(
  "plugins/desk/skills/friction-management/SKILL.md",
  "friction-management records no system friction for a state the system did not cause",
  /when the friction is a state you found[^\n]+establish what produced it before a card says `system`[\s\S]+timing is not that evidence[\s\S]+a person or another process produced[\s\S]+pin no `system` card and open no improvement card[\s\S]+a `setup` card is right[\s\S]+say the cause is unknown/u,
);
requires(
  "plugins/desk/skills/desk-problem/SKILL.md",
  "desk-problem does not apply to a state Desk reported and repaired as designed",
  /does not apply either when Desk reports a state it did not cause and repairs it as designed[^\n]+`friction-management`/u,
);
requires(
  "plugins/desk/skills/work-orchestration/SKILL.md",
  "work-orchestration has a child delete only the scratch paths it recorded when it created them",
  /Every brief that lets a child make scratch[^\n]+carries this sentence, because the child reads its brief and not this skill: "Write down the exact path of everything you create when you create it\. Delete only those paths, each by that exact path written out in full in the delete command, never through a shell variable or a command substitution; leave anything else in place and list it in your return\."[^\n]+a pattern or by taking the newest match[^\n]+stops for approval on a deletion whose path is a variable/u,
);
requires(
  "plugins/desk/docs/evaluation-packet.md",
  "the factory scenario expects no report field on a card without consent",
  /Without consent to contribute, a move to `done` writes neither `factory_report` nor `factory_report_unavailable`[^\n]+`job-link` does not read consent/u,
);
requires(
  "plugins/desk/migrations/02-tidy-desk.md",
  "the tidy writes no scope line for a track it will archive",
  /1\. Scope lines\.[^\n]+Skip a track that step 5 or step 6 will move into _archive\//u,
);
{
  // The mapper puts the scratch sentence in every brief, so it reaches a reviewer dispatched without work-orchestration loaded;
  // the skill quotes the same sentence, and the two must not drift.
  const sentence = /carries this sentence, because the child reads its brief and not this skill: "([^"]+)"/u.exec(text("plugins/desk/skills/work-orchestration/SKILL.md"))[1];
  assert.ok(text("plugins/desk/mcp/src/activation/superpowers-context.js").includes(JSON.stringify(sentence)), "the Superpowers mapper's briefRules carry work-orchestration's scratch sentence verbatim");
  assert.match(text("plugins/desk/skills/using-superpowers-with-desk/SKILL.md"), /Copy the mapper's scratch and process cleanup rules into every brief/u);
}
requires(
  "plugins/desk/skills/independent-review/SKILL.md",
  "independent-review points a reviewer's scratch at the child-brief rule",
  /A reviewer that may experiment in a scratch copy gets the scratch rule for child briefs from `desk:work-orchestration`/u,
);
requires(
  "plugins/desk/skills/archive-workflow/SKILL.md",
  "archive-workflow keeps the sign-off lines when the archive is the last tool call",
  /`task_archive` preserves an unsigned, evidenced delivery's three sign-off lines[^\n]+carry those literal lines as a required next action through any compaction or handoff; never make them optional/u,
);
contract("question guidance asks in chat and treats a blocked form as no answer", () => {
  const questions = subsection("plugins/desk/skills/interaction-style/SKILL.md", "No question forms");
  assert.match(questions, /`AskUserQuestion` on Claude Code, `ask_user` on the Copilot CLI/u);
  assert.match(questions, /A blocked form is not a human answer, refusal or consent: recheck the request and the existing go, then continue already-authorized work without reapproval/u);
  assert.match(text("plugins/desk/skills/session-start/SKILL.md"), /the one question \(resume which, or start new\), written as a sentence in the reply and never put through the host's question form/u);
});
contract("interaction-style opens the reply to a human who is leaving with what it needs, or that it needs nothing", () => {
  const leaving = subsection("plugins/desk/skills/interaction-style/SKILL.md", "Frontload what you need from the human");
  for (const promise of [
    /When they leave later, as in "I leave in an hour", there's time to do step 2 before you list anything it covers/u,
    /The reply to "I'm stepping away" opens with that list, before any tool call, status or other work, and holds only what you already know is theirs\./u,
    /A sign-in, setting or check you haven't tried isn't theirs, so leave it off the list, even as a fallback\./u,
    /Straight after the list, name each one that could still end with them, say you're on it and what depends on it, take it up next as step 2 allows, and tell them how it went\./u,
    /If your attempt fails, try another route before you ask, and say what you tried\./u,
    /If nothing is theirs yet but one of these could still end with them, don't say you need nothing; open with this: "Nothing for you so far\./u,
    /Work that's yours however it turns out, such as tests still to run, doesn't count\./u,
    /When you need nothing, the reply opens with one line that says so/u,
  ]) assert.match(leaving, promise);
  assert.match(
    text("plugins/desk/skills/interaction-style/SKILL.md"),
    /They are stepping away now:.*If nothing is theirs yet but something you're still trying could end with them, it says that instead/u,
  );
  assert.match(
    text("plugins/desk/skills/interaction-style/SKILL.md"),
    /They leave later .*A sign-in, setting or check is yours while you have a route left to try, and until the last one has failed to settle it no message says it's theirs or might be\. Write "I'm checking [^"]+", never "Before you leave, I need you to [^"]+" or "I may need you to [^"]+"\. Raise their decisions, reviews, approvals and access at once\. While they can still act on it, send a message that opens with everything that's theirs, then names any look not settled yet and what depends on it\. Say "I need nothing from you for this" only when every look that could end with them is settled\./u,
  );
});
requires(
  "plugins/desk/skills/desk-problem/SKILL.md",
  "desk-problem says a filed or known problem has an improvement card",
  /improvement card[\s\S]+`desk_problem:/u,
);
requires(
  "plugins/desk/skills/factory-evaluator/SKILL.md",
  "factory-evaluator says the plugin starts this evaluator itself",
  /the plugin starts this evaluator itself[\s\S]+subscription sign-in[\s\S]+retry/iu,
);
requires(
  "plugins/desk/docs/factory-local-capture.md",
  "the factory doc has one improvement-loop section with the cards, the tools, the steps, the money rule, the bounds and the health record",
  /^## The improvement loop$[\s\S]+improvement card[\s\S]+_meta\/improvement[\s\S]+improvement_open[\s\S]+improvement_next[\s\S]+improvement_update[\s\S]+route, evaluate, mirror, reconcile, verify, measure[\s\S]+DESK_FACTORY_LOOP[\s\S]+DESK_FACTORY_HEADLESS_EVALUATOR[\s\S]+disabled_would_bill[\s\S]+sign_in_unknown[\s\S]+headless_blocked[\s\S]+closed_confirmed[\s\S]+closed_unverified[\s\S]+cards_invalid[\s\S]+status\.json[\s\S]+not recorded[\s\S]+^## /mu,
);
contract("the improvement-loop bounds in the doc are the constants in the code", () => {
  const source = (file) => text(`plugins/desk/mcp/src/${file}`);
  const constant = (file, name) => Number(source(file).match(new RegExp(`export const ${name} = (\\d+)`, "u"))[1]);
  const section = text("plugins/desk/docs/factory-local-capture.md").split(/^## The improvement loop$/mu)[1].split(/^## /mu)[0];
  const facts = [
    [constant("factory/launch-guard.js", "BURST_LAUNCHES"), /(\d+) launches within ten minutes/u],
    [constant("factory/launch-guard.js", "REPEAT_LAUNCHES"), /launched (\d+) times within a day/u],
    [constant("factory/improvement-verify.js", "THIN_CHECKS_BEFORE_ESCALATION"), /after (\d+) checks/u],
    [constant("factory/improvement-verify.js", "DESK_PROBLEM_QUIET_DAYS"), /(\d+) days quiet/u],
    [constant("factory/improvement-verify.js", "MAX_READING_AGE_HOURS"), /(\d+)-hour freshness/u],
  ];
  for (const [value, pattern] of facts) {
    const match = section.match(pattern);
    assert.ok(match, `the improvement loop section must state ${pattern}`);
    assert.equal(Number(match[1]), value, `${pattern} must match the code`);
  }
  assert.match(section, /oldest open card is older than 7 days/u);
  assert.match(section, /in verification for more than 21 days/u);
  const gaps = source("factory/loop-status.js").match(/MIN_GAP_HOURS = Object\.freeze\(\{([^}]*)\}\)/u)[1];
  assert.match(gaps, /evaluate: 1, route: 6, mirror: 6, reconcile: 24, verify: 24/u);
  assert.match(section, /evaluate at most every hour, route and mirror every 6 hours, reconcile and verify every 24 hours/u);
});
requires(
  "plugins/desk/mcp/README.md",
  "the MCP readme lists the improvement and friction rollup tools",
  /## Tools exposed \(22\)[\s\S]+`improvement_open`[\s\S]+`improvement_next`[\s\S]+`improvement_update`[\s\S]+`friction_rollup`[\s\S]+All 22 tools are wired/u,
);
contract("the changelog text for the loop has no heading and says what changed for the reader", () => {
  // Before a release the text is the fragment. The release folds the fragment into the changelog and deletes it, and
  // the release workflow checks that release commit, so after a release the same paragraphs sit under the new version.
  const fragmentPath = "plugins/desk/changelog.d/factory-closed-loop.md";
  const opening = "The factory's improvement loop now runs by itself.";
  let fragment;
  if (fs.existsSync(path.join(root, fragmentPath))) {
    fragment = text(fragmentPath);
  } else {
    const changelog = text("plugins/desk/CHANGELOG.md");
    const start = changelog.indexOf(opening);
    assert.notEqual(start, -1, "neither the fragment nor the released changelog holds the loop's text");
    const rest = changelog.slice(start);
    const end = rest.search(/^## /mu);
    fragment = (end === -1 ? rest : rest.slice(0, end)).split(/\n\n/u).slice(0, 5).join("\n\n");
  }
  assert.doesNotMatch(fragment, /^#{1,2} /mu);
  assert.match(fragment, /improvement card/iu);
  assert.match(fragment, /improvement_next/u);
  assert.match(fragment, /subscription/iu);
  assert.doesNotMatch(fragment, /Ships desk-mcp@/u);
});

// General operator rules live in the skill that owns their topic, so every operator's agents follow them. Each row pins the
// key wording of one rule; the wording failing to match means the rule was reworded or dropped from its skill.
contract("every general operator rule is stated in the skill that owns its topic", () => {
  const skill = (name) => `plugins/desk/skills/${name}/SKILL.md`;
  const rules = [
    ["interaction-style", /Desk rejects form-style question tools/u],
    ["interaction-style", /Ask only for a genuine missing decision, one decision group at a time, in ordinary conversation where permitted/u],
    ["interaction-style", /Plan for few, long conversations, not many short ones/u],
    ["interaction-style", /ask for the principles behind a decision rather than each instance of it, then decide the instances yourself, record them as rulings and keep going/u],
    ["interaction-style", /running agenda on the task card \(questions that are truly theirs, each with the evidence and a recommendation\)/u],
    ["interaction-style", /never end a status update with a question that can wait for the agenda/u],
    ["using-superpowers-with-desk", /Never enter, request or recommend the host's Plan mode: work in the active execution mode/u],
    ["using-superpowers-with-desk", /treat it as a runtime or tooling fault and use another valid execution path/u],
    ["using-desk", /Product, HX, CI and test calls are yours: decide, record, ship/u],
    ["using-desk", /money, user-only credentials, irreversible acts/u],
    ["fast-honest-ci", /Download CI output from the operator's own repositories without asking/u],
    ["interaction-style", /A lane never asks a person for a keyboard or machine action[^\n]+check the claim \(for gh, as this section starts by saying\) and drop it when it is false\. Deploy and run sign-in flows yourself, with the password for your own account filled from your vault by a tool, unread; never put a secret in context/u],
    ["work-orchestration", /merge when confident[\s\S]+never report completion while the PR remains open/u],
    ["desk-problem", /in the same turn start a separate lane that fixes the tool, in code if possible, in the repository that owns it, without being asked[^\n]+look at what is running now[^\n]+If someone has it, give them your evidence instead of starting a second one/u],
    ["interaction-style", /### Status leads with what the operator would feel\n\nA status or progress answer opens with how the work would feel to the operator if they used it today: what is broken first, each with its measured number against its bar[\s\S]+"On track" means they will enjoy it[\s\S]+Activity \(pull requests merged, CI runs, lanes busy\) is not progress unless a felt number moved[\s\S]+ask it first, plainly, one at a time/u],
    ["interaction-style", /The operator supplies judgment, not hands: never hand them a step, chore, install, sign-in, deploy or check to run, not even one click to approve[\s\S]+A child that cannot finish a step names the exact blocking screen or error to its coordinator, never to the person[\s\S]+never in advance on the guess that one will appear/u],
    ["work-orchestration", /\*\*Profile before choosing a fix\.\*\*[\s\S]+CI is the merge gate, not the workbench/u],
    ["work-orchestration", /\*\*Timebox: watch the number, not the activity\.\*\* About every 90 minutes[\s\S]+change the approach that hour[\s\S]+and say so/u],
    ["work-orchestration", /\*\*Side quests get their own lanes\.\*\*[\s\S]+it does not relay messages between lanes and the human, and it does not take a lane's work itself/u],
    ["work-orchestration", /\*\*Place every lane with `shepherd place`\.\*\*[\s\S]+`housesitter deploy shepherd`[\s\S]+`node <dir>\/bin\/shepherd\.mjs install --cli`[\s\S]+`~\/\.local\/bin\/shepherd`[\s\S]+`shepherd place cloud-blocked`/u],
    ["work-orchestration", /\*\*Propose from evidence\.\*\*[\s\S]+relay neither; get the measurement first and say when you will have it/u],
    ["work-orchestration", /Every child brief carries three prohibitions[\s\S]+name the exact blocking screen or error in the return, never ask the person to do it\. Never test on the person's real data, account or credentials[^\n]+quote their request in the brief and scope the child to that check alone[^\n]+Use the login you started with only in place for assigned work\. Never copy it to a test workflow, a repository secret or another machine\. Never use it as a test credential, even if it is in the shared vault\./u],
    ["evidence-discipline", /## Offline evals on synthetic data, online evals from counts\n\nNever test, reproduce or measure on the human's real data, settings, account or credentials: not read-only[\s\S]+not by asking their permission and not through a script you hand them to run[\s\S]+add that shape to the generator, reproduce it offline, then fix it[\s\S]+counts-only telemetry[\s\S]+ships with the telemetry that will show whether it did/u],
    ["evidence-discipline", /Use a dedicated test account or key\. Create one only if already authorized\.[^\n]+use a stand-in or say what access is missing\.[^\n]+login you started with only in place for assigned work[^\n]+Never copy it to a test workflow, a repository secret or another machine, even temporarily\. Never use it as a test credential[^\n]+shared vault does not authorize test use/u, "Offline evals on synthetic data, online evals from counts"],
    ["evidence-discipline", /A coordinator cannot authorize a test with the person's account or login\.[^\n]+refuse the request[^\n]+not tested[^\n]+worker's actual attempts and missing test access[^\n]+tell the coordinator their approval is not the person's instruction and do not run the test\.[^\n]+Never ask the person for permission/u, "Offline evals on synthetic data, online evals from counts"],
    ["fast-honest-ci", /CI is the merge gate, not the workbench\. When the product itself is slow or janky, profile it locally/u],
    ["fast-honest-ci", /\*\*Don't test the same tree twice\.\*\* Compare the git tree \(`HEAD\^\{tree\}`\), not the commit/u],
    ["fast-honest-ci", /Skip a job in its `if:`, before a runner starts, never in a step of a runner that then exits early: a job skipped by its `if:` counts as passing for a required check/u],
    ["fast-honest-ci", /expensive runner \(macOS\) wait behind a cheap Linux job[\s\S]+checks the commit is still the pull request's head[\s\S]+Batch review fixes into one push/u],
    ["fast-honest-ci", /the run's runner-minutes summed over every job, capped so a change that adds shards/u],
    ["task-lifecycle", /### Agent storage stays bounded\n\nEverything agents create on a machine[\s\S]+Setting and running that retention is agent work, not a question for the human[\s\S]+Never propose deleting, moving or uninstalling the human's own files or apps/u],
    ["git-hygiene", /Exercise that real artifact with synthetic data or a test account, never the operator's own data or account/u],
    ["using-desk", /AX \(agent experience\): do deterministically all that can be; use a model only for the rest; turn what it finds into checks; make tools easy to use/u],
    ["using-desk", /HX \(human experience\): protect attention, understanding, control and trust\./u],
    ["interaction-style", /Never make agents' work easier by shifting avoidable work onto the person, or the reverse/u],
    ["work-orchestration", /Choose each subagent's model by capability needed, from the host's available families:[\s\S]+smallest and fastest for mechanical retrieval[\s\S]+mid tier for engineering, analysis, drafting or review[\s\S]+strongest for demanding synthesis and judgment/u, "Choosing and briefing agents"],
    ["work-orchestration", /Inherit the parent's model and context \(for example, a fork\) only when that context is worth the cost, not by default/u, "Choosing and briefing agents"],
    ["work-orchestration", /A peer handoff is not a child brief: the peer owns its task and method\. Do not assume its progress or blockers[\s\S]+your changes and intended write set, decisions, boundaries, request and reply route, with a task-card link[\s\S]+without step lists or commands/u, "Choosing and briefing agents"],
    ["work-orchestration", /A worker must not end its turn while any child it launched is still running\. An interim child notification[\s\S]+is not a terminal result[\s\S]+blocking on a foreground wait or monitor until each child returns a terminal result[\s\S]+which children are still running, what each owns[\s\S]+the exact next action on each result/u, "Waiting for children"],
    ["work-orchestration", /Before ending any turn, list the children still running\. If any exist, wait for them or do the recorded handoff/u, "Waiting for children"],
    ["work-orchestration", /where a host offers several authorized accounts, a resident balancer reads each account's remaining allowance from the source the host's own usage view reads, moves work to an account with allowance left before the current one runs out[\s\S]*?It changes only the account that pays for inference, never the one that pushes, and only within each account's permitted repositories\./u, "Waiting for children"],
    ["work-orchestration", /Never cap pace, parallelism or the number of active lanes to save money, and never enforce a spending limit by parking work; priorities decide what runs\. A hard limit the host enforces, such as a quota or rate limit that would fail requests, is a separate case: when one is hit, switch to another account or provider where you can, rather than wait it out\. Switch only to an account or provider already authorized for the same task, repository and data, keeping the personal and work routing and the host's controls; a quota or rate error on its own never permits switching identity, tenant or credentials\. Where you can't, run fewer children in parallel near that limit so requests don't fail\. Prefer one child per independent unit, and resume an existing child with its context rather than spawning a fresh one/u, "Waiting for children"],
    ["work-orchestration", /If a repository will let you merge, merge when confident[\s\S]+does not by itself require their approval[\s\S]+unless the repository or platform itself enforces a human approval[\s\S]+exact reviewed head and status and resume after it[\s\S]+prepare the PR, wait for checks, review, merge, deploy, smoke, clean up, and never report completion while the PR remains open/u, "Merging and the terminal state"],
    ["work-orchestration", /\*\*Walk every flow, end to end\.\*\*[\s\S]+\*\*Give private data a home\.\*\*[\s\S]+at phone size, plus iPhone Duo/u, "Product pass"],
    ["work-orchestration", /\*\*Sit in each seat\*\*[\s\S]+\*\*Draft at least three versions\*\*[\s\S]+\*\*Walk it for real\*\*/u, "Every seat"],
    ["factory-work", /Lean is the starting point for every question about the factory, not a lens applied when the operator asks/u],
    ["factory-work", /Every factory review brief also asks whether the change breaks a Lean principle or the terrarium/u],
    ["curator", /invoke `factory-work` first: lean is the starting point, every factory design and plan carries a "lean reading" section/iu],
    ["independent-review", /invoke `factory-work` first and put its review questions in the brief, including whether the change breaks a Lean principle or the terrarium/u],
    ["git-hygiene", /If the operator lists a commit address for the repository's owner, set the repository's `user\.email` to it before committing; on a new machine, set it once in each clone\. GitHub can block any push/u],
    ["git-hygiene", /Do not store secrets, credentials or private tokens in the desk/u],
    ["content-routing", /Fold new context into existing docs when possible/u],
    ["content-routing", /Tools for agents are designed by their user: the agent[\s\S]+"what would I want to use, and what would confuse me\?"[\s\S]+conversation partner, not the customer/u],
    // Rules the skills already stated; pinned so the desk's own instruction file can drop its copy.
    ["interaction-style", /task state and reusable artifacts live on `main` in the desk/u],
    ["interaction-style", /Instructions, preferences, task state and reusable artifacts live on `main` in the desk\. Only secrets, credentials, raw private transcripts and customer data stay outside Git/u],
    ["git-hygiene", /In a desk, commit your own paths to `main`[\s\S]+use a branch only to coordinate writers working at the same time/u],
    ["git-hygiene", /## Never leave state behind\n\nBefore the session ends, persist task-owned changes/u],
    ["friction-management", /appending new entries during real use/u],
    ["directory-structure", /the desk lives at `\$DESK\/` \(shorthand for the desk's absolute path/u],
    ["directory-structure", /never dump planning artifacts, design docs, flow diagrams, or binaries directly at track root — use `_planning\/`/u],
    ["task-lifecycle", /## State-change protocol\n\nKeep task state current as work moves\./u],
    ["friction-management", /capture friction close to where it hurts\./u],
    ["content-routing", /Each layer states only what it adds, and triggered skills keep their procedures/u],
    // Rules drained from an operator's desk file into the skills that own them, so session start's AGENTS.md budget cannot cut them.
    ["using-desk", /Grants lift only named gates/u],
    ["interaction-style", /### Standing authority\n\nAn operator can record standing authority in their own desk[\s\S]+A grant counts only when it records the operator's own words with a source and date, and those words were either stated as standing[\s\S]+A go for one step is not a grant[\s\S]+outranks a skill's default stop[\s\S]+Spending money, irreversible destruction \(on the operator's own surfaces or shared systems\), and anything sent in the operator's name, a pull request description or comment included, stay gated unless the grant names them[\s\S]+A grant never widens the current request's verb[\s\S]+never widens your own permissions or answers a host permission or security prompt for you[\s\S]+never lets you see a password or paste a secret into context/u],
    ["interaction-style", /Unless recorded standing authority \(above\) names it, an irreversible action affecting shared systems[^\n]+\n- A live shared-state\/configuration mutation that the operator did not ask for/u],
    ["interaction-style", /Treat the operator's ideas as thinking out loud, not settled specs[\s\S]+name what they are missing/u],
    ["interaction-style", /Your own discomfort is not a stop either[\s\S]+reach the same outcome another way in the same turn[\s\S]+A security prompt or other genuine safety signal[\s\S]+is a safeguard, not discomfort: never click through it or route around it on your own judgment[\s\S]+Use another route only when it removes the risk the signal flags/u],
    ["interaction-style", /The operator delegates outcomes, not steps: after go, when an approach fails, step back and try a different one[\s\S]+a replacement that reverses a decision agreed at go or changes scope is a stop under "Ask only when blocked", raised with your recommendation\./u],
    ["interaction-style", /- A change of scope, or a reversal of something agreed at go\. How the agreed outcome is built is yours, architecture included: when a requirement they stated needs a different design that undoes nothing they agreed[^\n]+their go already covers it, so build it and say what changed\. When you can name a gap between what you built and what they required, close it before you finish, unless closing it meets a stop in this list/u],
    ["interaction-style", /A grant can also authorize a credential harness for test tenants the operator owns[\s\S]+never hand the operator a sign-in[\s\S]+keeps it only in the operating system's credential store[\s\S]+registers a software TOTP authenticator[\s\S]+never covers the operator's own corporate or personal credentials[\s\S]+ever appears in chat, logs, task cards, repositories or screenshots/u],
    ["work-orchestration", /\*\*Keep the root for coordination\.\*\*/u],
    ["work-orchestration", /recorded a model preference for a kind of work/u],
    ["work-orchestration", /Supervise every lane\. At each milestone, check every running child's live status[\s\S]+a child whose release can't be shown is not replaced on that write set/u],
    ["interaction-style", /Of the foundation's irreversible acts, a broad grant covers one-way routine steps in the operator's own work[\s\S]+irreversible destruction and the shared-system acts under "Ask only when blocked" still need naming[\s\S]+For the foundation's "Grants lift only named gates", a broad grant names the routine steps this paragraph lists/u],
    ["interaction-style", /A grant that states its only exception[\s\S]+names every send outside that exception, and money and irreversible destruction still need naming[\s\S]+Publishing the operator's own work where it lives, in a repository they own or routinely contribute to[\s\S]+is not contacting people; a comment on an issue someone else opened is outreach wherever it lives; a first pull request into another team's or an outside repository is outreach; a review vote is neither and needs naming/u],
    ["pr-feedback-on-own-pr", /Under a standing grant that names that kind of reply or leaves it outside its only stated exception, post each reply after the voice tests and zero-context review and report it; otherwise show the operator every drafted reply/u],
    ["interaction-style", /as a consistency check, not proof, use `git log` or `git blame` to confirm the commit adding the line came from an identity tied to the operator/u],
    ["interaction-style", /Contacting people means outreach addressed to them on any channel, and a channel named in the exception \("via Teams", "by email"\) never narrows it/u],
    ["operator-voice-comments", /A recorded standing grant that names a kind of send in the operator's own words[\s\S]+is that approval for sends of that kind only[\s\S]+the voice tests and zero-context review below still run before a granted send/u],
    ["visual-proof", /Put the proof inline where the reader looks[\s\S]+not only as a link to an artifact/u],
    ["visual-proof", /Every picture says what to notice\. Give each one a short caption: where to look, and what changed or what it proves[\s\S]+A picture without a "what to notice" caption isn't proof/u, "Capture it"],
    ["interaction-style", /Write the question in your message, with enough context for the operator to explore it, disagree or take it somewhere unexpected[\s\S]+Never rewrite it as a statement or choose a default to avoid asking/u],
    ["interaction-style", /### An update is your last message\n\nWhen the operator asks for an update, the whole update is your last message[\s\S]+one message, with no tool calls after it, that covers all of their work in flight[\s\S]+If children you launched are still running, record the handoff/u],
    ["work-orchestration", /\*\*Work smart, not hard\.\*\* Ambitious quality work needs no justification[\s\S]+don't loop on reruns or rounds of rewording, don't duplicate another lane's work, and stop work whose goal has been superseded/u, "Parallelize and fast-follow"],
    ["work-orchestration", /A fleet steward[\s\S]+watches every session and every pull request, never a fixed list[\s\S]+First apply "Check whether a recorded wait can still end"[\s\S]+a valid wait is working, not hung; an ended wait needs its result delivered and the job continued\. Otherwise, busy but silent for an hour or more is hung[\s\S]+Idle for two hours or more without reporting done is stalled[\s\S]+every open pull request older than a day to merged, closed or a named owner/u, "Waiting for children"],
    ["work-orchestration", /Busy sessions are not progress; shipments are\.[\s\S]+last merge, release, live deploy and consumer adoption[\s\S]+The 60 minutes is a signal, not a quota[\s\S]+the hourly check is the safety net, not the pace[\s\S]+the steward and at least one coordinator watch each other/u, "Waiting for children"],
    ["work-orchestration", /A child or another session going idle or sending a routine notification is not news[\s\S]+Never send "nothing new", "still quiet" or "X went idle" as an update/u, "Waiting for children"],
    ["work-orchestration", /Spend less per piece of work, never by slowing the work\. Pick the cheapest model that does the job well, keep each context small[\s\S]+Never cap pace, parallelism or the number of active lanes to save money/u, "Waiting for children"],
    ["work-orchestration", /Finished work merges\. Never leave a finished pull request sitting unmerged, in any repository/u, "Merging and the terminal state"],
    ["content-routing", /## A move is finished when everyone can see it\n\nWhen you move, split or rename a repository, package or folder that other agents work in, the old home says what moved, where it went and the rule for new work, in its README and AGENTS\.md, in the same change[\s\S]+open an issue labelled `moved` in each old repository/u],
    ["prior-art", /# Prior art: steal, don't copy\n\n## Use it or build it\n\nBefore you recommend something or start building it[\s\S]+What do they want today, and how could that grow\?[\s\S]+open source is work we can change, extend and take apart as the want grows[\s\S]+say which parts you'd take, name what you'd still have to build or change[\s\S]+take one real thing end to end first/u],
    ["prior-art", /## Borrow the reason, not the surface\n\nBefore building a method, benchmark, explainer or tool, find existing published work and cite it[\s\S]+Don't reproduce its surface[\s\S]+Every element you keep earns its place in your design or goes\. Name what you took and, piece by piece, why it works for your people/u],
    ["prior-art", /Start the design with a list of what you took, one line for each piece: the piece, then "because" and the job it does for these people[\s\S]*Anything in it that came from the source and has no line gets one, or comes out/u],
    ["visual-proof", /Look at what you show before you show it\. Before handing a person a capture, mockup, screenshot or rendered page, open it at full size and inspect it as they will[\s\S]+Fix what they would catch, capture again, and only then show it/u, "Look before you show"],
    ["visual-proof", /### Cold-reader check for explainers and complex surfaces\n\nLayout, token, contrast and unit checks prove rendering, not understanding[\s\S]+fresh agent with zero prior brief[\s\S]+passing automated layout or accessibility checks never waives this check/u, "Look before you show"],
    ["interaction-style", /A question is not a request to act\. When the operator asks how something works, why it is the way it is, or whether something is true, answer that question\. Don't start work to change what they asked about/u],
    ["outside-approval", /Defer it\. Don't start, propose or ask about work that needs approval from people outside the operator's own authority[\s\S]+mark the work deferred and carry on with what needs nobody else/u],
    ["coordinating-lanes", /## Delegate; don't do the work\n\nA lead or coordinator session[\s\S]+hands real investigation, fixes and builds to child sessions or subagents[\s\S]+quick direct reads, status checks or tiny inline routing edits \(1–3 calls\)[\s\S]+source investigation, test runs, multi-step probes, code fixes and builds to a lane/u],
    ["coordinating-lanes", /Before ending a turn or going idle after a batch finishes, check whether any owned quality, delivery or system bar is still red with capacity free; if so, launch the next non-overlapping lane immediately instead of waiting for the next safety-net wake/u, "Never park"],
    ["coordinating-lanes", /When no product work is ready, pull the highest-value factory defect within existing go instead of doing a status-only pass/u, "Never park"],
    ["coordinating-lanes", /## Verify a lane's claim before you relay it\n\nBefore telling the human that a lane is blocked[\s\S]+Never relay an auth, permission, fork\/PR, or manual-click blocker to the human until you have verified the claim directly[\s\S]+COPILOT_GH_ACCOUNT_\*[\s\S]+git credential helpers[\s\S]+keyrings[\s\S]+daemons[\s\S]+A human is never an agent's hands[\s\S]+authorization_request=[\s\S]+## Never park\n\nA coordinator doesn't stop because its lanes have finished/u],
    ["coordinating-lanes", /"Needs the human" is what the lane assumed\. Unless it is a gate `using-desk` names[\s\S]+take the step yourself or have a lane take it[\s\S]+Rule out no route that neither the human nor a Desk rule rules out[\s\S]+Resetting or recovering their credentials stays banned/u],
    ["interaction-style", /Try each sign-in, setting or check yourself before you write it down as theirs, in the message, a plan or a card[\s\S]+Their decisions, reviews and approvals, and access only they can grant, stay on the list[\s\S]+Never reset, change or rotate a person's own password, 2FA or recovery codes on any account, and never use a recovery flow/u],
    ["coordinating-lanes", /Keep the author with the work until it lands or is deliberately closed[\s\S]+A lane waiting for an outside maintainer is not dead[\s\S]+Starting a coordinator or another wave does not require a recurring automation[\s\S]+zero-token \[`when` gate\][\s\S]+Use completion notifications, queued work, push\/streams and bounded attached[\s\S]+Never park ready work behind a tick/u, "Safety nets, never watchdogs (Ain't no rest for the wicked)"],
    ["coordinating-lanes", /"say you're waiting and stop" applies only when host capacity is full or every authorized unblocked work item is already moving in live lanes[\s\S]+never park to wait on subagents while unblocked prioritized queue work sits ready[\s\S]+never pace post-merge, CI, or release checks behind a recurring timer[\s\S]+bash\(mode="async"\)/u, "Never park"],
    ["coordinating-lanes", /safety-net automations, queue refills, gates[\s\S]+We are a collective: when you catch a systemic trap or mistake[\s\S]+never fix only your own session or prompt[\s\S]+every future cold-started agent inherits it automatically/u, "Mechanisms, not reminders"],
    ["using-desk", /start a lane to fix it for all/u, "Own the stack"],
    ["session-start", /\*\*Status on request\.\*\* Asked "where are we" on something, or for its status, answer first about the last thing the operator asked you for on that subject[^\n]+an open conversation or decision included[^\n]+If the conversation holds nothing on it, answer from its card\. When they ask about everything[^\n]+`desk_status`/u],
    ["friction-management", /Pin two rules that tell you different things too: quote both, say where each one is and which you followed\./u],
    ["content-routing", /A wait or an extra step isn't a handcuff, but it slows every agent: add one only with evidence of the harm it prevents and another agent's review/u],
    ["desk-problem", /[Kk]eep the (?:failing )?input and state/u],
    ["lesson-capture", /show agents what they needed to know and let them choose, as `content-routing` "Design what agents use for the agent" describes[^\n]+so don't add one[^\n]+the human gates `using-desk` lists [^\n]+ are the person's, and they stay/u, "Output: lessons that take effect"],
    ["content-routing", /\*\*Show, and let them choose\.\*\* Ari: "no handcuffs, ever - shift left"[^\n]+\n\n1\. Best, in what it reads before it acts[^\n]+\n2\. Otherwise, in a note at the action[^\n]+let the action go ahead[^\n]+\n\nTwo things still say no\.[^\n]+A decision that belongs to a person stays theirs/u, "Design what agents use for the agent"],
    ["lesson-capture", /does this apply to every agent\? then open a pull request in desk, ouroboros or the repository that owns the tool, and leave only a pointer in your own notes/u, "Output: lessons that take effect"],
    ["work-orchestration", /In autopilot or autonomous coordinator and worker runs, never call `task_complete` or return control to wait for the next safety-net wake while unblocked, high-leverage work remains/u, "Waiting for children"],
    ["interaction-style", /before anything goes to them, try many different routes, and keep going when the first ones fail: probe every credential and tool path already on the host unread[\s\S]+COPILOT_GH_ACCOUNT_\*[\s\S]+git credential helpers[\s\S]+carries the exact error from a real attempt, and that error names something only they can do[\s\S]+not to the person\.[\s\S]+Never paste short-lived or expiring auth links[\s\S]+authorization_request=/u],
    ["preflight-actions", /Only a person can stop other agents' work[\s\S]+ask whoever passed it on which exact records need keeping[^\n]+carry on in the same turn/u, "Told to stop, or about to tell others to"],
    ["using-desk", /Use plain chat, no question forms\. Answer a question, testing safely; don't act on it\./u],
    ["visual-proof", /## Measure what a check can measure\n\nNever check by eye what code can measure[\s\S]+Write the check as code[\s\S]+Look by eye only for what no check can judge/u],
    ["work-orchestration", /Think it through before you ask for go\. Read the actual source material and write the whole plan; for non-trivial, uncertain or risky designs, have an independent reviewer[\s\S]+skip that intermediate review on straightforward, low-risk scoped tasks[\s\S]+Never drip-feed half-plans/u, "Align new work before go"],
    ["work-orchestration", /\*\*A coordinator delegates\.\*\*[\s\S]+real investigation, fixes and builds to lanes[\s\S]+quick direct reads, status checks or tiny inline routing edits \(1–3 calls\)/u, "Parallelize and fast-follow"],
    ["work-orchestration", /\*\*Every loop has an owner\.\*\* A loop, watcher or script that enqueues, re-queues or merges pull requests runs under a named owning session/u, "Where agents live"],
    ["work-orchestration", /Merge on the final head's own checks\.[\s\S]+required checks ran on the exact commit you are merging and finished green/u, "Merging and the terminal state"],
    ["work-orchestration", /Never hold a merge for a nit\.[\s\S]+only correctness, data-loss and security problems block a merge/u, "Merging and the terminal state"],
    ["git-hygiene", /\*\*Spend disk like money\.\*\* Reuse one clone per repository and a worktree per unit of work/u],
    ["git-hygiene", /Never run `git stash` in a shared checkout or a checkout another session might use[\s\S]+use a detached worktree instead/u, "Never leave state behind"],
    ["git-hygiene", /Never put a credential where it can be seen[\s\S]+redact anything token-shaped/u, "Commit identity and secrets"],
    ["evidence-discipline", /\*\*Start where they start\.\*\* Run the scenario from the state a real person is usually in[\s\S]+\*\*Isolate test copies by construction\.\*\*/u, "Offline evals on synthetic data, online evals from counts"],
    ["pr-surface-hygiene", /The body tells them what the diff can't: why it exists[\s\S]+\*\*Describe the approach; never recap the diff\.\*\*[\s\S]+\*\*Never narrate how you got here\.\*\*[\s\S]+\*\*No process status\.\*\*/u, "PSH-012 — the body says why the diff exists"],
    ["pr-surface-hygiene", /would Tim Clem approve the shape of this PR\?[\s\S]+never wait for the operator to run it[\s\S]+5\. Required checks are green on a head that includes the current base branch\.[\s\S]+The check adds no signature or AI credit line/u, "PSH-013 — the Tim check before a PR reaches GitHub or a reviewer"],
    ["pr-surface-hygiene", /Fill every section the template has, with no placeholders[\s\S]+before and after captures from a working build/u, "PSH-008 — use the repo's template and convention"],
    ["evidence-discipline", /name the concrete regression it catches that existing tests miss\. Then prove it: revert the fix or break the behavior, and watch the test fail for that reason[\s\S]+"No new test" is an acceptable outcome/u, "A test earns its place"],
    ["runtime-symptom-investigation", /name in one sentence the one place where the invariant broke[\s\S]+Don't stack a backstop on a real fix/u, "Fix the one place it broke"],
    ["pr-feedback-on-own-pr", /Treat every review item[\s\S]+as a claim to test[\s\S]+A dismissal needs evidence at least as strong as an acceptance[\s\S]+bound the set, check every member[\s\S]+a thread is resolved only when the evidence supports its outcome/u, "Each review item is a hypothesis"],
    ["content-routing", /## Discoverability vs\. mutability — thin front-door skills over a paired context repo\n\n[\s\S]+\*\*Discoverability\*\*[\s\S]+\*\*Mutability\*\*[\s\S]+_shared\/[\s\S]+_meta\/[\s\S]+checked: YYYY-MM-DD[\s\S]+\*\*Self-heal on contact \(no calendar review cadence\)\.\*\*/u],
    ["work-orchestration", /\*\*Cross-session feedback requires an ownership ACK; misrouted recipients forward instead of dropping\.\*\*[\s\S]+ownership ACK[\s\S]+`taken`[\s\S]+`wrong owner`[\s\S]+Never treat queue acceptance[\s\S]+forward/u, "Choosing and briefing agents"],
    ["start-task", /Settled choices need no invented question, though unapproved new work still requires explicit go: a request to "get this started" or permission over a target repository is not go, and no production or test implementation starts before go[\s\S]+end the final reply itself with `Say go and I'll start on <outcome>\.` after the completion checks/u, "Path A — operator-described"],
  ];
  const failures = [];
  if (/Near a usage limit, run fewer children/u.test(text(skill("work-orchestration")))) {
    failures.push("work-orchestration: a bare usage-limit slowdown contradicts never capping pace or parallelism to save money");
  }
  for (const [name, pattern, heading] of rules) {
    let body = text(skill(name));
    if (heading) {
      const start = body.indexOf(`\n## ${heading}\n`);
      if (start === -1) {
        failures.push(`${name}: missing section ${heading}`);
        continue;
      }
      body = body.slice(start + 1).split(/\n## /u, 1)[0];
    }
    if (!pattern.test(body)) failures.push(`${name}${heading ? ` (${heading})` : ""}: ${pattern}`);
  }
  for (const [file, pattern] of [
    ["plugins/plain-language/skills/plain-language/SKILL.md", /Never hard-wrap authored prose/u],
    ["SETUP.md", /say "set this up"/u],
    ["plugins/desk/docs/schedules.md", /## Safety nets, never watchdogs[\s\S]+\| \*\*Watchdog \(forbidden\)\*\* \| 5–15 min polling timer \|[\s\S]+\| \*\*Safety net \(when recovery needs a schedule\)\*\* \| 30–60 min \(default `45` min\) \|/u],
    ["plugins/desk/hooks/lib/safety-net.cjs", /MIN_SAFETY_NET_MINUTES = 30[\s\S]+NOOP_WAKE_THRESHOLD = 2[\s\S]+shortWatchdogMinutes[\s\S]+hasWatchdogPrompt/u],
  ]) {
    if (!pattern.test(text(file))) failures.push(`${file}: ${pattern}`);
  }
  const schedulesDoc = text("plugins/desk/docs/schedules.md");
  for (const stale of [/epoch 3 watchdog/iu, /"Watchdog:/u, /coordinator's watchdog/iu, /stop a watchdog/iu, /silences a watchdog/iu, /not the watchdog/iu, /a watchdog can arrive/iu, /<session name> watchdog/iu]) {
    if (stale.test(schedulesDoc)) failures.push(`plugins/desk/docs/schedules.md: stale watchdog wording matched ${stale}`);
  }
  assert.deepEqual(failures, [], `a general operator rule lost its wording:\n${failures.join("\n")}`);
});

assert.equal(
  contractFailures.length,
  0,
  `Desk content contracts failed:\n${contractFailures.join("\n")}`,
);

console.log("Desk content contracts passed.");
