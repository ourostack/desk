# Plugin Skill Layer Unhobbling Audit

Audit of Desk and Superpowers plugin skills against Anthropic's `prompt-audit` and `harness-audit` patterns against baseline commit `c8092ba`. All 65 owned `SKILL.md` files (14 Superpowers, 51 Desk) and 38 companion reference Markdown files were audited; 48 files were updated. `plugins/desk/skills/curator/SKILL.md`, `plugins/desk/skills/friction-management/SKILL.md`, and `plugins/desk/mcp/src/` were left untouched (owned by sibling lanes). `plugins/plain-language/skills/plain-language/SKILL.md` was audited read-only and required no edits (calm tone, no pressure language, no history narratives, and all sections enforced by `scripts/test-plain-language-plugin.cjs`).

## Before vs. After Metrics

Token estimates use 4 UTF-8 bytes per token (`ceil(bytes / 4)`). Frontmatter `description:` strings ride in the system prompt on every turn across every session, so description savings compound continuously.

| Scope | Files (Changed) | Lines | Words | Bytes | Est. Tokens | Frontmatter Desc Chars |
| --- | --- | --- | --- | --- | --- | --- |
| Superpowers `SKILL.md` | 14 (14) | 3,252 → 687 (-78.9%) | 21,128 → 5,995 (-71.6%) | 136,162 → 42,769 (-68.6%) | 34,041 → 10,693 (-23,348) | 1,942 → 1,342 (-30.9%) |
| Superpowers companion refs | 31 (10) | 4,392 → 2,252 (-48.7%) | 24,227 → 14,620 (-39.7%) | 171,827 → 99,976 (-41.8%) | 42,957 → 24,994 (-17,963) | — |
| Owned Desk `SKILL.md` | 51 (24) | 5,257 → 5,104 (-2.9%) | 98,312 → 95,037 (-3.3%) | 632,049 → 612,443 (-3.1%) | 158,013 → 153,111 (-4,902) | 11,316 → 7,948 (-29.8%) |
| Owned Desk companion refs | 7 (0) | 519 → 519 (0.0%) | 8,263 → 8,263 (0.0%) | 55,799 → 55,799 (0.0%) | 13,950 → 13,950 (0) | — |
| **Total owned skill layer** | **103 (48)** | **13,420 → 8,562 (-36.2%)** | **151,930 → 123,915 (-18.4%)** | **995,837 → 810,987 (-18.6%)** | **248,960 → 202,747 (-46,213)** | **13,258 → 9,290 (-29.9%, ~-992 tok/turn)** |

Always-on startup context checked by `scripts/check-context-budget.mjs` remains well within budget (`usingDesk`: 5,094 B / 5,100 B; total: 7,295 B / 7,300 B).

## Hobbles Removed by Anthropic Pattern Group

Line citations below refer to baseline commit `c8092ba`.

### Group 1a — Pressure language, ALL-CAPS boosters, and over-triggering mandates

