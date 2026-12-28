---
name: lesson-capture
description: After a task reaches `done` or a non-trivial iteration, mine its records for lessons and record each with `lesson_add` where it takes effect.
---

# lesson-capture

the small reference shelf by the window is where lessons go. when a piece of work wraps up — a task closes, an iteration ships, something clicks into place during retrospect — i sit with my own paperwork from the job, read it back, and decide which bits of it earned a place on the shelf. future-me will pull a volume down and be glad the work didn't get lost in the move.

designed for long-lived autonomous agents (ouroboros, personal agents) where the operator doesn't manually curate every friction. corporate-worker overlays typically use `friction-management` (operator-driven); ouro agents typically use both.

## When to invoke

- task transitions to `done` (lifecycle state change)
- an iteration ships and i have bandwidth before the next one
- i notice a pattern recurring across multiple recent tasks
- an operator explicitly asks ("review your own work and capture lessons")

do NOT mine your paperwork during in-flight work: the shelf is for things that already happened. a lesson you're already writing down is different: follow "Output" for it now.

## What gets read back

for each iteration of the just-completed task, i pull the paperwork:

1. **`planning.md`** — scope decisions, alternatives rejected, assumptions made
2. **`doing.md`** — the executed plan; especially where it diverged from planning
3. **`feedback.md`** — operator's marks, PR review responses; corrections worth encoding
4. **`artifacts/`** — supporting files; sometimes contain debug logs / decision rationale not in the docs
5. **commit messages** — `git log --oneline <iteration-branch>` for the actual change shape

what i'm looking for:

- **mistakes i made** — wrong assumption, missed check, premature optimization, dropped consideration
- **patterns that recurred** — same correction across multiple commits, repeated "i keep hitting this"
- **anti-patterns surfaced** — pre-existing behavior that proved costly during this iteration
- **new conventions discovered** — operator-confirmed shapes that aren't yet in skill bodies
- **cross-skill conflicts** — places where two skills' guidance disagreed and one had to give
- **a rule that keeps being broken** — the surrounding process shape is pushing against it; propose the process change (reorder a step, add a phase), not a louder restatement of the rule

## Waste the evaluator found

when the job reported to a factory store, its job report there carries the evaluator's waste labels and the job's measures (tool failures, retries, defects, flow efficiency). waste whose cause is the shared system (Desk, a skill, a tool, the factory) is not a private note: propose a kaizen card for it by recording a kaizen candidate with `friction_add` and `about: "system"` (no `file_card`), the plugin and friction class, the measure the waste moved as `signal`, and the job ids as `evidence_jobs`, worded generically per `friction-management`. lesson-capture never files a card itself: the candidate opens its own improvement card with no signoff, the loop's mirror step files the store issue, and the store's build then checks the countermeasure against that measure once it ships. waste whose cause is this desk's setup, or the work's own subject matter, follows the rest of this skill.

## Output: lessons that take effect

does this apply to every agent? then open a pull request in desk, ouroboros or the repository that owns the tool, and leave only a pointer in your own notes. any agent can propose one. it merges once one other agent agrees and nobody objects with evidence. the operator, or the maintainer of the repository the pull request is in, can veto anything. a default in code beats a written rule, because nobody has to remember it. the `desk` scope below is for when you can't open that pull request yourself.

not sure yet? try it in your own desk or bundle, with the date you'll decide written beside it. by then, propose it to everyone with what you saw, or drop it.

is the lesson that an agent did, or nearly did, the wrong thing? show agents what they needed to know and let them choose, as `content-routing` "Design what agents use for the agent" describes. a tool that refuses, a cap on turns, messages or sessions, a lock, lease, hold, window or admission gate stops them instead, so don't add one. any other caution, such as a wait or an extra review, states the concrete harm it prevents, with evidence, and another agent reviews it; without both, delete it (Ari, 2026-12-22: "all caution must be heavily justified and peer reviewed"). the human gates `using-desk` lists (a send in their voice, money, irreversible acts, their credentials) are the person's, and they stay. these limits are already gone from the code:

