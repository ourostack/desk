// The observer sees Git attribution, not commit subjects, worker reports or inferred ownership.
const EVIDENCE_BYTES = 64 * 1024
const HISTORY_LIMIT = 256
const TRAILER_FORMAT = "%(trailers:key=Desk-Task,valueonly,separator=%x1f)"
const PATCH_OPTIONS = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"]
const EARLIER_CONTEXT_LIMIT = 32

function bounded(text) {
  const bytes = Buffer.from(text)
  if (bytes.length <= EVIDENCE_BYTES) return { text, complete: true }
  // Don't cut a UTF-8 character in half.
  let end = EVIDENCE_BYTES
  while ((bytes[end] & 0xc0) === 0x80) end -= 1
  return { text: `${bytes.subarray(0, end).toString("utf8")}\n\n[Evidence truncated at 64 KiB]\n`, complete: false }
}

export function observerHistory({ git, card, candidateCommit, workerStart, cardBody, expectedFiles }) {
  const landedHead = workerStart ?? candidateCommit
  const problems = []
  function read(args, label) {
    const result = git(args, { allowFailure: true })
    if (result.status === 0) return result.stdout
    problems.push(`${label} could not be read`)
    return ""
  }
  function evidence(text, label, checkBinary = false) {
    if (checkBinary && /^Binary files "?a\//mu.test(text)) problems.push(`${label} omits earlier binary contents`)
    const result = bounded(text)
    if (!result.complete) problems.push(`${label} exceeds 64 KiB`)
    return result.text
  }

  const taggedOutput = read([
    "log", "-z", `--format=%H%x00${TRAILER_FORMAT}`, `--max-count=${HISTORY_LIMIT + 1}`,
    "--fixed-strings", `--grep=${card}`, landedHead,
  ], "Card attribution")
  const fields = taggedOutput.split("\0")
  const tagged = []
  if ((fields.length - 1) / 2 > HISTORY_LIMIT) problems.push("Card attribution search exceeds the commit limit")
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const cards = new Set(fields[i + 1].trim().split("\x1f").map((value) => value.trim()).filter(Boolean))
    if (cards.size === 1 && cards.has(card)) tagged.push(fields[i])
  }

  let baseline = workerStart
  let landedCommits = []
  if (tagged.length) {
    // Locate when the first tagged change entered the branch, including through a merge.
    const spine = read(["rev-list", "--first-parent", "--reverse", landedHead], "Branch ancestry").trim().split("\n").filter(Boolean)
    let first = 0
    let last = spine.length - 1
    while (first < last) {
      const mid = Math.floor((first + last) / 2)
      const containsTagged = tagged.some((commit) => {
        const { status } = git(["merge-base", "--is-ancestor", commit, spine[mid]], { allowFailure: true })
        if (status !== 0 && status !== 1) problems.push("Card ancestry could not be read")
        return status === 0
      })
      if (containsTagged) last = mid
      else first = mid + 1
    }
    baseline = spine[first - 1] ?? null
    const span = read(["rev-list", "--topo-order", `--max-count=${HISTORY_LIMIT + 1}`, landedHead, ...(baseline ? [`^${baseline}`] : [])], "Landed commit list").trim().split("\n").filter(Boolean)
    if (span.length > HISTORY_LIMIT) problems.push("Landed commit list exceeds the commit limit")
    const byCard = new Set(tagged)
    landedCommits = span.slice(0, HISTORY_LIMIT).reverse().map((commit) => ({
      commit,
      attribution: byCard.has(commit) ? "card_trailer" : "not_attributed_to_this_card",
    }))
  } else if (workerStart === null) {
    // A done record identifies a result, not its author or the start of the work.
    const parents = read(["rev-list", "--parents", "-n", "1", candidateCommit], "Result ancestry").trim().split(" ")
    baseline = parents[1] ?? null
  }
  const landedBase = baseline
  if (baseline === null) {
    baseline = read(["hash-object", "-t", "tree", "--stdin"], "Empty tree").trim()
  }
  const diff = (from, to, label, checkBinary) => evidence(read(["diff", ...PATCH_OPTIONS, from, to, "--"], label), label, checkBinary)
  const wholePatch = diff(baseline, candidateCommit, "Result patch")
  const landedPatch = landedCommits.length
    ? evidence(read([
      "log", "--topo-order", "--reverse", "--format=commit %H", "--root", "--patch", "--diff-merges=first-parent",
      ...PATCH_OPTIONS, `--max-count=${HISTORY_LIMIT}`, landedHead, ...(landedBase ? [`^${landedBase}`] : []), "--",
    ], "Landed changes"), "Landed changes")
    : null
  const workerPatch = workerStart === null
    ? null
    : diff(workerStart, candidateCommit, "Current worker patch", true)
  const paths = new Set(expectedFiles)
  const addPaths = (output) => {
    for (const file of output.split("\0").filter(Boolean)) paths.add(file)
  }
  if (workerStart !== null || !tagged.length) {
    addPaths(read(["diff", "--name-only", "--no-renames", "-z", workerStart ?? baseline, candidateCommit, "--"], "Result paths"))
  }
  if (tagged.length) {
    addPaths(read(["show", "--format=", "--root", "--name-only", "--diff-merges=first-parent", "--no-renames", "-z", ...tagged, "--"], "Attributed paths"))
  }
  let earlierPatch = null
  if (landedBase !== null) {
    const referenced = new Set()
    // A card can point at known prior work even when its commits lack trailers.
    // Only read references that resolve to commits in the landed history.
    const mentioned = new Set(cardBody.match(/\b[a-f0-9]{7,64}\b/giu) ?? [])
    if (mentioned.size > EARLIER_CONTEXT_LIMIT) problems.push("Card contains too many possible Git references")
    for (const token of [...mentioned].slice(0, EARLIER_CONTEXT_LIMIT)) {
      const { status, stdout } = git(["rev-parse", "--verify", "--quiet", `${token}^{commit}`], { allowFailure: true })
      if (status !== 0) continue
      const commit = stdout.trim()
      if (git(["merge-base", "--is-ancestor", commit, landedBase], { allowFailure: true }).status === 0) referenced.add(commit)
    }
    // Earlier edits may be untagged card work. Git follows renames for one path
    // at a time; don't promote these edits to card attribution.
    const earlierCommits = new Set(referenced)
    const patches = []
    for (const commit of referenced) {
      patches.push(read(["show", "--format=commit %H", "--root", "--patch", "--diff-merges=first-parent", ...PATCH_OPTIONS, commit, "--"], "Referenced commit patch"))
    }
    for (const file of paths) {
      const patch = read([
        "--literal-pathspecs", "log", "--follow", "--first-parent", "--find-renames",
        "--format=commit %H", "--root", "--patch", "--diff-merges=first-parent", ...PATCH_OPTIONS,
        `--max-count=${EARLIER_CONTEXT_LIMIT + 1}`, landedBase, "--", file,
      ], "Earlier context patch")
      for (const [, commit] of patch.matchAll(/^commit ([a-f0-9]{40}(?:[a-f0-9]{24})?)$/gmu)) earlierCommits.add(commit)
      if (earlierCommits.size > EARLIER_CONTEXT_LIMIT) {
        problems.push("Earlier context exceeds the commit limit")
        break
      }
      if (patch) patches.push(patch)
      if (Buffer.byteLength(patches.join("\n")) > EVIDENCE_BYTES) break
    }
    if (patches.length) earlierPatch = evidence(patches.join("\n"), "Earlier context patch", true)
  }
  if (paths.size && landedCommits.length) {
    const stats = read([
      "--literal-pathspecs", "log", "--format=", "--numstat", "--no-renames", "--diff-filter=MDT",
      "--diff-merges=first-parent", `--max-count=${HISTORY_LIMIT}`, landedHead,
      ...(landedBase ? [`^${landedBase}`] : []), "--", ...paths,
    ], "Relevant landed file changes")
    if (/^-\t-\t/mu.test(stats)) problems.push("Landed changes omit earlier binary contents for an affected file")
  }
  if (paths.size && workerStart === null && !landedCommits.length) {
    const stats = read(["--literal-pathspecs", "diff", "--numstat", "--no-renames", "--diff-filter=MDT", baseline, candidateCommit, "--", ...paths], "Result file changes")
    if (/^-\t-\t/mu.test(stats)) problems.push("Result changes omit earlier binary contents for an affected file")
  }
  const notes = evidence(cardBody, "Committed card text")
  return {
    wholePatch,
    landedPatch,
    earlierPatch,
    workerPatch,
    notes,
    history: {
      baseline,
      baselineSource: tagged.length ? "before_earliest_attributed_landed_change"
        : workerStart === null ? "result_parent_only" : "worker_start_only",
      landedHead,
      landedCommits,
      workerStart,
      complete: problems.length === 0,
      problems: [...new Set(problems)],
    },
  }
}
