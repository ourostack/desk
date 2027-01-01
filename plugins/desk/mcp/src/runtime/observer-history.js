// The observer sees Git attribution, not commit subjects, worker reports or inferred ownership.
const EVIDENCE_BYTES = 64 * 1024
const HISTORY_LIMIT = 256
const TRAILER_FORMAT = "%(trailers:key=Desk-Task,valueonly,separator=%x1f)"
const PATCH_OPTIONS = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"]
const EARLIER_CONTEXT_LIMIT = 32
const TRAILER_LOG_FORMAT = `%H%x00${TRAILER_FORMAT}`

function trailerRecords(output, card) {
  const fields = output.split("\0")
  const commits = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const cards = new Set(fields[i + 1].trim().split("\x1f").map((value) => value.trim()).filter(Boolean))
    commits.push({
      commit: fields[i],
      attribution: cards.size === 1 ? cards.has(card) ? "card_trailer" : "other_card_trailer" : "unattributed",
    })
  }
  return commits
}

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
  function read(args, label, input) {
    const result = git(args, { allowFailure: true, input })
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
  const notes = evidence(cardBody, "Committed card text")

  const taggedOutput = read([
    "log", "-z", `--format=${TRAILER_LOG_FORMAT}`, `--max-count=${HISTORY_LIMIT + 1}`,
    "--fixed-strings", `--grep=${card}`, landedHead,
  ], "Card attribution")
  const mentions = trailerRecords(taggedOutput, card)
  if (mentions.length > HISTORY_LIMIT) problems.push("Card attribution search exceeds the commit limit")
  const tagged = mentions.filter(({ attribution }) => attribution === "card_trailer").map(({ commit }) => commit)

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
    const span = trailerRecords(read([
      "log", "-z", "--topo-order", `--format=${TRAILER_LOG_FORMAT}`, `--max-count=${HISTORY_LIMIT + 1}`, landedHead,
      ...(baseline ? [`^${baseline}`] : []),
    ], "Landed commit list"), card)
    if (span.length > HISTORY_LIMIT) problems.push("Landed commit list exceeds the commit limit")
    landedCommits = span.slice(0, HISTORY_LIMIT).reverse()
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
  const changed = read(["diff", "--name-status", "--no-renames", "-z", baseline, candidateCommit, "--"], "Changed files")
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
  const attributedPaths = tagged.length
    ? read(["show", "--format=", "--root", "--name-only", "--diff-merges=first-parent", "--no-renames", "-z", ...tagged, "--"], "Attributed paths")
    : ""
  addPaths(attributedPaths)
  if (workerStart === null) {
    const unknown = landedCommits.filter(({ attribution }) => attribution === "unattributed").map(({ commit }) => commit)
    if (unknown.length) {
      // Include merge resolutions, but not a tagged side commit's changes
      // again merely because an untagged merge brought them onto the branch.
      addPaths(read(["show", "--format=", "--root", "--name-only", "--diff-merges=combined", "--no-renames", "-z", ...unknown, "--"], "Unattributed result paths"))
    }
  }
  let earlierPatch = null
  if (landedBase !== null) {
    const referenced = new Set()
    // A card can point at known prior work even when its commits lack trailers.
    // Only read references that resolve to commits in the landed history.
    const mentioned = new Set(notes.match(/\b[a-f0-9]{7,64}\b/giu) ?? [])
    if (mentioned.size) {
      const objects = read(["cat-file", "--batch-check=%(objectname) %(objecttype)"], "Card commit references",
        [...mentioned].map((token) => `${token}^{commit}\n`).join(""))
      for (const [, commit] of objects.matchAll(/^([a-f0-9]{40}(?:[a-f0-9]{24})?) commit$/gmu)) {
        if (git(["merge-base", "--is-ancestor", commit, landedBase], { allowFailure: true }).status === 0) referenced.add(commit)
        if (referenced.size > EARLIER_CONTEXT_LIMIT) {
          problems.push("Referenced earlier changes exceed the commit limit")
          break
        }
      }
    }
    // Earlier edits may be untagged card work. Git follows renames for one path
    // at a time; don't promote these edits to card attribution.
    const earlierCommits = new Set(referenced)
    const patches = []
    const references = []
    for (const commit of referenced) {
      references.push(read(["show", "--format=commit %H", "--root", "--patch", "--diff-merges=first-parent", ...PATCH_OPTIONS, commit, "--"], "Referenced commit patch"))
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
      if (patch) patches.push(evidence(patch, "Earlier path changes", true))
      if (Buffer.byteLength(patches.join("\n")) > EVIDENCE_BYTES) break
    }
    if (patches.length || references.length) earlierPatch = evidence([...references, ...patches].join("\n"), "Earlier context patch")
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
  return {
    wholePatch,
    landedPatch,
    earlierPatch,
    workerPatch,
    attributedPaths: attributedPaths.split("\0").filter(Boolean),
    notes,
    changed,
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
