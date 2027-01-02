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

// Omit the commit on the final recheck: a concurrent commit can have cleared
// the staged diff even though the path still differs from the old HEAD.
export function bootStagedPaths({ root, spawnGit, remaining }, oid) {
  return bootDiff(root, spawnGit, remaining(), "--cached", "--name-only", ...(oid ? [oid] : []))
}

// Pin each cached diff to the commit we observed. Reserve time for the diff
// even on an unborn branch or when the optional HEAD read times out.
export function traceBootIndex(options) {
  const { root, spawnGit, remaining } = options
  const head = () => {
    const oid = readGit(spawnGit, root, ["rev-parse", "--verify", "-q", "HEAD"], remaining() / 2)?.trim()
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(oid) ? oid : null
  }
  const beforeHead = head()
  const before = bootStagedPaths(options, beforeHead)
  if (!before) return null

  return () => {
    const afterHead = head()
    const headMoved = beforeHead && afterHead ? beforeHead !== afterHead : null
    if (!headMoved) {
      const after = bootStagedPaths(options, afterHead)
      return after && { drift: diffStagedPaths(before, after), headMoved }
    }

    // Both raw diffs start at the new HEAD. An identical record (path,
    // modes and full object IDs) means the index still has the old entry.
    // Compare immutable commits, never a third reading of a changing index.
    const after = bootDiff(root, spawnGit, remaining(), "--cached", "--raw", "--no-abbrev", afterHead)
    if (!after) return null
    const seen = new Set(before)
    const name = (line) => line.slice(line.indexOf("\t") + 1)
    const added = after.filter((line) => !seen.has(name(line)))
    if (!added.length) return null
    const reverse = bootDiff(root, spawnGit, remaining() / 2, "--raw", "--no-abbrev", afterHead, beforeHead)
    const unchanged = new Set(reverse)
    const indexChanges = reverse ? added.filter((line) => !unchanged.has(line)).length : null
    return { drift: added.map(name), headMoved, indexChanges }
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
export async function formatIndexDriftProblem({ kind, label, drift, headMoved = null, indexChanges = null, recheck, env, host, fileProblem = noFiler }) {
  const plural = drift.length !== 1
  const staged = `unexpected ${plural ? "files" : "file"} staged during ${label}`
  if (kind === "boot check") {
    const event = headMoved ? "HEAD moved" : "staged differences appeared"
    const broke = `${drift.length} path${plural ? "s" : ""} appeared in the staged diff`
    let means = headComparison(headMoved, indexChanges, drift.length)
    if (headMoved === false && recheck !== undefined) {
      // Counts are stripped from issue fingerprints. Keep a cleared diff distinct from one still showing changes.
      const count = recheck && drift.filter(file => recheck.has(file)).length
      if (count === null) means += ". Desk could not recheck the staged diff"
      else if (count === 0) means += ". No affected paths were staged on recheck"
      else means += `. Staged on recheck: ${count} of ${drift.length}`
    }
    const reason = `${label}: ${event} during this ${kind}. ${broke}. ${means}.`
    const { file } = await fileProblem({ env, host, reason })
    return formatDeskProblem({
      mechanism: "index-drift",
      symptom: headMoved === false ? staged : `${event} during ${label}`,
      broke: headMoved === false ? `${broke}: ${drift.join(", ")}` : broke,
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