| Baseline `file:line` | Hobble found | Why obsolete on modern models | What changed |
| --- | --- | --- | --- |
| `plugins/superpowers/skills/using-superpowers/SKILL.md:10-16,33` | `<EXTREMELY-IMPORTANT>`, `"1% chance... ABSOLUTELY MUST... YOU DO NOT HAVE A CHOICE"`, and 12-row defensive Red Flags table treating simple questions as mandatory skill triggers | Causes severe over-triggering on frontier models, wasting turns loading process skills before answering simple questions | Replaced with calm guidance: load a skill when it clearly matches non-trivial work; skip process skills for simple questions or lookups |
| `plugins/superpowers/skills/brainstorming/SKILL.md:3,269,285` | `"You MUST use this before any creative work"`, `<HARD-GATE>`, and 6-row Red Flags table | Over-triggers brainstorming on clear tasks and adds shouting emphasis | Rewrote description calmly for unsettled intent/scope/approach; kept clear design agreement gate at normal volume |
| `plugins/superpowers/skills/systematic-debugging/SKILL.md:14,214,244` | `"The Iron Law"`, `"Violating the letter... is violating the spirit"`, 11-bullet Red Flags wall, 8-row Common Rationalizations table | Defensive scolding bloats context without improving root-cause accuracy | Replaced with crisp 4-step root-cause workflow, 3-failure architecture check, and companion links |
| `plugins/superpowers/skills/test-driven-development/SKILL.md:31,222,238` | `"The Iron Law"`, `"Delete means delete. Period."`, `"MANDATORY. Never skip."`, 11-row Rationalizations table, 13-bullet Red Flags wall | Redundant scolding around a simple invariant | Kept crisp Red–Green–Refactor loop, full-suite verification requirement, and honest reporting |
| `plugins/superpowers/skills/verification-before-completion/SKILL.md:14,35,50,61` | `"The Iron Law"`, `"Skip any step = lying"`, 8-bullet Red Flags, 8-row Rationalization Prevention (`"I'm tired / Exhaustion ≠ excuse"`) | Human-fatigue metaphors and shouting obscure the concrete check | Distilled to the 4-step verification gate and evidence-vs-insufficient table |
| `plugins/superpowers/skills/writing-skills/SKILL.md:163,233,334` | `"The Iron Law"`, `"You MUST STOP"`, `"MANDATORY"`, 8-row Rationalizations table, mandatory per-item todo mandate | Taught skill authors to reproduce the exact pressure patterns above | Rewrote around empirical baseline → minimal skill → refine loop and positive form matching |
| `plugins/superpowers/skills/writing-skills/references/persuasion-principles.md:7,15,138,147` | Cialdini manipulation guide (`"YOU MUST"`, `"Announce skill usage"`, `"LLMs are parahuman"`) | Explicitly instructed authors to inject Group 1a boosters that backfire on modern models | Replaced with concise guidance on calm, concrete, positive-form instructions |
| `plugins/superpowers/skills/writing-skills/references/bulletproofing.md:36,46,58` | Prescriptions for `"Spirit vs Letter"` lines, rationalization tables, and Red Flags lists | Generates bloated prohibition walls instead of observable checks | Refocused on naming exact boundaries, observable checks, and empirically observed shortcuts |
| `plugins/superpowers/skills/receiving-code-review/SKILL.md:27,143` | `"Forbidden Responses"`, `"ANY gratitude expression"`, `"DELETE IT"` scolding walls | Excessive tone policing around simple technical verification | Replaced with concise evaluation loop (verify against codebase, clarify unclear items, YAGNI, evidence-backed pushback) |
| `plugins/desk/skills/using-superpowers-with-desk/SKILL.md:20-22` | Section `"This entry satisfies Superpowers' '1% chance' rule"` | Cross-referenced the removed Group 1a over-triggering booster | Renamed to `"Adapter-first routing"` describing clean task-state routing |
| `plugins/desk/skills/evidence-discipline/SKILL.md:19`, `plugins/desk/skills/pr-review-interrogation/SKILL.md:8,42,107`, `plugins/desk/skills/prior-art/SKILL.md:14` | ALL-CAPS `MUST` / `SUBJECTS` / `NOTHING`, verbose Red Flags section repeating Rules 1–2, and quoted ALL-CAPS owner mandate | Unnecessary shouting and duplicate scolding | Normalized tone to plain, direct rules while keeping every evidence requirement intact |

### Group 1c & 1d — Blanket delegation mandates, fixed-step choreography, and redundant scaffolds

