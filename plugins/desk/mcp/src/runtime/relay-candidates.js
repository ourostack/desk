// Candidates: how a `strict.testTogether` relay tests several waiting pull requests at the same time. Each candidate is a branch that
// holds the base, the pull requests ahead and one more, so its checks say whether that one may land after them. A pull request lands only
// when the merge GitHub would make has exactly the files of a candidate that passed.
// The branches are the only shared record. A name follows from the files below and the head on top, and GitHub creates a branch once, so
// several machines arrive at the same line without a lock or a leader. See docs/relays.md.
import { createHash, randomUUID } from "node:crypto"

const TESTED = "desk-relay/"
const BUILT = "desk-relay-build/"
/** A change that failed gets one more try, behind everyone else, because a check can fail by chance. */
export const TRIES = 2
/** A branch the line no longer uses is kept this long, in case another machine sees a line this one doesn't yet. */
const STRAY_MS = 10 * 60_000
/** One this machine has stopped trying, because GitHub kept refusing it, can still be in another's line: its tests get time to end. */
const REFUSED_STRAY_MS = 6 * 60 * 60_000

const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 20)
const refPath = (name) => name.split("/").map(encodeURIComponent).join("/")
/** Relays with different labels keep separate lines, so each only ever sees its own branches. */
const lineName = (git, base) => `${TESTED}${digest(git.label).slice(0, 8)}/${base}`
const nameOf = (git, base, number, below, head, attempt) => `${lineName(git, base)}/${number}/${digest(below, head, attempt)}`

const refused = (action, answer) => Object.assign(new Error(`Check that the relay's account can ${action}, then try again: GitHub answered HTTP ${answer.status}${answer.body?.message ? ` (${answer.body.message})` : ""}`), { code: "relays_candidate_refused", status: answer.status })

const CHANGE = /^(desk-relay\/[0-9a-f]{8}\/(.+))\/(\d+)\/[0-9a-f]{20}$/u

const commitSummary = (body) => ({ tree: body.tree.sha, parents: body.parents.map((parent) => parent.sha), at: Date.parse(body.committer.date) })

/** A commit never changes, so its files and parents are read once and then kept while something still names it. */
export const readCommit = (git, sha) => git.fixed(`/repos/${git.repo}/git/commits/${sha}`, commitSummary)

/** The base's tip and the files there. */
export async function readTip(git, base) {
  const sha = await git.read(`/repos/${git.repo}/git/ref/heads/${refPath(base)}`, (body) => body.object.sha)
  return { sha, tree: (await readCommit(git, sha)).tree }
}