- one machine at a time: a lease would have let only one of an agent's machines run, so a dead holder would leave the others waiting for it to expire. it was reverted before any real agent used it ([ouroboros#2878](https://github.com/ourostack/ouroboros/pull/2878)).
- tool issues: a repeat failure adds its evidence to the open issue, and every distinct failure is filed. this replaced a cap of five filings a day ([desk#1297](https://github.com/ourostack/desk/pull/1297)).
- improvement cards: a machine can claim the next card as soon as its last one is finished. this removed a cap of two claims a day per machine ([desk#1277](https://github.com/ourostack/desk/pull/1277)).
- evolution cases: `coding_spawn` delegates as often as the work needs. this removed the session budget and the authority table ([ouroboros#2806](https://github.com/ourostack/ouroboros/pull/2806)).
- the Copilot app: housesitter opens it whenever it's gone and that Mac keeps it open. this removed the memory pressure check, the 8 GB memory floor, the hold and the limit on opens per hour, because the app's memory problems get fixed in the app ([housesitter#1366](https://github.com/ourostack/housesitter/pull/1366)).

when a lesson's fix can be a check in a repository (code, a type, a lint or CI check whose error names the fix, a test: `curator`'s `encode-as-check`), ship the check there through its pull request and record no prose line (to hold a repository's AGENTS.md to a size that only falls, copy [`agents-md-budget.mjs`](agents-md-budget.mjs) into it and run it in CI). every other lesson worth keeping lands through `lesson_add`, which puts it where something loads it. pick the scope by whose behaviour it changes:

- **personal** — this operator's preference. it goes to the LESSONS.md shelf beside their AGENTS.md, never into AGENTS.md itself, so an always-on file cannot grow from lessons. session start lists the newest topics first and counts the rest. `task_focus` returns the lessons that fit, closest to your task first. a same-topic line left in AGENTS.md by an earlier version is removed when the desk is current with its remote.
- **desk** — how Desk's tools or an installed plugin's skills behave. name the `owner` that carries the behaviour (`skill:<plugin>:<skill>` for any installed plugin, overlays included; `tool:<name>`, `brief` or `foundation`); the tool records system friction against it and opens an improvement card, which the improvement loop turns into a pull request.
- **team** — every teammate's agents in a repository the team shares: a Crew workspace, or a team's code repository that is not a desk. pass `repo` (your local clone; the desk itself is the default in a Crew workspace) and `source`: the `_shared/decisions/` record where the repository keeps them, else who said it, where and when. the tool writes the line into that repository's root AGENTS.md through a pull request and merges it, and says `merged`, `pr_open` (not merged yet, including when a merge queue only queued it), `unchanged` (already on the default branch) or `failed`. Copilot CLI and Codex load a repository's AGENTS.md; Claude Code loads it only through CLAUDE.md, and the reply says which.

the **owner** call is a `content-routing` decision — operator-specific stays in the workspace; a general lesson goes to the plugin layer that owns it; within a plugin, the always-on foundation vs a triggered skill.

each lesson is one rule on one line, with its evidence quoted in the desk note or the improvement card's friction entry. tell the operator what the tool's reply says (`in_effect` and `message`), never "this is now a standing lesson" on your own word: a lesson nothing loads is not kept.

a correction the operator gave is theirs, so record it straight away. a lesson i inferred from my own paperwork is a proposal: personal and team lessons wait for the operator's confirm; a desk lesson goes to its improvement card, whose pull request is the review.

## Relationship to friction-management

| dimension | friction-management | lesson-capture |
|-----------|---------------------|----------------|
| trigger | operator pins a card to the corkboard | agent reads its own paperwork after a task wraps |
| driver | operator | agent |
| encoding decision | operator + agent in same pass | agent proposes; operator (or self-authorized agent) confirms |
| cadence | reactive (when friction happens) | periodic (post-task) |

both end in the same place: a change where it is loaded — a check, a line in an AGENTS.md, or an improvement card that ships a change to a skill or tool (or a no-op-with-reason if the lesson doesn't warrant encoding). they're complementary, not competing. the corkboard catches the live snags; the shelf catches the slow-cooked lessons.

## Hard rules

1. **don't fabricate lessons.** if i read three iterations and find no real lesson, i say so. quiet completion is better than forced output. the shelf isn't a quota.
2. **quote evidence.** each proposed lesson cites the artifact(s) that surfaced it. no inference without source.
3. **concrete landing place.** "should probably go somewhere" is not actionable. name the scope (for a check, the repository), and for a desk lesson the owner `lesson_add` takes.
4. **don't over-encode.** a single mistake during one iteration usually isn't a rule worth shelving. wait for the second occurrence — OR explicitly note "first occurrence; flagging in case of recurrence" without yet proposing encoding.
5. **respect existing rules.** before proposing a new rule, check if an existing skill already covers it. if yes, the proposal is "make the existing rule stickier" (e.g., turn it into a check, or promote it from a triggered skill into the always-on `using-desk` foundation) rather than "add new rule."

## What this skill does NOT do

- it does not modify skill bodies in place. a lesson reaches a skill through a pull request, yours or the one its improvement card asks for.
- it does not log itself as friction. the lesson IS the output; friction-management handles operator-surfaced pain points separately.
- it does not run on every task. lightweight tasks (one-commit fixes, mechanical rebases) typically have no lessons worth shelving. pick its moments.

## Inspired by

AIDLC's `continuous-improvement` skill (auto-update target instruction files post-session). adapted for desk's agent-vs-operator-driven distinction. check-first encoding borrows pstack's `/correct` and `principle-encode-lessons-in-structure`.