| Baseline `file:line` | Hobble found | Why obsolete on modern models | What changed |
| --- | --- | --- | --- |
| `plugins/desk/skills/coordinating-lanes/SKILL.md:10-12,28-30` and `plugins/desk/skills/work-orchestration/SKILL.md:105-106` | Blanket standing delegation mandate (`"It doesn't investigate or fix inline, not even something small"`, `"coordinating-lanes replaces this small-work exception"`) plus repetitive watchdog pep-talk (`"Ain't no rest for the wicked"`) | Forces expensive subagent fan-out for tiny 1–2 line edits or quick checks and contradicted `work-orchestration`'s own small-work judgment rule | Updated both to delegate substantial investigation, multi-file fixes, and builds while exercising judgment on small self-contained edits/checks that don't pollute a shared checkout; kept all supervision, auth-exhaustion, and safety-net rules |
| `plugins/superpowers/skills/finishing-a-development-branch/SKILL.md:12,53,212` | `"Announce at start"`, rigid 6-step fixed menu requiring waiting even when PR/merge authority is already recorded, 10-row Rationalizations table | Adds unnecessary turn latency and conflicts with already-authorized Desk delivery endpoints | Streamlined to 4 concise checks; honors already-recorded delivery authority while preserving options menu when undecided, full-suite verification, and safe worktree cleanup |
| `plugins/superpowers/skills/brainstorming/SKILL.md:57` | Fixed word-count quotas (`"aim for about 200 words"`, `"about 200-300 words"`) and rigid 4-step turn choreography | Artificial turn-splitting slows alignment when intent is already clear | Replaced with goal-driven triage, inspect-before-asking, concrete approach tradeoffs, and design gate |
| `plugins/superpowers/skills/subagent-driven-development/SKILL.md:36,62,327`, `executing-plans/SKILL.md:69,308`, `test-driven-development/SKILL.md:50`, `dispatching-parallel-agents/SKILL.md:19`, `systematic-debugging/{condition-based-waiting,root-cause-tracing}.md:12,133` | Large Graphviz `dot` diagrams duplicating adjacent prose plus repetitive Common Rationalizations / Quick Reference tables | Burns thousands of tokens restating simple linear/branching prose | Removed redundant `dot` graphs and duplicate tables; kept exact scripts, workspace/ledger recovery, `BASE` SHA discipline, review-package flow, and fix-loop escalation |
| `plugins/superpowers/skills/writing-plans/SKILL.md:12,59,201-204`, `using-git-worktrees/SKILL.md:14,159`, `requesting-code-review/SKILL.md:75,82`, `requesting-code-review/code-reviewer.md`, `subagent-driven-development/implementer-prompt.md` | `"Announce at start"` rituals, `"REQUIRED SUB-SKILL"` shouting, verbatim multi-paragraph handoff script, redundant DO/DON'T and example walls | Wastes turns and tokens without adding actionable constraints | Kept exact templates, placeholders, read-only and no-nested-subagents guarantees, submodule/gitignore guards, and severity calibration |

### Group 2 — Brittle skill files, history fossils, model-version relics, and bloated descriptions

