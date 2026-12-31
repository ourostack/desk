// The observer sees Git attribution, not commit subjects, worker reports or inferred ownership.
const EVIDENCE_BYTES = 64 * 1024
const HISTORY_LIMIT = 256
const TRAILER_FORMAT = "%(trailers:key=Desk-Task,valueonly,separator=%x1f)"
const PATCH_OPTIONS = ["--no-ext-diff", "--no-textconv", "--no-color"]

function bounded(text) {
  const bytes = Buffer.from(text)
  if (bytes.length <= EVIDENCE_BYTES) return { text, complete: true }
  // Don't cut a UTF-8 character in half.
  let end = EVIDENCE_BYTES
  while ((bytes[end] & 0xc0) === 0x80) end -= 1
  return { text: `${bytes.subarray(0, end).toString("utf8")}\n\n[Evidence truncated at 64 KiB]\n`, complete: false }
}

export function observerHistory({ git, card, candidateCommit, workerStart, cardBody }) {
  const landedHead = workerStart ?? candidateCommit
  const problems = []
  function read(args, label) {
    const result = git(args, { allowFailure: true })
    if (result.status === 0) return result.stdout
    problems.push(`${label} could not be read`)
    return ""
  }
  function evidence(text, label) {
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
  const diff = (from, to, label) => evidence(read(["diff", ...PATCH_OPTIONS, from, to, "--"], label), label)
  const wholePatch = diff(baseline, candidateCommit, "Result patch")
  const landedPatch = landedCommits.length
    ? evidence(read([
      "log", "--topo-order", "--reverse", "--format=commit %H", "--root", "--patch", "--diff-merges=first-parent",
      ...PATCH_OPTIONS, `--max-count=${HISTORY_LIMIT}`, landedHead, ...(landedBase ? [`^${landedBase}`] : []), "--",
    ], "Landed changes"), "Landed changes")
    : null
  const workerPatch = workerStart === null
    ? null
    : workerStart === baseline ? wholePatch : diff(workerStart, candidateCommit, "Current worker patch")
  const notes = evidence(cardBody, "Committed card text")
  return {
    wholePatch,
    landedPatch,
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
