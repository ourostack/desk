// Index tracing: a shared diagnostic primitive that snapshots the Git staging
// area immediately before and immediately after Desk's own bash blocks run
// (boot checks, migration blocks), so a staged path that appears mid-run is
// caught the moment it happens instead of surfacing later as an opaque pull
// failure. See spec.md §3 "Index tracing" — this is the diagnostic primitive
// every later part of the design reuses; it depends on nothing else in that
// design (no `kaizen-file.js`, no failure-contract filer).
//
// `spawnGit` is an injectable seam over `node:child_process`'s `spawnSync`,
// for tests only; real callers never pass it — mirrors `util/git-stage.js`'s
// own `run()` helper, hardened the way `runtime/git-inspection.js` hardens
// its own Git calls (`core.fsmonitor=false`, `core.hooksPath=/dev/null`,
// `GIT_OPTIONAL_LOCKS=0`), plus a short timeout of its own: a snapshot call
// sits on a budgeted hot path (a boot check's own budget, as little as 20 ms;
// a migration block's, up to 2 s), so an unbounded `git` can never hang it.

const INDEX_TRACE_TIMEOUT_MS = 1000
const DIFF_OPTIONS = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]

function readGit(spawnGit, root, args, timeoutMs) {
  if (timeoutMs < 1) return null
  try {
    const result = spawnGit("git", ["-C", root, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: Math.floor(Math.min(INDEX_TRACE_TIMEOUT_MS, timeoutMs)),
      killSignal: "SIGKILL",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    })
    return result.error || result.status !== 0 || typeof result.stdout !== "string" ? null : result.stdout
  } catch {
    return null
  }
}

/**
 * The paths currently staged (the index) under `root`, or `null` when the
 * read failed or timed out — never thrown. `null` is deliberately not `[]`:
 * they mean different things. A caller that snapshots `null` before a block
 * runs must skip the after-snapshot and the diff entirely, not treat the
 * unknown "before" as empty — that would turn a merely-failed read into a
 * false positive naming every already-staged path as new.
 */
export function snapshotStagedPaths({ root, spawnGit, timeoutMs = INDEX_TRACE_TIMEOUT_MS }) {
  const stdout = readGit(spawnGit, root, ["diff", "--cached", "--name-only", ...DIFF_OPTIONS], timeoutMs)
  return stdout?.split("\n").map((line) => line.trim()).filter(Boolean) ?? null
}

/** Paths that appeared in the cached diff, not necessarily written to the index. */
export function diffStagedPaths(before, after) {
  const seen = new Set(before)
  return after.filter((entry) => !seen.has(entry))
}

// Compare individual paths, not rename pairs that Git can match differently
// depending on what else was staged. Git quotes tabs and newlines in names.
function bootDiff(root, spawnGit, timeoutMs, ...args) {
  return readGit(spawnGit, root,
    ["diff", ...DIFF_OPTIONS, "--no-renames", "--no-relative", "--no-color", ...args, "--"], timeoutMs)?.split("\n").filter(Boolean)
}

// Let Git read its own base at the time of the diff. An earlier HEAD can be
// stale by then, making a clean fast-forward look like staging.
export function bootStagedEntries({ root, spawnGit, remaining }) {
  const records = bootDiff(root, spawnGit, remaining(), "--cached", "--raw", "--no-abbrev")
  if (!records) return null
  const entries = new Map()
  for (const record of records) {
    const [fields, name] = record.split("\t")
    const [, mode, , oid, status] = fields.split(" ")
    if (!name || !status) return null
    entries.set(name, { record, staged: status === "U" ? null : `${mode} ${oid}` })
  }
  return entries
}

// Even an empty diff can belong to a newer base. Bracket the baseline
// and every observed change; uncertainty never cancels a warning.
export function traceBootIndex(options) {
  const { root, spawnGit, remaining } = options
  const head = () => {
    const oid = readGit(spawnGit, root, ["rev-parse", "--verify", "-q", "HEAD"], remaining() / 2)?.trim()
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(oid) ? oid : null
  }
  const initial = head()
  const before = bootStagedEntries(options)
  if (!before) return null
  const beforeHead = initial === head() ? initial : null

  return () => {
    const observed = head()
    const after = bootStagedEntries(options)
    if (!after) return null
    const drift = [...after.keys()].filter(name => !before.has(name))
    if (!drift.length) return null
    const afterHead = observed === head() ? observed : null
    const headMoved = beforeHead && afterHead ? beforeHead !== afterHead : null
    if (!headMoved) return { drift, headMoved, entries: after }

    // Both raw diffs start at the new HEAD. An identical record (path,
    // modes and full object IDs) means the index still has the old entry.
    const reverse = bootDiff(root, spawnGit, remaining() / 2, "--raw", "--no-abbrev", afterHead, beforeHead)
    const unchanged = new Set(reverse)
    const indexChanges = reverse ? drift.filter(name => !unchanged.has(after.get(name).record)).length : null
    return { drift, headMoved, indexChanges, entries: after }
  }
}

/**
 * The `Desk problem:` block every mechanism emits (spec.md, "The block
 * format"): a `Desk problem: <mechanism> — <symptom>` header line, then
 * `broke`/`means`/`fix`/`file`/`tell`, each on its own two-space-indented
 * line, in that order. `symptom` is a short, identity-bearing phrase for the
 * header alone (for example `unexpected file staged during probe`); `broke`
 * carries the full detail (exact paths and all) for the body.
 */