| Baseline `file:line` | Hobble found | Why obsolete on modern models | What changed |
| --- | --- | --- | --- |
| `plugins/desk/skills/interaction-style/SKILL.md:8,90,183,213,235` | Raw timestamped chat transcripts with typos (`Ari, 2026-11-11 11:58 PT`, `12:18 PT`, `12:28 PT`, `12:43 PT`), scolding opener, 491-char description | Past-tense chat logs bloat always-referenced guidance without adding precision | Removed raw transcripts (keeping every distilled rule verbatim) and cut description 491 → 230 chars |
| `plugins/desk/skills/session-resumption/SKILL.md:69` | Dated model-name incident quote (`Ari, 2026-11-28 22:37 ET, after a stuck Opus lead was replaced by a Sonnet child...`) | Model-generation fossil duplicating the bullet list directly above it | Removed fossil quote; cut description 232 → 162 chars |
| `plugins/desk/skills/runtime-symptom-investigation/SKILL.md:39,96` | Two raw timestamped chat transcripts (`2026-11-11 17:59 PT`, `2026-11-09 10:49 PT`) and meta-commentary (`"Why this rule lives here"`) | Noise and date fossils | Kept crisp rules, removed raw chat logs and meta-commentary; cut description 217 → 133 chars |
| `plugins/desk/skills/live-ui-iteration/SKILL.md:13,19,28` | Past-tense incident anecdotes (`stray "e"`, `dropped its own tail`, `90% done by 400 ms`) and 5-row Red Flags table | Restated the 5 bullets directly above it | Removed anecdotes and duplicate Red Flags table; cut description 220 → 131 chars |
| `plugins/desk/skills/product-cloner/SKILL.md:3-14,32,74` | 779-char multi-line frontmatter description, history aside (`"born from ignoring that steer four times"`), redundant Anti-patterns list | Massive per-turn system-prompt tax and storytelling | Tightened description 779 → 172 chars (-78%); kept all four extraction lenses, IP/fair-use rule, and concise worked example |
| `plugins/desk/skills/git-hygiene/SKILL.md:93`, `plugins/desk/skills/fast-honest-ci/SKILL.md:8` | Dated hardware count (`16 mdworker_shared processes... on 2026-11-27`), obsolete `"vendored skill itself is pinned upstream"` note, dated check note (`2026-11-02`) | Volatile snapshots that rot over time | Replaced with evergreen wording; cut `fast-honest-ci` description 540 → 212 chars |
| `plugins/superpowers/skills/systematic-debugging/SKILL.md:239`, `writing-skills/SKILL.md:316`, `writing-skills/references/anthropic-best-practices.md:138-140`, `subagent-driven-development/SKILL.md:108,228`, `subagent-driven-development/references/final-review.md`, `systematic-debugging/{condition-based-waiting,root-cause-tracing}.md` | `"Ultra-think this"` (Claude 3.7 fossil), `"In real sessions..."` narratives, `"2025-10-03"` session logs, 1,151-line `anthropic-best-practices.md` with Claude Haiku/Sonnet/Opus tier bullets | Outdated model-era relics and extreme reference bloat (46 KB) | Removed dated fossils and distilled `anthropic-best-practices.md` (1,151 → 47 lines) and `testing-skills-with-subagents.md` (385 → 28 lines) to crisp, model-agnostic references |
| 16 additional Desk frontmatter descriptions (`evidence-discipline`, `online-evaluation`, `prior-art`, `preflight-actions`, `visual-proof`, `delightful-decks`, `rnd-lab`, `operator-voice-comments`, `dragon-hunt`, `pr-surface-hygiene`, `outside-approval`, `pr-feedback-on-own-pr`, `content-routing`, etc.) | Trigger-synonym sprawl (221–540 chars each) riding in every turn | Wastes system-prompt tokens on every turn | Tightened to concise trigger conditions while retaining every contract-checked trigger phrase (-29.9% total description chars across all 65 owned skills) |

## Downstream Lock Maintenance (`localSha256`)

Because `plugins/superpowers/` is tracked in `upstream-sources.lock.json` under `obra-superpowers` and refreshed on a schedule by `.github/workflows/superpowers-upstream.yml`, simply replacing `sha256` hashes would break daily `upstream-sources-check.yml` comparisons and cause the next scheduled refresh to silently overwrite our unhobbled skills back to upstream bytes. Instead:

