---
name: desk-problem
description: Use when a Desk mechanism itself (a hook, boot check, migration, MCP tool or sync) fails at its own job, when you notice a gap or workaround in any of your own tools, or before any tool's message (access denied, a 403, a limit, output not shown) makes you stop, report a block or tell another agent to stop. Not for a failing test.
---

# Desk problem

If a tool's message is what stopped you, go to [Read what a message refuses](#read-what-a-message-refuses). The rest is for a fault in Desk itself.

A Desk mechanism just failed at its own job. A Desk tool missing from your tool list is not a failure until you have loaded it by name, as session-start's details say for hosts that defer tools: file it only if it is still absent after that. This skill turns that into the standard block below, and — once fixed or not — a filed report, so the same failure never has to be silently rediscovered by another agent on another machine.

## The block format

Every migrated mechanism emits the same five-field block, in this order, whenever it cannot complete its job the normal way — after it has already tried the deterministic fix:

```
Desk problem: <mechanism> — <short symptom>
  broke: <raw signal — the exact command/exit status/error text, one line>
  means: <plain-language consequence, addressed to the operator>
  fix: <what Desk did automatically, or attempted and its result>
  file: <https://github.com/ourostack/desk/issues/NNN (filed) | known: <url> | not filed: <reason>>
  tell: <one line, ready to relay to the operator verbatim>
```

Worked example, from a real incident:

```
Desk problem: session-sync — git pull --rebase failed
  broke: `git pull --rebase --quiet origin main` exited 1: "cannot pull with rebase: Your index contains uncommitted changes."
  means: two staged files from another session are blocking this desk's sync; it hasn't pulled in this session.
  fix: left the other session's staged paths untouched; read the local task and continued independent work without retrying a conflicting write.
  file: https://github.com/ourostack/desk/issues/123 — filed (no existing fingerprint match)
  tell: Sync is blocked by another session's staged files. I preserved them and continued the task using local state; sync remains unhealthy. Filed ourostack/desk#123.
```

## The procedure