export function formatDeskProblem({ mechanism, symptom, broke, means, fix, file, tell }) {
  return [
    `Desk problem: ${mechanism} — ${symptom}`,
    `  broke: ${broke}`,
    `  means: ${means}`,
    `  fix: ${fix}`,
    `  file: ${file}`,
    `  tell: ${tell}`,
  ].join("\n")
}

/** The honest, no-op filing step: never called with `env` missing -- see the header above `formatIndexDriftProblem`. */
async function noFiler() {
  return { file: "not filed: filer_unavailable" }
}

function headComparison(headMoved, indexChanges, count) {
  if (headMoved === null) return "Desk could not compare HEAD before and after the check"
  if (!headMoved) return "The index changed between two reads of the same HEAD"
  if (indexChanges === null) return "Desk could not compare the index with the earlier HEAD"
  if (indexChanges === 0) return "The affected index entries matched the earlier HEAD"
  if (indexChanges === count) return "The index also changed on every affected path"
  return `The index changed on ${indexChanges} of ${count} paths`
}

function recheckEvidence(drift, entries, recheck) {
  if (!recheck) return { summary: "The recheck produced no usable staged diff before the startup deadline", names: drift }
  const counts = new Map()
  const names = drift.map(name => {
    const current = recheck.get(name)
    const result = !current ? "no longer staged" : current.staged === null ? "unmerged"
      : current.staged === entries.get(name).staged ? "same staged entry" : "different staged entry"
    counts.set(result, (counts.get(result) ?? 0) + 1)
    return `${name} (${result})`
  })
  // The issue fingerprint strips counts. Include only the outcomes seen, in a stable order.
  const summary = [...counts.keys()].sort().map(result => `${result}: ${counts.get(result)}`).join(", ")
  return { summary: `On recheck, ${summary}`, names: counts.size > 1 ? names : drift }
}

/**
 * The complete index-drift `Desk problem:` block for `drift` (one or more
 * new staged differences) found while `label` ran — a boot check's own id, or a
 * migration's `<id>:detect`/`<id>:safety-check`/`<id>:migrate` tag. `kind`
 * names what kind of thing `label` is, for the prose ("boot check" or
 * "migration block"). Shared by every index-tracing call site so the wording
 * never drifts between them.
 *
 * Boot checks also compare HEAD. A missing comparison cannot prove that
 * anyone staged a file. Only counts go to the boot check's detached filer.
 *
 * Migrated onto the failure contract (spec.md §1, Part 5): filing is never
 * done here, and never awaited by this function's own callers past this
 * call -- `fileProblem` is an injectable hook. With no default filing
 * step (real callers on a hot, tightly budgeted path could not afford an
 * account lookup and `gh` calls inline), the block renders honestly with
 * `file: not filed: filer_unavailable`; each real call site (boot-
 * checks.cjs's registry loop, pending-migrations.js's `pendingMigrations`
 * and `runMigrationCli`) supplies its own closure that queues the same
 * detached `file-desk-problem.js` run every other migrated mechanism uses
 * and reports `file: filing in background`.
 */
export async function formatIndexDriftProblem({ kind, label, drift, headMoved = null, indexChanges = null, entries, recheck, env, host, fileProblem = noFiler }) {
  const plural = drift.length !== 1
  const staged = `unexpected ${plural ? "files" : "file"} staged during ${label}`
  if (kind === "boot check") {
    const event = headMoved ? "HEAD moved" : "staged differences appeared"
    const broke = `${drift.length} path${plural ? "s" : ""} appeared in the staged diff`
    const evidence = entries && recheckEvidence(drift, entries, recheck)
    const means = headComparison(headMoved, indexChanges, drift.length) + (evidence ? `. ${evidence.summary}` : "")
    const unmerged = entries && drift.some(name => entries.get(name).staged === null)
    const reason = `${label}: ${event} during this ${kind}. ${broke}. ${means}.`
    const { file } = await fileProblem({ env, host, reason })
    return formatDeskProblem({
      mechanism: "index-drift",
      symptom: headMoved === false && !unmerged ? staged : `${event} during ${label}`,
      broke: headMoved === false ? `${broke}: ${(evidence?.names ?? drift).join(", ")}` : broke,
      means,
      fix: "left as-is for inspection", file,
      tell: `During ${label}, ${event}. ${means}. Run git diff --cached to inspect what is staged now.`,
    })
  }
  const paths = drift.join(", ")
  const { file } = await fileProblem({ env, host, reason: `${label}: unexpected staged path(s) appeared during this ${kind}: ${paths}` })
  return formatDeskProblem({
    mechanism: "index-drift",
    symptom: staged,
    broke: `${label}: unexpected staged path(s) appeared during this ${kind}: ${paths}`,
    means: `${paths} appeared in the index while ${kind} "${label}" ran — it may have staged ${plural ? "them" : "it"}, or another session may have staged ${plural ? "them" : "it"} at the same time`,
    fix: "not undone — staged paths left as-is for inspection",
    file,
    tell: `${plural ? "Files" : "A file"} appeared in the index while "${label}" ran (${paths}); it may have staged ${plural ? "them" : "it"}, or another session may have staged ${plural ? "them" : "it"} at the same time. Left as-is so you can inspect it.`,
  })
}