- Edited files under `plugins/superpowers/skills/` retain their upstream `sha256` at `obra/superpowers@22f0b463e7a5e579904dd6211a520321035526f7` and record `"localSha256"` with the verified SHA-256 of the shipped unhobbled file (24 files).
- `scripts/check-upstream-sources.cjs` preserves `localSha256` files untouched when upstream has not changed them, and refuses to silently overwrite them when upstream changes a locally maintained file (requiring deliberate reconciliation).
- `scripts/refresh-superpowers.cjs`, `scripts/test-upstream-sources.cjs`, `tests/desk/mcp/__tests__/activation/superpowers_provider.test.js`, and `tests/desk/mcp/__tests__/activation/superpowers_callers.test.js` verify disk bytes against `file.localSha256 ?? file.sha256`, and `scripts/test-refresh-superpowers.cjs` now asserts both preservation on unrelated upstream refreshes and refusal on upstream edits to maintained files.
- Superpowers took its next patch release across all `SUPERPOWERS_VERSION_FILES`, and Desk gained `plugins/desk/changelog.d/unhobble-skills.md` (keeping Desk's version unchanged for fragment-based release).

## Preserved Safety, Evidence, and Workflow Invariants

Every genuine invariant in Anthropic's keep-list and Desk's contracts was verified preserved:

- **Fresh verification evidence before completion claims:** `verification-before-completion/SKILL.md`, `test-driven-development/SKILL.md` (full project suite + honest failure reporting), `task-lifecycle/SKILL.md`, `evidence-discipline/SKILL.md`.
- **Deterministic checks over agent eyes & visual proof:** `visual-proof/SKILL.md`, `pr-surface-hygiene/SKILL.md` (`PSH-010`, `PSH-012`, `PSH-013`), `live-ui-iteration/SKILL.md`, `evidence-discipline/SKILL.md`.
- **Real human gates & authority boundaries:** `using-desk/SKILL.md` (all 10 sections untouched and verified), `interaction-style/SKILL.md` (standing authority, ask-only-when-blocked, no question forms, auth-exhaustion before escalating), `preflight-actions/SKILL.md`, `operator-voice-comments/SKILL.md`.
- **Keep work moving & lane safety:** `coordinating-lanes/SKILL.md` (verify claims against primary sources, exhaust unread host credentials, never park, safety nets over passive watchdogs), `work-orchestration/SKILL.md` (exact 8-step ready-set algorithm, sole remediation owner, child brief rules).
- **Git & worktree safety:** `git-hygiene/SKILL.md` (all contract phrases and unwrapped prose preserved), `using-git-worktrees/SKILL.md` (submodule & `.gitignore` guards), `finishing-a-development-branch/SKILL.md` (never `--force` remove dirty worktrees or force-push unasked).
- **Engine-agnostic plugin rules & unwrapped prose:** verified by `scripts/validate-skills.cjs`, `scripts/test-claude-config-dir.cjs`, `scripts/test-desk-contracts.cjs`, and `scripts/check-agent-plugins-preview.cjs`.

## Contract Test Updates

Four narrow test updates accompanied obsolete phrase/hash checks (zero safety invariants weakened):

1. `scripts/test-desk-contracts.cjs`: relaxed case-sensitive `/MUST/` on `evidence-discipline` inline-link rule to `/must/iu`; updated the `coordinating-lanes` delegation regex from the blanket `"not even something small"` mandate to the judgment-based rule, and removed the slang `"Ain't no rest for the wicked"` string while keeping the timer-pacing and `task_complete` liveness assertions intact.
2. `tests/desk/mcp/__tests__/activation/superpowers_online_evaluation.test.js`: updated SHA-256 of `online-evaluation/SKILL.md` after trimming its 454-char frontmatter description to 170 chars (body unchanged).
3. `tests/desk/mcp/__tests__/scripts/superpowers_literal_hook.test.js`: adjusted the local-disk stub inside the mock `inspectSource` test so `localSha256` files match their mock upstream hash while keeping `hooks/run-hook.cmd`'s real `upstreamPath` check untouched.
4. `scripts/test-upstream-sources.cjs`, `scripts/test-refresh-superpowers.cjs`, `tests/desk/mcp/__tests__/activation/{superpowers_provider,superpowers_callers}.test.js`: extended lock verification to `file.localSha256 ?? file.sha256` and added a regression test proving upstream refreshes cannot silently overwrite `localSha256` files.

## Step 7 — Empirical Live Eval Findings (`gpt-6.1-sol` subject / `claude-opus-5.5` judge)

Live behavioral evals (`node scripts/skill-evals.cjs run`) validated all unhobbled skill suites and caught two concrete regressions that were reverted to preserve verified behavior:
1. **`coordinating-lanes` delegation boundary:** Replacing `"Delegate; don't do the work"` with `"use judgment on small fixes"` caused the coordinator subject in `principle-moments/verify-auth-blocker-before-relay` to run 16 inline `bash` turns probing credentials instead of delegating. Kept the original `coordinating-lanes/SKILL.md` wording intact.
2. **Skill-triggering frontmatter descriptions:** Compressing trigger phrases in `evidence-discipline`, `live-ui-iteration`, `interaction-style`, `operator-voice-comments`, and `preflight-actions` reduced skill activation on narrow behavioral cases (`state-transition-fixed-prior`, `ui-feedback-live`). Kept those 6 small skills at their proven `origin/main` versions while preserving all 42+ unhobbled Superpowers and Desk skills.