/** Every candidate, and the half-built branches a stopped poll left behind. */
export async function readCandidates(git) {
  const refs = await git.read(`/repos/${git.repo}/git/matching-refs/heads/desk-relay`, (body) => body.map(({ ref, object }) => ({ name: ref.replace(/^refs\/heads\//u, ""), sha: object.sha })))
  const candidates = []
  for (const ref of refs) {
    const [, line, base, number] = CHANGE.exec(ref.name) ?? []
    if (!base || line !== lineName(git, base)) continue
    const { tree, parents, at } = await readCommit(git, ref.sha)
    candidates.push({ ...ref, base, number: Number(number), tree, below: parents[0], head: parents[1], at })
  }
  return { candidates, unfinished: refs.filter(({ name }) => name.startsWith(BUILT)) }
}

/** Has GitHub merge heads on a scratch branch. It starts no checks there, and it is deleted when the poll is done with it. */
export function builder(git) {
  const branch = `${BUILT}${randomUUID()}`
  let at
  return {
    /** `head` merged onto the commit `below`, or null when the two conflict or `head` adds nothing. A head GitHub won't merge at all answers `{ refused }`. */
    async merge(below, head, message) {
      if (at === undefined) {
        const made = await git.send("POST", `/repos/${git.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: below })
        if (!made.ok) throw refused("create branches", made)
      } else if (at !== below) {
        const moved = await git.send("PATCH", `/repos/${git.repo}/git/refs/heads/${refPath(branch)}`, { sha: below, force: true })
        if (!moved.ok) throw refused("move its scratch branch", moved)
      }
      at = below
      const merged = await git.send("POST", `/repos/${git.repo}/merges`, { base: branch, head, commit_message: message })
      if (merged.status === 409 || merged.status === 204) return null
      if ([404, 422].includes(merged.status)) return { refused: merged.body?.message ?? `HTTP ${merged.status}` }
      if (!merged.ok) throw refused("merge branches", merged)
      at = merged.body.sha
      return { sha: at, tree: merged.body.commit.tree.sha, below, head }
    },
    async done() {
      if (at !== undefined) await git.send("DELETE", `/repos/${git.repo}/git/refs/heads/${refPath(branch)}`)
      at = undefined
    },
  }
}

/** Plain numbers: a `#` in a pushed commit would add a line to that pull request each time. */
const messageOf = (base, number, line) => `Test ${number} on ${base}${line.length ? ` after ${line.map((ahead) => ahead.number).join(", ")}` : ""}`

/** Whether what this candidate was built on is known to pass: only then is its failure its own. */
const standsAlone = (candidate, candidates) => !candidates.some((other) => other.sha === candidate.below && other.status !== "green")
/**
 * `onRed`: it was built on a base commit that failed by itself and that the base has left since, so its failure is forgotten. While the base is
 * still there it counts, whatever a machine makes of the base's own failure, or two that disagree would test it over and over.
 */
const isOwnFailure = (candidate, candidates) => candidate.status === "red" && !candidate.onRed && standsAlone(candidate, candidates)
const failuresOf = ({ number, head }, candidates) => candidates.filter((candidate) => candidate.number === number && candidate.head === head && isOwnFailure(candidate, candidates))

/**
 * The line, front first. It follows the candidates that exist from the base's files upwards, so nobody overtakes a change that is already
 * being tested, and appends the rest in the order given. One that failed on files known to pass goes behind everyone for its second
 * try, then out until its head changes. One that failed on files still being tested stands aside until those have answered.
 * `ready` is `{ number, head, current, start, first }`. `current` says the head already holds the base's tip and passed there, so it needs no
 * candidate. Without `start` (the base is red) it keeps a candidate it has and gets no new one; `first` marks a fix for a red base.
 */
export async function planLine(git, { base, tip, ready, candidates, limit, build, conflicts, now }) {
  const line = []
  const aside = new Map()
  const waiting = []
  const again = []
  for (const pull of ready) {
    const failures = failuresOf(pull, candidates)
    if (failures.length >= TRIES) aside.set(pull.number, { out: failures.at(-1) })
    else (failures.length ? again : waiting).push({ ...pull, attempt: failures.length + 1 })
  }
  const rest = [...waiting, ...again]
  let below = tip
  const existing = (pull) => {
    const names = [below.tree, ...(below === tip ? [tip.sha] : [])].map((files) => nameOf(git, base, pull.number, files, pull.head, pull.attempt))
    // One built on the exact tip replaces one whose files turned out to differ from GitHub's merge.
    return candidates.filter(({ name }) => names.includes(name)).sort((a, b) => names.indexOf(b.name) - names.indexOf(a.name))[0]
  }
  while (rest.length && line.length < limit) {
    for (const pull of [...rest]) {
      const failed = existing(pull)
      if (failed?.status !== "red") continue
      aside.set(pull.number, { failed })
      rest.splice(rest.indexOf(pull), 1)
    }
    const started = rest.map((pull) => ({ pull, candidate: existing(pull) })).filter(({ candidate }) => candidate)
      .sort((a, b) => a.candidate.at - b.candidate.at || a.pull.number - b.pull.number)[0]
    // What can land now goes before starting anything, but never before a change being tested: landing it would void those checks.
    const pull = rest.find(({ first }) => first) ?? started?.pull ?? (below === tip ? rest.find(({ current }) => current) : undefined) ?? rest[0]
    if (!pull) break
    rest.splice(rest.indexOf(pull), 1)
    let candidate = existing(pull)
    if (!candidate && below === tip && pull.current) candidate = { own: true, number: pull.number, head: pull.head, sha: pull.head, tree: (await readCommit(git, pull.head)).tree, below: tip.sha, status: "green" }
    if (!candidate && !pull.start) {
      aside.set(pull.number, { base: true })
      continue
    }
    if (!candidate) {
      const pair = digest(below.tree, pull.head)
      const conflict = { conflict: line.map(({ number }) => number) }
      if (conflicts[pair]) {
        aside.set(pull.number, conflict)
        continue
      }
      const built = await build.merge(below.sha, pull.head, messageOf(base, pull.number, line))
      if (!built) {
        conflicts[pair] = now
        aside.set(pull.number, conflict)
        continue
      }
      // One pull request nobody can merge must not hold up the rest.
      if (built.refused) {
        aside.set(pull.number, built)
        continue
      }
      candidate = await publish(git, { base, pull, files: below.tree, built, now })
      candidates.push(candidate)
    }
    line.push({ ...pull, candidate })
    below = { sha: candidate.sha, tree: candidate.tree }
  }
  for (const pull of rest) aside.set(pull.number, { full: true })
  return { line, aside }
}

/** Creating the branch starts its checks. When another machine created it first, that one is the candidate. */
async function publish(git, { base, pull, files, built, now }) {
  const name = nameOf(git, base, pull.number, files, pull.head, pull.attempt)
  const made = await git.send("POST", `/repos/${git.repo}/git/refs`, { ref: `refs/heads/${name}`, sha: built.sha })
  if (made.ok) return { name, base, number: pull.number, ...built, at: now, status: "pending", waiting: ["its checks to start"] }
  if (made.status !== 422) throw refused("create branches", made)
  const sha = await git.read(`/repos/${git.repo}/git/ref/heads/${refPath(name)}`, (body) => body.object.sha)
  const { tree, parents, at } = await readCommit(git, sha)
  return { name, base, number: pull.number, sha, tree, below: parents[0], head: parents[1], at, status: "pending", waiting: ["its checks to start"] }
}

/**
 * Whether merging the front now gives exactly the files that passed. A candidate built on the tip's own commit says so by itself. After
 * a squash the tip is another commit with the same files, and a branch that shares history with what landed can merge differently there, so
 * GitHub makes the merge again. If the files differ, that merge becomes the candidate and is tested.
 */
export async function provesMerge(git, { base, tip, front, build, now }) {
  const { candidate } = front
  if (candidate.status !== "green") return false
  if (candidate.below === tip.sha) return true
  const built = await build.merge(tip.sha, front.head, messageOf(base, front.number, []))
  if (built?.tree === candidate.tree) return true
  if (built?.sha) await publish(git, { base, pull: front, files: tip.sha, built, now })
  return false
}

/**
 * Deletes the branches nobody needs, and stops their checks. One whose pull request has a new head goes at once. Any other the line doesn't
 * use goes once this machine has seen it unused for a while. A change's own failures stay, because they are what keeps it out. What was
 * built on a branch that never passed goes with it, and first: alone, its failure would look like its own.
 */
export async function tidy(git, { candidates, unfinished, used, heads, strays, refused, runsOf, now }) {
  const all = [...candidates, ...unfinished]
  const gone = new Set()
  const elsewhere = new Set(candidates.filter(({ number }) => refused.has(number)))
  for (const branch of elsewhere) for (const above of candidates) if (above.below === branch.sha) elsewhere.add(above)
  for (const branch of all) {
    const replaced = heads.has(branch.number) && heads.get(branch.number) !== branch.head
    if (!replaced && (used.has(branch.sha) || (heads.has(branch.number) && isOwnFailure(branch, candidates)))) {
      delete strays[branch.name]
      continue
    }
    strays[branch.name] ??= now
    if (replaced || now - strays[branch.name] >= (elsewhere.has(branch) ? REFUSED_STRAY_MS : STRAY_MS)) gone.add(branch)
  }
  // A set hands out what is added while it is walked, so this reaches every level.
  for (const branch of gone) if (branch.status !== "green") for (const above of candidates) if (above.below === branch.sha && !used.has(above.sha)) gone.add(above)
  for (const name of Object.keys(strays)) if (!all.some((branch) => branch.name === name)) delete strays[name]
  for (const branch of [...gone].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))) {
    // The branch's own runs only: the base can be at the same commit, and its run is not the relay's to stop.
    for (const run of await runsOf(branch.sha)) if (run.branch === branch.name && run.status !== "completed") await git.send("POST", `/repos/${git.repo}/actions/runs/${run.id}/cancel`)
    const answer = await git.send("DELETE", `/repos/${git.repo}/git/refs/heads/${refPath(branch.name)}`)
    // 404 and 422 mean another machine deleted it first.
    if (!answer.ok && ![404, 422].includes(answer.status)) throw refused("delete its test branches", answer)
    delete strays[branch.name]
  }
  return [...gone].map(({ name }) => name)
}