1. **Recognize.** A Desk mechanism failed to do its designed job — not the operator's task. If this is a bug in the code the operator asked for help with, or a failing test in their project, this skill does not apply. It does not apply either when Desk reports a state it did not cause and repairs it as designed, such as a checkout someone moved off its branch that `desk_doctor` switched back: that is the mechanism working (`friction-management` says how to tell whose state it is).
2. **Bounded operational recovery.** For a mutation with partial or unknown effects, read back its actual files, commit and push state before considering a retry; an error or timeout does not establish no effect. Classify confirmed applied, confirmed absent or unknown; preserve pending pushes and uncertainty. Retry only when safe under the destination's duplicate-suppression or confirmed-absence semantics. Use an already-known repair within this task's authority, never move or unstage another writer's files, and never bypass an actually refused protected mutation. If it resolves the fault, report exactly what readback established.
3. **Continue the task, not a maintenance project.** When safe operational recovery is unavailable, use available authorized tools or transports for the supplied task. A checker, missing MCP, save failure or stale index does not revoke task authority. A fallback does not qualify or fix the failed helper. Record what could not be saved and where recoverable work remains; never invent a successful save or discard applied effects. Respect real authentication, source trust, protected writes, permission denials ([which messages are refusals](#read-what-a-message-refuses)) and conflicting writers; stop only the dependent operation and continue independent safe work. Keep the repair out of this task's own changes, and in the same turn start a separate lane that fixes the tool, in code if possible, in the repository that owns it, without being asked: the same goes for any gap or workaround you notice in your own tools. Once anything half-done is safe (step 2), keep the input and state that failed, or a copy, for the lane: it's done when the changed tool turns that same case green. Find or file its issue first (steps 5 and 6; `friction_add` for a tool that isn't Desk's) and link the lane there, and look at what is running now: `orca worktree ps`, Shepherd's sessions, the now board or your host's session list. If someone has it, give them your evidence instead of starting a second one. An agent that doesn't work for Ari starts no lane: it files the problem and pings Ari, whose agents own the fix. In a repository Ari's agents don't own, file it. A child with a bounded brief reports the gap to its parent, which starts the lane.
4. **Emit the block locally**, always, regardless of whether step 2 fully worked. This is what the operator sees and what the session transcript carries, independent of whether an issue gets filed.
5. **Check for a known issue before filing.** This step and the next are what `fileDeskProblem` (`plugins/desk/mcp/src/factory/desk-problem-file.js`) does: it computes the failure fingerprint and searches `ourostack/desk` issues labeled `desk-problem` with `state: "all"` (not just open — a closed-as-shipped or closed-as-wontfix issue is still known, and refiling it is pure noise) for a body containing the matching fingerprint marker.
6. **File, or mark known.** A match: `file:` says `known: <url>`, nothing new is filed. No match: `fileDeskProblem` opens a new issue via the public-safe template below, embedding the fingerprint marker; `file:` carries the new URL. A match also updates this account's one recurrence comment on that issue (at most once a day, unless the Desk version rises or the issue has closed since), which a drain reads as the public signal of whether an old report still happens. A held cap, no suitable account, or `gh` unavailable are all `not filed: <reason>` — never a thrown error, and never a reason to hold up step 4's block.
7. **Leave repair ownership distinct.** The loop can route a filed or known problem to an improvement card (`desk_problem:ourostack/desk#<n>`). An existing card isn't yours to take mid-task: `desk:curator` does that. The lane from step 3 fixes this fault. Card closure and release remain separate from this task's completion. The card closes after 7 days quiet once released and the issue is closed: `closed_confirmed` when the known-hit reading is measured and shows no hit, `closed_unverified` otherwise.
8. **Tell the operator**, once, in plain words — the `tell:` line, said in normal conversation, never a form-style prompt.

## Read what a message refuses

Before a tool's message makes you stop, report a block or tell another agent to stop, read its words and find which kind it is. A status code alone doesn't say: an HTTP 403 can be a refusal, a rate limit or the wrong sign-in.

An account or agent is authorized when the person, the task or a standing rule lets it be used for the same task, repository and data. If the task names the accounts, only those are. One that is merely signed in here isn't.

- **You may not have this.** A policy or tool block, a person's no, or a missing permission, 401 or 403 when no other authorized account or agent is left to ask with. Stop that operation. If you're the one who was refused, don't ask again. Don't get the same thing by another route, copy, account or agent until whoever controls the access allows it, and report the refusal whole. To confirm a refusal somebody else reported, read their own record or the rule. You may also repeat the request once, with the same authorized account, if it's a read that changes nothing and was refused because of what that account may do. Nobody tries again what a policy, a host rule, a tool or a person blocked, whether it's a read or a write.
- **It's held back to protect someone.** Secrets, private data or excluded content, even inside something you may read. Don't get it by any route: no flag that reveals it, no opening the file, no other command. Carry on without it and say what was left out.
- **Not yet, or not with this sign-in.** At a rate limit, wait for the reset (`gh api rate_limit` gives GitHub's) and ask again, or use another authorized account. If nobody is signed in or the sign-in expired, sign in again (`interaction-style`, "Fix the tooling"). If the wrong account asked (`gh auth status`) or this one lacks the permission, carry on with another authorized account or agent, without asking the person. Once every authorized one is refused, it's a refusal.
- **It's only about how the output is shown.** Terminal escape codes, too much text, binary data or a missing pager. If you were already allowed to read it, get the same content another ordinary way and carry on. Leave alone any flag that turns a protection off.
- **You can't tell.** Read the tool's help and what you were allowed to do. If it's still unclear, treat it as a refusal.

For example, `gh api` answers a request for a coloured job log with "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway". That is only about how it's shown. `gh run view --repo <owner>/<repo> --job <job id> --log` prints the same log without the codes.

Your reply to the person carries the result, even when a file has it too:

- **Refused:** which account was refused what, what is still unknown because of it, and who has to allow it. If you don't know the person, name the role, such as the repository's administrator.
- **Held back:** what the tool withheld and why, and what is still unknown.

When you hand work on, quote the message exactly and say which kind it is, so a message about display never becomes a ban and a real refusal arrives whole. To end a turn blocked on a refusal, start `resume` with `Refused: "<exact message>" for <accounts that asked>.`, then the step the person takes. When you inherit a stop, check it against the message it came from. If no message or person is behind it, find out before you obey it or drop it.

## Direct Git sync recovery

A helper deadline is a wait limit, not a Git failure or proof of absent effects. Do this before reporting stale/local-only state after boot sync is pending, failed or unavailable. Use the existing desk, not a substitute clone, and the established account-scoped Git transport for its actual origin. Never switch accounts or relink to evade a refusal; do not put credentials in output. The generic commands below must run through that transport (an overlay may supply a wrapper).

1. Establish the exact root, intended state branch and origin upstream from the desk's binding and Git configuration. Read back HEAD, index, working files, pending delivery state and observed Git-operation/conflict markers (rebase/merge or lock). A timeout may leave the helper running or its effects unknown: never race it with another checkout mutation, remove a lock, abort another operation or launch another pull against it. Preserve staged, dirty and untracked paths belonging to other writers. Unknown helper outcome alone is not an observed Git barrier and does not prevent the read-only currentness check below.
2. Fetch with direct Git through the established account route: `git -C "<desk>" fetch --no-tags origin`. Require successful completion; a cached `origin/main`, `FETCH_HEAD` timestamp or clean `git status` is not proof of currentness. A network/authentication refusal is a genuine barrier, not permission to change identity or weaken trust. A timed-out fetch can have effects too: read them back, but do not call cached counts fresh.
3. On the confirmed state branch whose upstream belongs to origin, run `git -C "<desk>" rev-list --left-right --count 'HEAD...@{upstream}'`. The first number is ahead, the second behind. A successful fresh fetch plus **0 ahead, 0 behind**, with no observed Git-operation/conflict barrier, establishes current commits even if unrelated writer files are dirty and the helper outcome is still unknown. No merge, stash, commit, push or edit is needed in that case; do not require proof of worker termination or actor absence. Do not emit the helper-timeout/local-state banner after this verified recovery. Do not claim the helper settled or is fixed, that dirty files were published, that previously read task data is refreshed, or that binaries/LFS are ready; reread any task data affected by a recovered pull.
4. Nonzero counts are not current. Apply incoming changes only with established writer ownership, no active operation and a safe fast-forward (`git -c merge.autoStash=false -C "<desk>" merge --ff-only '@{upstream}'`); if that is unavailable, preserve the checkout and report the concrete barrier. Never stash, rebase, reset, move, overwrite, unstage or commit another writer's work to make sync pass. Ahead/diverged history needs the existing safe delivery path, not a blind pull or retry of an uncertain push. After recovery fetch and compare again; report only established effects.

The helper diagnostic remains evidence; the user-facing report uses the **latest verified state**, not a mandated opener from the old helper result. Raise only a remaining limitation that matters to the task. This procedure recovers the supplied task; the tool's own fix goes to a separate lane (step 3).

## Confirmed desk mismatch: validated local recovery

A confirmed requested/actual desk mismatch is a transport failure. A card-not-found result alone is not proof. Refuse the misrouted mutation first and establish the intended existing desk. Permission, validation, containment and genuinely missing-card errors stay refusals; never recommend an override.

Use the maintained local transport from the installed plugin's `mcp` directory:

```sh
node scripts/local-recovery.js --root "/confirmed/existing/desk" --operation task_update --input-file "/private/recovery-input.json"
```

The file, or stdin when `--input-file` is omitted, contains the ordinary tool JSON. Never put payloads or secrets in argv. The client starts the ordinary bootstrap and uses MCP, including shared admission, authority, card validation and exact-path commits. It checks its newly owned server's `desk_status` root and scope before dispatch and reports whether detail is current or cached within that owned session; old or undated cached detail refuses. Retryable status errors are read again within the preflight limit; the report's `status_error` retains the last redacted error. By default the budget is 100 seconds: up to 60 before dispatch, and the mutation gets the rest (at least 40). For a busy machine, `--timeout-ms 900000` gives preflight and the write 15 minutes each, with a 30-minute total budget; run in the background if the host's command limit is shorter, and allow time for child shutdown. Only `task_update`, `task_create`, `task_archive` and `desk_save` are supported. Carry only the existing authorized `--person`/`--activation-config`; `--state-branch` cannot override its declaration. Do not edit config, restart the host or import raw handlers to recover.

Read the local JSON report, not just its exit code: `1` means not dispatched, `2` means partial or unknown effects, and `0` does not claim a push to a configured remote or project-code delivery. Commit failures may leave writes applied. Pending push is explicit. Never infer unchanged files from `isError` or automatically resend after timeout. Run the report's readback in the confirmed root and inspect the exact card/files from the original JSON before another mutation. See [the MCP recovery reference](../../mcp/README.md#validated-local-recovery-after-a-confirmed-transport-mismatch) for flags, effect classifications and resource lifetime.

Use the same `broke / means / fix / file / tell` block above: `broke` names the operation and signal; `means` identifies requested and actual roots locally, plus verified unchanged, applied or unknown effects; `fix` records refusal, validated recovery and readback outcomes; `file` uses the existing public-safe dedup/cap helper; `tell` relays only what the evidence establishes. No blanket success claim. If this validated path is unavailable, state the bounded manual exception and exactly which validation is absent; do not present manual card edits as equally validated. This transport does not fix underlying workspace selection or late context.

## The public-safe issue template

Structured fields only, mirroring `kaizen-file.js`'s `publicCard` shape:

- **Title:** `<mechanism id>: <short, generic symptom>`, normalized the same way `normalizeTitle` does.
- **Body fields:** mechanism id; Desk version; host (`claude`/`copilot`, never an account or org name); the raw error text, only if it passes the same credential/path/email scrub `kaizen-file.js`'s `isGeneric`/`PRIVATE_TEXT` already run — otherwise a generic placeholder; what the deterministic fix attempted and its result; the fingerprint marker (`<!-- desk-problem-fingerprint: <hex> -->`).
- **Forbidden, always:** operator name or email, any machine path, any task or track name, session transcripts, anything credential-shaped. A desk-relative path (`<track>/<task>/planning.md`) is reduced to a count and category before it ever reaches a rendered issue body — only Desk's own reserved names (`_meta`, `_friction`, `_planning`, `.gitignore`) survive verbatim, and only as a bare two-segment path.
- **Label:** `desk-problem`, plus `bug`.

## The fingerprint

Plain `SHA-256` of `<mechanism id>\n<normalized error signature>` — deliberately no secret, unlike `kaizen-file.js`'s machine-local `HMAC`. A Desk problem's whole point is catching that a *different* agent on a *different* machine already hit and reported the exact same failure, so every agent on every machine must compute the same hash for the same failure. The normalized signature strips run-specific detail (file paths, commit hashes, timestamps, counts): two pulls blocked by two different stray filenames are the same signature; two pulls blocked by an actual merge conflict on different files are also the same signature, distinct from the stray-file one. There is no separate database mapping signatures to issues — the fingerprint marker in the issue body is the mapping, looked up live via `listIssues` every time, so it can never drift from what is actually still open or closed on GitHub.

## Rate limit and account

At most 5 filings to `ourostack/desk` in a 24-hour window (`desk_problem_filed` in the factory's `status.json`, alongside `kaizen_filed`); past the cap, filing is held, never an error. The account that files is never a managed or Enterprise Managed User account, and never one that cannot see `ourostack/desk` (the desk's own recorded consent account is preferred when it can also deliver, otherwise the account `chooseAccount` itself picks). No suitable account is `not filed: no_suitable_account`, and the block still carries a paste-ready issue title and body so the operator's agent can file it by hand later. No consent prompt is needed for this: reporting that Desk's own shared tool broke is not the operator's private data, and the target is always this one fixed public infrastructure repo, never a routed private store.
