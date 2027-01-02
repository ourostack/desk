// `strict.testTogether`: several waiting pull requests tested at once. The GitHub here keeps real commits (files and parents), merges
// them three ways and runs `ci` on every test branch for CI_MS, so a case says only what each change does to the files.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { parseRelayConfig, pollRelays, readRelayStates, relayStatusLines } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"

const NOW = Date.parse("2026-11-14T12:00:00Z")
const MIN = 60_000
const CI_MS = 30 * MIN
const REPO = "o/app"
const LABEL = "merge-when-green"
const RELAY = { name: "app merge", type: "merge-when-green", repo: REPO, requiredChecks: ["test"], strict: { requiredWorkflows: ["ci"], testTogether: 10 } }

const iso = (at) => new Date(at).toISOString()
const hash = (...parts) => createHash("sha1").update(JSON.stringify(parts)).digest("hex")
const ok = (status, body = {}) => ({ ok: true, status, body })
const no = (status, message) => ({ ok: false, status, body: { message } })

/** `passes(files, { kind, sha })` decides what `ci` says of a commit's files. */
function fakeGithub({ passes = () => true } = {}) {
  const world = { now: NOW, writes: [], landed: [], untested: [], comments: [], race: null }
  const commits = new Map()
  const refs = new Map()
  const pulls = new Map()
  const runs = []
  const tested = new Set()

  const commit = (files, parents, message = "") => {
    const tree = hash("tree", Object.entries(files).sort())
    const sha = hash("commit", tree, parents, message, commits.size)
    commits.set(sha, { sha, tree, files, parents, message, at: world.now })
    return sha
  }
  const known = new Map()
  const ancestors = (sha) => {
    if (known.has(sha)) return known.get(sha)
    const seen = new Set()
    known.set(sha, seen)
    for (const queue = [sha]; queue.length;) {
      const next = queue.pop()
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(...commits.get(next).parents)
    }
    return seen
  }
  const forkOf = (a, b) => [...ancestors(a)].filter((sha) => ancestors(b).has(sha)).sort((x, y) => ancestors(y).size - ancestors(x).size)[0]
  const mergeFiles = (ours, theirs) => {
    const [fork, a, b] = [forkOf(ours, theirs), ours, theirs].map((sha) => commits.get(sha).files)
    const files = {}
    for (const name of new Set([fork, a, b].flatMap(Object.keys))) {
      if (a[name] !== b[name] && a[name] !== fork[name] && b[name] !== fork[name]) return null
      const value = a[name] === fork[name] ? b[name] : a[name]
      if (value !== undefined) files[name] = value
    }
    return files
  }
  const start = (sha, kind, branch, workflow = 1) => runs.push({ id: runs.length + 1, workflow, sha, kind, branch, at: world.now, took: world.slow?.(branch) ?? CI_MS })
  const stateOf = (run) => {
    if (run.cancelled) return { status: "completed", conclusion: "cancelled" }
    if (world.now - run.at < run.took) return { status: "in_progress", conclusion: null }
    run.conclusion ??= passes(commits.get(run.sha).files, { workflow: run.workflow ?? 1, kind: run.kind, sha: run.sha, branch: run.branch }) ? "success" : "failure"
    if (run.conclusion === "success" && (run.workflow ?? 1) === 1) tested.add(commits.get(run.sha).tree)
    return { status: "completed", conclusion: run.conclusion }
  }
  const settle = () => runs.forEach(stateOf)
  const root = commit({ base: "0" }, [], "root")
  refs.set("main", root)
  start(root, "push", "main")
  runs[0].at -= CI_MS
  settle()

  const push = (files) => {
    const sha = commit({ ...commits.get(refs.get("main")).files, ...files }, [refs.get("main")], "push")
    refs.set("main", sha)
    start(sha, "push", "main")
    return sha
  }
  const open = (number, files, { green = true, labels = [LABEL], title = `Change ${number}`, from = refs.get("main") } = {}) => {
    const head = commit({ ...commits.get(from).files, ...files }, [from], `work ${number}`)
    pulls.set(number, { number, head, from, labels, title, state: "open", draft: false, notes: [] })
    runs.push({ id: runs.length + 1, sha: head, kind: "pull_request", branch: `work/${number}`, at: world.now - CI_MS, took: CI_MS, conclusion: green ? "success" : "failure" })
  }
  const repush = (number, files) => {
    const pull = pulls.get(number)
    pull.head = commit({ ...commits.get(pull.head).files, ...files }, [pull.head], `again ${number}`)
    runs.push({ id: runs.length + 1, sha: pull.head, kind: "pull_request", branch: `work/${number}`, at: world.now - CI_MS, took: CI_MS, conclusion: "success" })
  }

  const pullBody = (pull) => ({
    number: pull.number, state: pull.state, draft: pull.draft, title: pull.title, body: "Why.", labels: pull.labels.map((name) => ({ name })),
    mergeable: mergeFiles(refs.get("main"), pull.head) !== null, mergeable_state: mergeFiles(refs.get("main"), pull.head) ? "clean" : "dirty",
    commits: [...ancestors(pull.head)].filter((sha) => !ancestors(pull.from).has(sha)).length, comments: pull.notes.length,
    updated_at: hash([pull.head, pull.labels, pull.title, pull.draft, pull.notes]),
    // As GitHub does, every pull request's answer changes with any push to the repository.
    head: { sha: pull.head, ref: `work/${pull.number}`, repo: { full_name: REPO, pushed_at: hash([...refs]) } }, base: { ref: "main", sha: pull.from, repo: { full_name: REPO, pushed_at: hash([...refs]) } },
    ...world.says?.(pull),
  })
  const runBody = (run) => ({ id: run.id, workflow_id: run.workflow ?? 1, name: run.workflow === 2 ? "xray" : "ci", path: `.github/workflows/${run.workflow === 2 ? "xray" : "ci"}.yml`, head_sha: run.sha, head_branch: run.branch, event: run.kind, run_number: run.id, run_attempt: run.tries ?? 1, run_started_at: iso(run.at), updated_at: iso(stateOf(run).status === "completed" && Number.isFinite(run.took) ? run.at + run.took : run.at), html_url: `https://github.test/runs/${run.id}`, ...stateOf(run) })
  const jobsOf = (run) => [...(world.extraJobs?.(run) ?? []), { id: run.id, name: run.workflow === 2 ? "xray" : "test", started_at: iso(run.at), ...(world.jobOf?.(run) ?? {}), ...(world.jobOf?.(run) ? {} : world.early?.(run) ? { status: "completed", conclusion: "failure" } : stateOf(run)) }]
  const shaOf = (name) => (commits.has(name) ? name : refs.get(decodeURIComponent(name)))
  const compare = (from, to) => {
    const [a, b] = [shaOf(from), shaOf(to)]
    const fork = forkOf(a, b)
    const ahead = [...ancestors(b)].filter((sha) => !ancestors(a).has(sha))
    const changed = (x, y) => [...new Set([...Object.keys(commits.get(x).files), ...Object.keys(commits.get(y).files)])].filter((name) => commits.get(x).files[name] !== commits.get(y).files[name])
    return { status: a === b ? "identical" : fork === a ? "ahead" : fork === b ? "behind" : "diverged", base_commit: { sha: a }, merge_base_commit: { sha: fork }, total_commits: ahead.length, commits: ahead.map((sha) => ({ sha, commit: { message: commits.get(sha).message } })), files: changed(fork, b).map((filename) => ({ filename })) }
  }

  const reads = [
    [/^\/issues\?state=open/u, () => [...pulls.values()].filter((pull) => pull.state === "open" && pull.labels.includes(LABEL)).map(({ number }) => ({ number, pull_request: {} }))],
    [/^\/pulls\?state=open/u, () => [...pulls.values()].filter((pull) => pull.state === "open").map(pullBody)],
    [/^\/pulls\/(\d+)$/u, (number) => pullBody(pulls.get(Number(number)))],
    [/^\/issues\/(\d+)\/comments\?/u, (number) => pulls.get(Number(number)).notes],
    [/^\/compare\/([^?]+)\.\.\.([^?]+)\?/u, compare],
    [/^\/commits\/(\w+)$/u, (sha) => ({ parents: commits.get(sha).parents.map((parent) => ({ sha: parent })), files: [] })],
    [/^\/commits\/(\w+)\/check-runs/u, (sha) => { const list = runs.filter((run) => run.sha === sha).flatMap(jobsOf); return { total_count: list.length, check_runs: list } }],
    [/^\/commits\/(\w+)\/status/u, () => ({ total_count: 0, statuses: [] })],
    [/^\/actions\/runs\?head_sha=(\w+)/u, (sha) => { const list = runs.filter((run) => run.sha === sha).map(runBody); return { total_count: list.length, workflow_runs: list } }],
    [/^\/actions\/runs\/(\d+)\/jobs/u, (id) => { const list = jobsOf(runs[id - 1]); return { total_count: list.length, jobs: list } }],
    [/^\/actions\/workflows\?/u, () => ({ workflows: world.workflows ?? [{ id: 1, name: "ci", path: ".github/workflows/ci.yml" }] })],
    [/^\/actions\/runs\?branch=main/u, () => ({ workflow_runs: runs.filter((run) => run.branch === "main").map(runBody).reverse() })],
    [/^\/git\/commits\/(\w+)$/u, (sha) => ({ sha, tree: { sha: commits.get(sha).tree }, parents: commits.get(sha).parents.map((parent) => ({ sha: parent })), committer: { date: iso(commits.get(sha).at) } })],
    [/^\/git\/ref\/heads\/(.+)$/u, (name) => refs.has(decodeURIComponent(name)) ? { ref: `refs/heads/${name}`, object: { sha: refs.get(decodeURIComponent(name)) } } : undefined],
    [/^\/git\/matching-refs\/heads\/desk-relay$/u, () => [...refs].filter(([name]) => name.startsWith("desk-relay")).map(([name, sha]) => ({ ref: `refs/heads/${name}`, object: { sha } }))],
  ]
  const writes = [
    [/^POST \/git\/refs$/u, ({ ref, sha }) => {
      const name = ref.replace("refs/heads/", "")
      if (refs.has(name)) return no(422, "Reference already exists")
      refs.set(name, sha)
      if (name.startsWith("desk-relay/") && !world.noPushRuns) start(sha, "push", name)
      return ok(201)
    }],
    [/^POST \/actions\/workflows\/(\d)\/dispatches$/u, ({ ref }, id) => {
      if (world.noDispatch) return no(422, "Workflow does not have 'workflow_dispatch' trigger")
      start(refs.get(ref), "workflow_dispatch", ref, Number(id))
      return ok(204)
    }],
    [/^PATCH \/git\/refs\/heads\/(.+)$/u, ({ sha }, name) => { refs.set(decodeURIComponent(name), sha); return ok(200) }],
    [/^DELETE \/git\/refs\/heads\/(.+)$/u, (_, name) => (refs.delete(name.split("/").map(decodeURIComponent).join("/")) ? ok(204) : no(422, "Reference does not exist"))],
    [/^POST \/merges$/u, ({ base, head, commit_message }) => {
      if (world.unmergeable?.has(head)) return no(404, "Head does not exist")
      const files = mergeFiles(refs.get(base), head)
      if (!files) return no(409, "Merge conflict")
      const sha = commit(files, [refs.get(base), head], commit_message)
      refs.set(base, sha)
      return ok(201, { sha, commit: { tree: { sha: commits.get(sha).tree } } })
    }],
    [/^PUT \/pulls\/(\d+)\/merge$/u, ({ sha }, number) => {
      world.race?.()
      const pull = pulls.get(Number(number))
      if (pull.state !== "open") return no(405, "Pull Request is not mergeable")
      if (pull.head !== sha) return no(409, "Head branch was modified")
      settle()
      const landed = commit(mergeFiles(refs.get("main"), sha), [refs.get("main")], `${pull.title} (#${number})`)
      refs.set("main", landed)
      start(landed, "push", "main")
      pull.state = "closed"
      world.landed.push({ number: pull.number, at: world.now })
      if (!tested.has(commits.get(landed).tree)) world.untested.push(pull.number)
      return ok(200, { merged: true, sha: landed })
    }],
    [/^PUT \/pulls\/(\d+)\/update-branch$/u, (_, number) => {
      const pull = pulls.get(Number(number))
      pull.head = commit(mergeFiles(pull.head, refs.get("main")), [pull.head, refs.get("main")], "update")
      start(pull.head, "pull_request", `work/${number}`)
      return ok(202)
    }],
    [/^POST \/actions\/runs\/(\d+)\/cancel$/u, (_, id) => { runs[id - 1].cancelled = true; return ok(202) }],
    [/^POST \/issues\/(\d+)\/comments$/u, ({ body }, number) => {
      const id = 1000 + world.comments.push(body)
      pulls.get(Number(number)).notes.push({ id, body, user: { login: "relay-bot" }, author_association: "MEMBER" })
      return ok(201, { id })
    }],
    [/^PATCH \/issues\/comments\/(\d+)$/u, ({ body }, id) => { for (const pull of pulls.values()) for (const item of pull.notes) if (item.id === Number(id)) item.body = body; return ok(200, { id: Number(id) }) }],
  ]
  const prefix = `/repos/${REPO}`
  world.connect = async () => ({
    login: "relay-bot",
    get: async (route, { etag } = {}) => {
      assert.ok(route.startsWith(prefix), route)
      const rest = route.slice(prefix.length)
      for (const [pattern, answer] of reads) {
        const match = pattern.exec(rest)
        const body = match && answer(...match.slice(1))
        if (!body) continue
        const tag = `"${hash(body)}"`
        return etag === tag ? { notModified: true } : { body: structuredClone(body), etag: tag, next: false }
      }
      throw Object.assign(new Error(`no answer for ${route}`), { status: 404 })
    },
    send: async (method, route, body) => {
      world.writes.push({ method, route, body })
      const asked = `${method} ${route.slice(prefix.length)}`
      for (const [pattern, answer] of writes) {
        const match = pattern.exec(asked)
        if (match) return world.refuse?.(asked, body) ?? answer(body, ...match.slice(1))
      }
      throw new Error(`no answer for ${asked}`)
    },
    quota: () => ({ remaining: 4000, limit: 5000, reset: world.now / 1000 + 3600, at: iso(world.now) }),
    calls: () => ({ total: 0, notModified: 0 }),
  })
  return Object.assign(world, { open, push, repush, pulls, refs, runs, commits, tested, settle, rerun: (run) => Object.assign(run, { at: world.now, conclusion: undefined, cancelled: false, tries: (run.tries ?? 1) + 1 }), branches: () => [...refs.keys()].filter((name) => name.startsWith("desk-relay")), merges: () => world.writes.filter(({ route, method }) => method === "PUT" && route.endsWith("/merge")).length })
}

/** A machine that polls: its own state file, the same GitHub. */
async function machine(world, relay = RELAY) {
  const dir = await mkTempRoot("desk-candidates-")
  const paths = { config: path.join(dir, "relays.json"), state: path.join(dir, "relays-state.json") }
  const drainFiles = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  writeFileSync(paths.config, JSON.stringify({ relays: [relay] }))
  writeFileSync(drainFiles.config, JSON.stringify({ drains: [] }))
  const poll = () => pollRelays({ paths, drainFiles, connect: world.connect, now: world.now })
  return Object.assign(poll, { file: paths.state, state: () => readRelayStates(paths.state)[relay.name], status: () => relayStatusLines(parseRelayConfig(JSON.stringify({ relays: [relay] }), "relays.json"), readRelayStates(paths.state), world.now)[0] })
}

const lineOf = (poll, number) => poll.state().prs[number].waitingOn[0]
/** Polls every minute, as the runtime does, until `minutes` have passed or `until` holds. */
async function run(world, polls, minutes, until = () => false) {
  for (const end = world.now + minutes * MIN; world.now <= end && !until(); world.now += MIN) {
    for (const poll of [polls].flat()) assert.deepEqual((await poll()).errors, [])
  }
}
const landed = (world) => world.landed.map(({ number }) => number)
const minutes = (world) => world.landed.map(({ at }) => (at - NOW) / MIN)

test("together: ten that wait behind a moved main all land in about one test run, in order and each tested", async () => {
  const world = fakeGithub()
  for (let number = 1; number <= 10; number++) world.open(number, { [`f${number}`]: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 60)
  assert.deepEqual(landed(world), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.ok(Math.max(...minutes(world)) <= 45, `the last landed after ${Math.max(...minutes(world))} minutes`)
  assert.deepEqual(world.untested, [])
})

test("together: two that pass apart and fail together can't both land", async () => {
  const world = fakeGithub({ passes: (files) => !(files.a === "new" && files.b === "new") })
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.open(3, { c: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 200)
  assert.deepEqual(landed(world), [1, 3])
  assert.deepEqual(world.untested, [])
  assert.match(lineOf(poll, 2), /^a push that fixes it.*failed twice.*ci job test finished failure/u)
  const before = world.runs.length
  await run(world, poll, 120)
  assert.equal(world.runs.length, before, "a change that is out of the line isn't tested again and again")

  world.repush(2, { b: "fixed" })
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1, 3, 2])
  assert.deepEqual(world.untested, [])
})

test("together: a workflow that doesn't run on the test branch's push is started there once", async () => {
  const world = fakeGithub()
  world.noPushRuns = true
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1, 2])
  assert.equal(world.runs.filter(({ kind }) => kind === "workflow_dispatch").length, 2)
  assert.deepEqual(world.untested, [])

  const stuck = fakeGithub()
  Object.assign(stuck, { noPushRuns: true, noDispatch: true })
  stuck.open(1, { a: "new" })
  stuck.push({ base: "1" })
  const other = await machine(stuck)
  await run(stuck, other, 5)
  assert.match(lineOf(other, 1), /ci to start, which the relay could not do \(add `workflow_dispatch:`, or a push to `desk-relay\/\*\*`, under `on:` in \.github\/workflows\/ci\.yml: GitHub answered HTTP 422/u)
  assert.equal(stuck.writes.filter(({ route }) => route.endsWith("/dispatches")).length, 1)

  const silent = fakeGithub()
  Object.assign(silent, { noPushRuns: true, refuse: (asked) => (asked.endsWith("/dispatches") ? { ok: false, status: 500, body: null } : undefined) })
  silent.open(1, { a: "new" })
  silent.push({ base: "1" })
  const quiet = await machine(silent)
  await run(silent, quiet, 5)
  assert.match(lineOf(quiet, 1), /GitHub answered HTTP 500\)/u)

  const unnamed = fakeGithub()
  Object.assign(unnamed, { noPushRuns: true, workflows: [] })
  unnamed.open(1, { a: "new" })
  unnamed.push({ base: "1" })
  const third = await machine(unnamed)
  await run(unnamed, third, 3)
  assert.match(lineOf(third, 1), /the repository has no workflow called ci/u)
})

test("together: two that break together only in another workflow they ran can't both land", async () => {
  const world = fakeGithub({ passes: (files, { workflow }) => !(workflow === 2 && files.a === "new" && files.b === "new") })
  world.workflows = [{ id: 1, name: "ci", path: ".github/workflows/ci.yml" }, { id: 2, name: "xray", path: ".github/workflows/xray.yml" }]
  for (const [number, name] of [[1, "a"], [2, "b"], [3, "c"]]) {
    world.open(number, { [name]: "new" })
    if (number < 3) world.runs.push({ ...world.runs.at(-1), id: world.runs.length + 1, workflow: 2 })
  }
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 200)
  assert.deepEqual(landed(world), [1, 3])
  assert.match(lineOf(poll, 2), /failed twice/u)
  assert.ok(world.runs.some(({ kind, workflow }) => kind === "workflow_dispatch" && workflow === 2))
  const third = world.writes.filter(({ body }) => /desk-relay\/\w+\/main\/3\//u.test(body?.ref ?? "") && body.sha === undefined)
  assert.deepEqual(third, [], "#3 never ran it, so its test branch needn't either")
})

test("together: two that conflict wait for each other, and the rest go on", async () => {
  const world = fakeGithub()
  world.open(1, { shared: "one" })
  world.open(2, { shared: "two" })
  world.open(3, { c: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await poll()
  assert.match(lineOf(poll, 2), /^#1 to land or leave the line: it conflicts/u)
  const merges = () => world.writes.filter(({ route }) => route.endsWith("/merges")).length
  await run(world, poll, 2)
  const before = merges()
  await run(world, poll, 10)
  assert.equal(merges(), before, "a known conflict isn't tried again each poll")
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1, 3])
  assert.match(lineOf(poll, 2), /^it has merge conflicts/u)
  assert.deepEqual(world.untested, [])
})

test("together: a bad change in the middle costs the ones behind it one more run, and the ones ahead nothing", async () => {
  const world = fakeGithub({ passes: (files) => files.f3 !== "bad" })
  for (let number = 1; number <= 6; number++) world.open(number, { [`f${number}`]: number === 3 ? "bad" : "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 90)
  assert.deepEqual(landed(world), [1, 2, 4, 5, 6])
  assert.ok(minutes(world)[1] <= 40)
  assert.ok(minutes(world)[4] <= 75, `the last landed after ${minutes(world)[4]} minutes`)
  assert.deepEqual(world.untested, [])
})

test("together: a job that fails early frees the ones behind it before the slowest job ends", async () => {
  const world = fakeGithub({ passes: (files) => files.f1 !== "bad" })
  world.early = (run) => run.branch.startsWith("desk-relay/") && world.commits.get(run.sha).files.f1 === "bad"
  world.open(1, { f1: "bad" })
  world.open(2, { f2: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 60, () => world.landed.length > 0)
  assert.deepEqual(landed(world), [2])
  assert.ok(minutes(world)[0] <= 45, `landed after ${minutes(world)[0]} minutes`)
})

test("together: main moving during the tests means they are made again on the new main", async () => {
  const world = fakeGithub({ passes: (files) => !(files.base === "2" && files.a === "new") })
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 10)
  world.push({ base: "2" })
  await run(world, poll, 150)
  assert.deepEqual(landed(world), [2], "#1 passed on the old main only")
  assert.deepEqual(world.untested, [])
})

test("together: a push to main just before the merge stops it", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 29)
  const connect = world.connect
  let moved = false
  world.connect = async () => {
    const api = await connect()
    return { ...api, get: async (route, options) => {
      // The last reads before the merge are the pull request and then main's tip.
      if (!moved && route.endsWith("/pulls/1") && world.now >= NOW + CI_MS) {
        const answer = await api.get(route, options)
        if (world.writes.length && poll.state().candidates && Object.values(poll.state().candidates).length) {
          moved = true
          world.push({ base: "2" })
        }
        return answer
      }
      return api.get(route, options)
    } }
  }
  await run(world, poll, 60)
  assert.ok(moved)
  assert.deepEqual(landed(world), [1])
  assert.deepEqual(world.untested, [])
})

test("together: when a push beats the merge by a moment, the relay says so and builds on what is there", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  world.race = () => { world.race = null; world.push({ base: "2" }) }
  await run(world, poll, 100)
  assert.deepEqual(world.untested, [1])
  assert.ok(poll.state().history.some(({ event, number }) => event === "landed-untested" && number === 1))
  assert.deepEqual(landed(world), [1, 2], "#2 is tested on what really landed")
})

test("together: two machines share one line, and a third that arrives late joins it", async () => {
  const world = fakeGithub({ passes: (files) => files.f2 !== "bad" })
  for (let number = 1; number <= 5; number++) world.open(number, { [`f${number}`]: number === 2 ? "bad" : "new" })
  world.push({ base: "1" })
  const [first, second, third] = [await machine(world), await machine(world), await machine(world)]
  const both = async () => {
    const answers = await Promise.all([first(), second()])
    // The slower of two that merge the same one is told it's closed, and nothing else may go wrong.
    return { errors: answers.flatMap(({ errors }) => errors).filter(({ error }) => !/^#\d+: .*not mergeable/u.test(error)) }
  }
  await run(world, both, 20)
  const names = world.branches()
  assert.equal(names.length, 5, "one test branch each, whoever made it")
  await third()
  assert.deepEqual(world.branches(), names)
  await run(world, both, 70)
  assert.deepEqual([...landed(world)].sort(), [1, 3, 4, 5])
  assert.deepEqual(world.untested, [])
})

test("together: machines that start different lines agree on the one that began first", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  const [first, second] = [await machine(world), await machine(world)]
  world.pulls.get(1).labels = []
  await first()
  world.pulls.get(1).labels = [LABEL]
  world.now += MIN
  await second()
  await run(world, [first, second], 45)
  assert.deepEqual(landed(world), [2, 1], "#2 was being tested already, so #1 goes behind it")
  assert.deepEqual(world.untested, [])
})

test("together: one that holds the newest main and is green lands at once, unless another is being tested", async () => {
  const world = fakeGithub()
  world.push({ base: "1" })
  world.now += CI_MS
  world.open(1, { a: "new" })
  const poll = await machine(world)
  await poll()
  assert.deepEqual(landed(world), [1])
  assert.deepEqual(world.branches(), [], "it needed no test branch")
  assert.match(world.comments.at(-1), /on the head finished green and the head contained main/u)
})

test("together: a red main gets only its fix tested, and the line goes on as soon as the fix lands", async () => {
  const world = fakeGithub({ passes: (files) => files.base !== "broken" })
  world.open(1, { a: "new" })
  world.open(3, { base: "fixed" }, { title: "Fixes main: put the base back", from: world.push({ base: "broken" }) })
  world.now += CI_MS
  const poll = await machine(world)
  await poll()
  assert.match(lineOf(poll, 1), /^main's ci failed; waiting for a repair/u)
  // Its own head is green and holds main, so it is the repair and lands at once. #1 needn't wait for main's own run of the same files.
  assert.deepEqual(landed(world), [3])
  await run(world, poll, 40)
  assert.deepEqual(landed(world), [3, 1])
  assert.deepEqual(world.untested, [])
})

test("together: a chance failure on main after a tested merge doesn't stop the line", async () => {
  let unlucky = false
  const world = fakeGithub({ passes: (_, { branch }) => !(unlucky && branch === "main") })
  world.open(1, { a: "new" })
  const poll = await machine(world)
  await poll()
  assert.deepEqual(landed(world), [1])
  unlucky = true
  world.now += CI_MS
  world.settle()
  assert.equal(world.runs.findLast(({ branch }) => branch === "main").conclusion, "failure")
  world.open(2, { b: "new" }, { from: [...world.commits.keys()][0] })
  await run(world, poll, 40)
  assert.deepEqual(landed(world), [1, 2])
  assert.deepEqual(world.untested, [])
})

test("together: a chance failure gets one more try without anybody asking", async () => {
  let failures = 1
  const world = fakeGithub({ passes: (_, { branch }) => !branch.startsWith("desk-relay/") || failures-- <= 0 })
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 70)
  assert.deepEqual(landed(world), [1])
})

test("together: running the failed checks of a change that is out again brings it back", async () => {
  let bad = true
  const world = fakeGithub({ passes: (_, { branch }) => !(bad && branch.startsWith("desk-relay/")) })
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 70)
  assert.deepEqual(landed(world), [])
  bad = false
  world.rerun(world.runs.findLast(({ branch }) => branch.startsWith("desk-relay/")))
  await run(world, poll, 70)
  assert.deepEqual(landed(world), [1])
  assert.deepEqual(world.untested, [])
})

test("together: checks that never answer count as a failure after an hour, so the rest go on", async () => {
  const world = fakeGithub()
  const stuck = new Set()
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.slow = (branch) => { if (branch.includes("/main/1/")) stuck.add(branch); return branch.includes("/main/1/") ? Infinity : CI_MS }
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 110)
  assert.deepEqual(landed(world), [2])
  await run(world, poll, 80)
  assert.equal(stuck.size, 2)
  assert.match(lineOf(poll, 1), /no answer from ci within 60 minutes/u)
})

test("together: a push to a change just before it lands means the new head is tested, not the old one landed", async () => {
  const world = fakeGithub({ passes: (files) => files.a !== "bad" })
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 29)
  world.repush(1, { a: "bad" })
  await run(world, poll, 90)
  assert.deepEqual(landed(world), [])
  world.repush(1, { a: "good" })
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1])
  assert.deepEqual(world.untested, [])
})

test("together: a hold, a lost label or a draft stops a change that already passed", async () => {
  for (const stop of [(pull) => pull.notes.unshift({ id: 1, author_association: "OWNER", body: "Waiting on a decision" }), (pull) => { pull.labels = [] }, (pull) => { pull.draft = true }]) {
    const world = fakeGithub()
    world.open(1, { a: "new" })
    world.open(2, { b: "new" })
    world.push({ base: "1" })
    const poll = await machine(world)
    await run(world, poll, 28)
    stop(world.pulls.get(1))
    await run(world, poll, 45)
    assert.deepEqual(landed(world), [2])
    assert.deepEqual(world.untested, [])
  }
})

test("together: a head that failed on an older main is brought up to date once, and never again and again", async () => {
  const world = fakeGithub({ passes: (files) => files.b !== "bad" })
  world.open(1, { a: "new" }, { green: false })
  world.open(2, { b: "bad" }, { green: false })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 100)
  assert.deepEqual(landed(world), [1])
  const updates = () => world.writes.filter(({ route }) => route.endsWith("/pulls/2/update-branch")).length
  assert.equal(updates(), 1)
  world.push({ base: "2" })
  await run(world, [poll, await machine(world)], 60)
  assert.equal(updates(), 1, "not by this machine nor by one that never saw the first")
})

test("together: one that GitHub can't merge at all doesn't hold up the rest", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  world.unmergeable = new Set([world.pulls.get(1).head])
  const poll = await machine(world)
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [2])
  assert.match(lineOf(poll, 1), /^a branch GitHub can merge here \(Head does not exist\)/u)
})

test("together: no more than the limit are tested at once, and the rest say so", async () => {
  const world = fakeGithub()
  for (let number = 1; number <= 3; number++) world.open(number, { [`f${number}`]: "new" })
  world.push({ base: "1" })
  const poll = await machine(world, { ...RELAY, strict: { ...RELAY.strict, testTogether: 2 } })
  await poll()
  assert.equal(world.branches().length, 2)
  assert.match(lineOf(poll, 3), /^a free place: 2 are being tested at once$/u)
  assert.match(lineOf(poll, 2), /^its checks on main with #1 \(\[its test branch\]/u)
  assert.match(poll.status(), /#3 waiting on a free place/u)
})

test("together: branches nobody needs are deleted and their checks stopped; the scratch branch never outlives its poll", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await poll()
  assert.equal(world.branches().filter((name) => name.startsWith("desk-relay-build/")).length, 0)
  world.refs.set("desk-relay-build/left-behind", world.refs.get("main"))
  world.refs.set("desk-relay-build/also-left", world.refs.get("main"))
  const old = world.runs.filter(({ branch }) => branch.startsWith("desk-relay/"))
  world.repush(1, { a: "newer" })
  await run(world, poll, 4)
  assert.ok(old.every(({ cancelled }) => cancelled), "what was built on the old head goes with it")
  await run(world, poll, 60)
  assert.deepEqual(landed(world).sort(), [1, 2])
  await run(world, poll, 15)
  assert.deepEqual(world.branches(), [])
  assert.ok(world.writes.every(({ body }) => !/#\d/u.test(body?.commit_message?.startsWith("Test ") ? body.commit_message : "")), "a pushed #number would write on that pull request")
})

test("together: a line that can't be laid out keeps its branches, and says why", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await poll()
  world.open(2, { b: "new" })
  world.refuse = (asked) => (asked === "POST /git/refs" ? no(403, "Resource not accessible") : undefined)
  for (let i = 0; i < 15; i++) {
    world.now += MIN
    assert.match((await poll()).errors[0].error, /can create branches, then try again: GitHub answered HTTP 403 \(Resource not accessible\)/u)
  }
  assert.equal(world.branches().length, 1)
})

/** Lets a case change what one read answers. */
const onRead = (world, get) => {
  const { connect } = world
  world.connect = async () => {
    const api = await connect()
    return { ...api, get: (route, options) => get(api, route, options) }
  }
}
const WORKFLOWS = [{ id: 1, name: "ci", path: ".github/workflows/ci.yml" }, { id: 2, name: "xray", path: ".github/workflows/xray.yml" }]
const alsoRan = (world, kind = "pull_request") => world.runs.push({ ...world.runs.at(-1), id: world.runs.length + 1, workflow: 2, kind })

test("together: main moving between two reads of one look never lands a head tested on the old main", async () => {
  const world = fakeGithub({ passes: (files) => !(files.a === "new" && files.base === "2") })
  world.open(1, { a: "new" })
  const poll = await machine(world)
  let moved = false
  onRead(world, async (api, route, options) => {
    const answer = await api.get(route, options)
    if (!moved && route.includes("/compare/main...")) {
      moved = true
      world.push({ base: "2" })
    }
    return answer
  })
  await run(world, poll, 90)
  assert.ok(moved)
  assert.deepEqual(landed(world), [])
})

test("together: another workflow the pull request ran counts only when it passed on the test branch", async () => {
  for (const conclusion of ["cancelled", "action_required", "startup_failure"]) {
    const world = fakeGithub()
    world.workflows = WORKFLOWS
    world.open(1, { a: "new" })
    alsoRan(world)
    world.push({ base: "1" })
    onRead(world, async (api, route, options) => {
      const answer = await api.get(route, options)
      const list = answer.body?.workflow_runs?.filter((item) => item.workflow_id === 2 && item.head_branch.startsWith("desk-relay/")) ?? []
      for (const item of list) Object.assign(item, { status: "completed", conclusion })
      return answer
    })
    const poll = await machine(world)
    await run(world, poll, 100)
    assert.deepEqual(landed(world), [], conclusion)
  }
})

test("together: a workflow somebody also started by hand on the pull request still has to pass on the test branch", async () => {
  const world = fakeGithub({ passes: (files, { workflow }) => !(workflow === 2 && files.a === "new" && files.b === "new") })
  world.workflows = WORKFLOWS
  for (const [number, name] of [[1, "a"], [2, "b"]]) {
    world.open(number, { [name]: "new" })
    alsoRan(world)
    alsoRan(world, "workflow_dispatch")
  }
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 150)
  assert.deepEqual(landed(world), [1])
})

test("together: one read GitHub didn't answer doesn't cost anybody their place or their tests", async () => {
  const world = fakeGithub()
  for (let number = 1; number <= 5; number++) world.open(number, { [`f${number}`]: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 8)
  const before = world.branches()
  let failed = 0
  onRead(world, (api, route, options) => {
    if (failed < 2 && route.endsWith("/pulls/1")) {
      failed += 1
      throw Object.assign(new Error("Bad gateway"), { status: 502 })
    }
    return api.get(route, options)
  })
  for (let i = 0; i < 5; i++, world.now += MIN) await poll()
  assert.equal(failed, 2)
  assert.deepEqual(world.branches(), before)
  await run(world, poll, 30)
  assert.deepEqual(landed(world), [1, 2, 3, 4, 5])
  assert.deepEqual(world.untested, [])
})

test("together: one that GitHub won't answer for keeps its place a quarter of an hour, then the rest go on without it", async () => {
  const world = fakeGithub()
  for (let number = 1; number <= 3; number++) world.open(number, { [`f${number}`]: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 8)
  let silent = true
  onRead(world, (api, route, options) => {
    if (silent && route.endsWith("/pulls/1")) throw Object.assign(new Error("Bad gateway"), { status: 502 })
    return api.get(route, options)
  })
  const before = world.branches()
  for (let i = 0; i < 12; i++, world.now += MIN) await poll()
  assert.deepEqual(world.branches(), before, "nobody is tested again yet")
  for (let i = 0; i < 58; i++, world.now += MIN) await poll()
  assert.deepEqual(landed(world), [2, 3])
  silent = false
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [2, 3, 1])
  assert.deepEqual(world.untested, [])
})

test("together: a scratch branch left at main's own commit is deleted without stopping main's checks", async () => {
  const world = fakeGithub()
  world.push({ base: "1" })
  const own = world.runs.at(-1)
  own.took = 60 * MIN
  world.open(1, { a: "new" })
  world.refs.set("desk-relay-build/left-behind", world.refs.get("main"))
  const poll = await machine(world)
  await run(world, poll, 15)
  assert.ok(!world.branches().includes("desk-relay-build/left-behind"))
  assert.ok(!own.cancelled)
})

test("together: a line that waits costs few counted reads, and changes that are out cost none", async () => {
  const counted = async (world, poll, minutes) => {
    let total = 0
    onRead(world, async (api, route, options) => {
      const answer = await api.get(route, options)
      if (!answer.notModified) total += 1
      return answer
    })
    await run(world, poll, minutes)
    return total
  }
  const busy = fakeGithub()
  for (let number = 1; number <= 10; number++) busy.open(number, { [`f${number}`]: "new" })
  busy.push({ base: "1" })
  busy.slow = () => 50 * MIN
  const first = await machine(busy)
  await run(busy, first, 2)
  const waiting = await counted(busy, first, 40)
  assert.ok(waiting <= 130, `${waiting} counted reads in 40 minutes of ten being tested`)

  const out = fakeGithub({ passes: (_, { branch }) => !branch.startsWith("desk-relay/") })
  for (let number = 1; number <= 5; number++) out.open(number, { [`f${number}`]: "new" })
  out.push({ base: "1" })
  const second = await machine(out)
  out.slow = () => MIN
  await run(out, second, 40)
  const idle = await counted(out, second, 40)
  assert.ok(idle <= 5, `${idle} counted reads in 40 minutes with everybody out`)
})

test("together: a job that ran on the pull request but is skipped on the test branch proves nothing", async () => {
  for (const workflow of [1, 2]) {
    const world = fakeGithub()
    world.workflows = WORKFLOWS
    world.open(1, { a: "new" })
    alsoRan(world)
    world.push({ base: "1" })
    world.jobOf = (run) => (run.workflow ?? 1) === workflow && run.branch.startsWith("desk-relay/") && world.now - run.at >= CI_MS ? { status: "completed", conclusion: "skipped" } : undefined
    const poll = await machine(world, { ...RELAY, skippedPasses: true })
    await run(world, poll, 100)
    assert.deepEqual(landed(world), [])
    assert.match(lineOf(poll, 1), /ran on the pull request but was skipped on the test branch/u)
  }
})

test("together: another workflow that failed only in an advisory job passes, as it does on the pull request", async () => {
  const world = fakeGithub({ passes: (_, { workflow }) => workflow !== 2 })
  world.workflows = WORKFLOWS
  world.open(1, { a: "new" })
  alsoRan(world)
  world.runs.at(-1).conclusion = undefined
  world.push({ base: "1" })
  const poll = await machine(world, { ...RELAY, strict: { ...RELAY.strict, advisoryJobs: ["xray"] } })
  await run(world, poll, 40)
  assert.deepEqual(landed(world), [1])
})

test("together: a check that turns red after its branch passed ends that turn, so the ones behind go on", async () => {
  const world = fakeGithub()
  for (let number = 1; number <= 4; number++) world.open(number, { [`f${number}`]: "new" })
  world.push({ base: "1" })
  world.slow = (branch) => (branch.includes("/main/1/") ? 50 * MIN : CI_MS)
  const poll = await machine(world)
  await run(world, poll, 38)
  const turned = world.runs.find(({ branch }) => branch.includes("/main/2/")).sha
  onRead(world, (api, route, options) => (route.includes(`/commits/${turned}/status`) ? { body: { total_count: 1, statuses: [{ context: "coverage", state: "failure" }] }, etag: "late", next: false } : api.get(route, options)))
  await run(world, poll, 120)
  assert.deepEqual([...landed(world)].sort(), [1, 2, 3, 4], "#2 gets its second try and the others don't wait for it")
  assert.deepEqual(world.untested, [])
})

test("together: on a red main, a fix that doesn't work is out after two tries, and the one that does lands", async () => {
  for (const step of [MIN / 2, 5 * MIN]) {
    const world = fakeGithub({ passes: (files) => files.base !== "broken" })
    world.push({ base: "broken" })
    world.now += CI_MS
    world.open(1, { z: "1" }, { title: "Fixes main: one" })
    world.open(2, { base: "fixed" }, { title: "Fixes main: two" })
    for (let number = 3; number <= 5; number++) world.open(number, { [`f${number}`]: "new" }, { green: false })
    world.push({ q: "1" })
    world.now += CI_MS
    const poll = await machine(world)
    for (const end = world.now + 240 * MIN; world.now <= end; world.now += step) assert.deepEqual((await poll()).errors, [])
    assert.ok(landed(world).includes(2), `polled every ${step / MIN} minutes`)
    const tests = world.runs.filter(({ branch }) => branch.includes("/main/1/")).length
    assert.ok(tests <= 3, `${tests} tests of the one that doesn't work`)
    assert.deepEqual(world.untested, [])
  }
})

test("together: one refused merge is tried again in place, and costs nobody another test", async () => {
  for (const status of [405, 502]) {
    const world = fakeGithub()
    for (let number = 1; number <= 5; number++) world.open(number, { [`f${number}`]: "new" })
    world.push({ base: "1" })
    let once = true
    world.refuse = (asked) => {
      if (!once || !asked.startsWith("PUT /pulls/2/merge")) return undefined
      once = false
      return no(status, "Try the merge again.")
    }
    const poll = await machine(world)
    for (const end = world.now + 50 * MIN; world.now <= end; world.now += MIN) await poll()
    assert.deepEqual(landed(world), [1, 2, 3, 4, 5])
    assert.equal(world.runs.filter(({ branch }) => branch.startsWith("desk-relay/")).length, 5)
    assert.equal(world.writes.filter(({ route }) => route.endsWith("/update-branch")).length, 0)
  }
})

test("together: one that GitHub always refuses leaves the line", async () => {
  const world = fakeGithub()
  for (let number = 1; number <= 4; number++) world.open(number, { [`f${number}`]: "new" })
  world.push({ base: "1" })
  world.refuse = (asked) => (asked.startsWith("PUT /pulls/1/merge") ? no(405, "A rule stops this") : undefined)
  const poll = await machine(world)
  for (const end = world.now + 100 * MIN; world.now <= end; world.now += MIN) await poll()
  assert.deepEqual(landed(world), [2, 3, 4])
  world.pulls.get(1).notes.unshift({ id: 1, author_association: "OWNER", body: "Waiting on a decision" })
  const before = world.merges()
  for (const end = world.now + 100 * MIN; world.now <= end; world.now += MIN) await poll()
  assert.equal(world.merges(), before, "a hold stops the retries too")
})

test("together: long checks, and a long wait for a machine, don't undo the line", async () => {
  const slow = fakeGithub()
  const queued = fakeGithub()
  queued.jobOf = (run) => (run.branch.startsWith("desk-relay/") && queued.now - run.at < 80 * MIN ? { status: "queued", conclusion: null } : undefined)
  for (const world of [slow, queued]) {
    for (let number = 1; number <= 6; number++) {
      world.open(number, { [`f${number}`]: "new" })
      if (world === slow) Object.assign(world.runs.at(-1), { at: NOW - 100 * MIN, took: 100 * MIN })
    }
    world.push({ base: "1" })
    world.slow = () => 100 * MIN
    const poll = await machine(world)
    await run(world, poll, 110)
    assert.deepEqual(landed(world), [1, 2, 3, 4, 5, 6])
    assert.equal(world.runs.filter(({ branch }) => branch.startsWith("desk-relay/")).length, 6)
  }
})

test("together: relays with different labels leave each other's branches alone", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.open(2, { b: "new" }, { labels: ["other"] })
  world.push({ base: "1" })
  onRead(world, (api, route, options) => (route.includes("labels=other") ? { body: [...world.pulls.values()].filter((pull) => pull.state === "open" && pull.labels.includes("other")).map(({ number }) => ({ number, pull_request: {} })), etag: String(world.now), next: false } : api.get(route, options)))
  await run(world, [await machine(world), await machine(world, { ...RELAY, name: "second", label: "other" })], 70)
  assert.deepEqual([...landed(world)].sort(), [1, 2])
  assert.deepEqual(world.untested, [])
})

test("together: a skipped matrix or called workflow, an unfilled name and a later skipped run all count as not tested", async () => {
  const onBranch = (run) => run.branch.startsWith("desk-relay/")
  const passed = (name) => ({ name, status: "completed", conclusion: "success" })
  const skipped = { name: "xray", status: "completed", conclusion: "skipped" }
  const cases = {
    matrix: (run) => (onBranch(run) ? skipped : passed("xray (14)")),
    called: (run) => (onBranch(run) ? skipped : passed("xray / scan")),
    unfilled: (run) => (onBranch(run) ? { ...skipped, name: "Scan (${{ matrix.os }})" } : passed("Scan (mac)")),
    "called from a matrix": (run) => (onBranch(run) ? { ...skipped, name: "Scan (${{ matrix.os }})" } : passed("Scan (mac) / run")),
    "second run": (run) => (onBranch(run) || run.second ? skipped : passed("xray")),
  }
  for (const [name, jobOf] of Object.entries(cases)) {
    const world = fakeGithub()
    world.workflows = WORKFLOWS
    world.open(1, { a: "new" })
    alsoRan(world)
    if (name === "second run") {
      alsoRan(world)
      world.runs.at(-1).second = true
    }
    world.push({ base: "1" })
    world.jobOf = (run) => (run.workflow === 2 ? jobOf(run) : undefined)
    const poll = await machine(world, { ...RELAY, skippedPasses: true })
    await run(world, poll, 100)
    assert.deepEqual(landed(world), [], name)
  }
})

test("together: a job that both the pull request and the test branch skip keeps nobody out, whatever it's called", async () => {
  for (const name of ["${{ matrix.target }}", "te${{ matrix.t }}", "deploy", "deploy (${{ matrix.t }})"]) {
    const world = fakeGithub()
    world.open(1, { a: "new" })
    world.open(2, { b: "new" })
    world.push({ base: "1" })
    world.extraJobs = (run) => [{ id: run.id + 1000, name, started_at: null, status: "completed", conclusion: "skipped" }]
    const poll = await machine(world, { ...RELAY, skippedPasses: true })
    await run(world, poll, 45)
    assert.deepEqual(landed(world), [1, 2], name)
    assert.deepEqual(world.untested, [])
  }
})

test("together: a skipped job the base added keeps nobody out while the jobs that passed still run", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  world.extraJobs = (run) => (run.branch.startsWith("desk-relay/") ? [{ id: run.id + 1000, name: "te${{ matrix.t }}", started_at: null, status: "completed", conclusion: "skipped" }] : [])
  const poll = await machine(world, { ...RELAY, skippedPasses: true })
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1])
})

test("together: a job the base renamed counts under its new name", async () => {
  const world = fakeGithub()
  world.workflows = WORKFLOWS
  world.open(1, { a: "new" })
  alsoRan(world)
  world.push({ base: "1" })
  world.jobOf = (run) => (run.workflow === 2 && run.branch.startsWith("desk-relay/") ? { name: "renamed (2)", status: "completed", conclusion: "success" } : undefined)
  const poll = await machine(world)
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1], "a job a change renamed without touching the workflow's file is fine")
})

test("together: a job that a change ahead split into others doesn't keep the ones behind out", async () => {
  const world = fakeGithub()
  world.open(1, { "ci.yml": "split" })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  world.jobOf = (run) => (world.commits.get(run.sha).files["ci.yml"] === "split" && world.now - run.at >= CI_MS ? { name: "test (1)", status: "completed", conclusion: "success" } : undefined)
  const poll = await machine(world, { ...RELAY, requiredChecks: ["test*"] })
  await run(world, poll, 45)
  assert.deepEqual(landed(world), [1, 2])
  assert.deepEqual(world.untested, [])
})

test("together: machines that disagree about a chance failure on main still give a bad change only two tries", async () => {
  const world = fakeGithub({ passes: (files, { branch }) => files.b !== "bad" && !(branch === "main" && files.a === "new") })
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const [first, second] = [await machine(world), await machine(world)]
  await run(world, first, 70)
  assert.deepEqual(landed(world), [1])
  world.open(2, { b: "bad" }, { from: [...world.commits.keys()][0] })
  await run(world, [first, second], 240)
  assert.deepEqual(landed(world), [1])
  const tests = world.runs.filter(({ branch }) => branch.includes("/main/2/")).length
  assert.equal(tests, 2)
})

test("together: one that GitHub always refuses doesn't hold up a line that is looked at every few hours", async () => {
  for (const step of [60 * MIN, 240 * MIN]) {
    const world = fakeGithub()
    for (let number = 1; number <= 4; number++) world.open(number, { [`f${number}`]: "new" })
    world.push({ base: "1" })
    world.refuse = (asked) => (asked.startsWith("PUT /pulls/1/merge") ? no(405, "A rule stops this") : undefined)
    const poll = await machine(world)
    for (let i = 0; i < 9; i++, world.now += step) await poll()
    assert.deepEqual(landed(world), [2, 3, 4], `looked at every ${step / MIN} minutes`)
    assert.deepEqual(world.untested, [])
  }
})

test("together: one that GitHub refused for a while lands later, however many keep arriving", async () => {
  const world = fakeGithub()
  world.open(1, { f1: "new" })
  world.open(2, { f2: "new" })
  const root = [...world.commits.keys()][0]
  world.push({ base: "1" })
  const opens = world.now + 60 * MIN
  world.refuse = (asked) => (world.now < opens && asked.startsWith("PUT /pulls/1/merge") ? no(405, "A rule stops this") : undefined)
  const poll = await machine(world)
  for (let number = 3; number <= 20; number++) {
    world.open(number, { [`f${number}`]: "new" }, { from: root })
    for (let i = 0; i < 20; i++, world.now += MIN) await poll()
  }
  assert.ok(landed(world).includes(1))
  assert.ok(world.landed.find(({ number }) => number === 1).at - NOW <= 180 * MIN)
  const tests = world.runs.filter(({ branch }) => branch.includes("/main/1/")).length
  assert.ok(tests <= 4, `${tests} tests`)
  assert.deepEqual(world.untested, [])
})

test("together: a machine that stopped trying a refused change leaves another machine's tests of it alone", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  let refusing = true
  world.refuse = (asked) => (refusing && asked.startsWith("PUT /pulls/1/merge") ? no(405, "A rule stops this") : undefined)
  const first = await machine(world)
  for (const end = world.now + 300 * MIN; world.now <= end; world.now += MIN) await first()
  refusing = false
  const before = world.runs.length
  const second = await machine(world)
  await run(world, [first, second], 45)
  assert.deepEqual(landed(world), [1])
  assert.ok(world.runs.length - before <= 2)
})

test("together: one built on another is tested again when landing the first changes what GitHub would merge", async () => {
  for (const [second, expected] of [["0", [1, 2]], ["two", [1]]]) {
    const world = fakeGithub()
    world.open(1, { base: "one" })
    // #2 holds #1's commits. Once #1 has landed as one new commit, GitHub no longer knows that, and merges #2 differently or not at all.
    world.open(2, { base: second, b: "new" }, { from: world.pulls.get(1).head })
    world.push({ other: "1" })
    const poll = await machine(world)
    await run(world, poll, 33)
    assert.deepEqual(landed(world), [1])
    await run(world, poll, 40)
    assert.deepEqual(landed(world), expected)
    assert.deepEqual(world.untested, [])
    if (expected.length === 1) assert.match(lineOf(poll, 2), /merge conflicts/u)
  }
})

test("together: each thing GitHub won't let the relay do is named, and the poll goes on", async () => {
  const failing = { ok: false, status: 500, body: null }
  const cases = [
    [/^PATCH \/git\/refs/u, /can move its scratch branch, then try again: GitHub answered HTTP 500$/u, 40],
    [/^POST \/merges/u, /can merge branches, then try again: GitHub answered HTTP 500$/u, 1],
    [/^DELETE \/git\/refs\/heads\/desk-relay\//u, /can delete its test branches, then try again: GitHub answered HTTP 500$/u, 50],
  ]
  for (const [refused, said, wait] of cases) {
    const world = fakeGithub()
    for (let number = 1; number <= 3; number++) world.open(number, { [`f${number}`]: "new" })
    world.push({ base: "1" })
    world.refuse = (asked) => (refused.test(asked) ? failing : undefined)
    const poll = await machine(world)
    const errors = []
    for (let i = 0; i < wait; i++, world.now += MIN) errors.push(...(await poll()).errors.map(({ error }) => error))
    assert.ok(errors.some((error) => said.test(error)), `${refused}: ${errors[0]}`)
    assert.deepEqual(world.untested, [])
  }

  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  world.refuse = (asked, body) => (asked === "POST /git/refs" && body.ref.startsWith("refs/heads/desk-relay/") ? no(403, "Not here") : undefined)
  const poll = await machine(world)
  assert.match((await poll()).errors[0].error, /can create branches, then try again: GitHub answered HTTP 403 \(Not here\)/u)
  world.now += 4 * MIN
  world.refuse = (asked) => (asked === "POST /merges" ? { ok: false, status: 404, body: null } : undefined)
  await poll()
  assert.match(lineOf(poll, 1), /^a branch GitHub can merge here \(HTTP 404\)/u)
  world.now += 4 * MIN
  world.refuse = (asked) => (asked === "POST /merges" ? no(409, "Merge conflict") : undefined)
  await poll()
  assert.match(lineOf(poll, 1), /^a push that brings in main: the two conflict/u)
  // A day later the pair is tried again, in case GitHub was wrong.
  world.refuse = undefined
  world.now += 25 * 60 * MIN
  await run(world, poll, 35)
  assert.deepEqual(landed(world), [1])
})

test("together: two lines begun in the same moment go by the lower number", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" }, { labels: [] })
  world.open(2, { b: "new" })
  world.push({ base: "1" })
  const [first, second] = [await machine(world), await machine(world)]
  await first()
  world.pulls.get(1).labels = [LABEL]
  world.pulls.get(2).labels = []
  await second()
  world.pulls.get(2).labels = [LABEL]
  await run(world, [first, second], 45)
  assert.deepEqual(landed(world), [1, 2])
  assert.deepEqual(world.untested, [])
})

test("together: checks run again on a branch that passed hold its landing until they end", async () => {
  for (const workflow of [1, 2]) {
    const world = fakeGithub()
    world.workflows = WORKFLOWS
    world.open(1, { a: "new" })
    world.open(2, { b: "new" })
    alsoRan(world)
    world.push({ base: "1" })
    world.slow = (branch) => (branch.includes("/main/1/") ? 50 * MIN : CI_MS)
    const poll = await machine(world)
    await run(world, poll, 44)
    const again = world.rerun(world.runs.find((item) => item.branch.includes("/main/2/") && (item.workflow ?? 1) === workflow))
    await run(world, poll, 12)
    assert.deepEqual(landed(world), [1])
    await run(world, poll, 40)
    assert.deepEqual(landed(world), [1, 2])
    assert.ok(world.landed[1].at >= again.at + CI_MS)
  }
})

test("together: a status nobody finishes counts as no answer, and one that arrives late is enough", async () => {
  for (const arrives of [true, false]) {
    const world = fakeGithub()
    world.open(1, { a: "new" })
    world.push({ base: "1" })
    onRead(world, (api, route, options) => {
      const sha = /\/commits\/(\w+)\/status/u.exec(route)?.[1]
      const tests = sha && world.runs.some((item) => item.sha === sha && item.branch.startsWith("desk-relay/"))
      const state = arrives && world.now - NOW > 45 * MIN ? "success" : "pending"
      return tests ? { body: { total_count: 1, statuses: [{ context: "coverage", state }] }, etag: state, next: false } : api.get(route, options)
    })
    const poll = await machine(world)
    await run(world, poll, arrives ? 60 : 220)
    assert.deepEqual(landed(world), arrives ? [1] : [])
    if (!arrives) assert.match(lineOf(poll, 1), /no answer from its checks within 60 minutes/u)
  }
})

test("together: main moving, or the change itself, at the last look stops the merge", async () => {
  const atLanding = async (change) => {
    const world = fakeGithub()
    world.open(1, { a: "new" })
    world.push({ base: "1" })
    const poll = await machine(world)
    await run(world, poll, 29)
    let tips = 0
    let done = false
    onRead(world, async (api, route, options) => {
      if (route.endsWith("/git/ref/heads/main")) tips += 1
      if (!done && world.now >= NOW + CI_MS) done = change(world, route, tips) ?? false
      return api.get(route, options)
    })
    for (let i = 0; i < 4; i++, world.now += MIN) {
      tips = 0
      await poll()
    }
    assert.ok(done)
    return { world, poll }
  }
  const moved = await atLanding((world, route, tips) => {
    if (tips < 2) return false
    world.push({ base: "2" })
    return true
  })
  assert.deepEqual(landed(moved.world), [])
  await run(moved.world, moved.poll, 40)
  assert.deepEqual(landed(moved.world), [1])
  assert.deepEqual(moved.world.untested, [])

  const closed = await atLanding((world, route) => {
    if (!route.endsWith("/pulls/1")) return false
    world.pulls.get(1).state = "closed"
    return true
  })
  assert.equal(closed.world.merges(), 0)
})

test("together: what changes after the line is laid out still stops the landing", async () => {
  const cases = {
    closed: (world) => { world.pulls.get(1).state = "closed" },
    pushed: (world) => {
      world.repush(1, { a: "bad" })
      world.runs.at(-1).conclusion = "failure"
    },
    "base moved": (world) => world.push({ base: "2" }),
  }
  for (const [name, change] of Object.entries(cases)) for (const own of [true, false]) {
    const world = fakeGithub({ passes: (files) => files.a !== "bad" && !(files.a === "new" && files.base === "2") })
    if (own) {
      world.push({ base: "1" })
      world.now += CI_MS
    }
    world.open(1, { a: "new" })
    if (!own) world.push({ base: "1" })
    const poll = await machine(world)
    if (!own) await run(world, poll, 29)
    let laidOut = false
    let done = false
    onRead(world, (api, route, options) => {
      if (route.includes("/git/matching-refs/")) laidOut = true
      if (route.endsWith("/pulls/1") && laidOut && !done) {
        done = true
        change(world)
      }
      return api.get(route, options)
    })
    for (let i = 0; i < 100; i++, world.now += MIN) {
      laidOut = false
      await poll()
    }
    assert.ok(done, name)
    assert.deepEqual(landed(world), [], `${name}, ${own ? "its own head" : "a test branch"}`)
  }
})

test("together: a failure on a main that was broken itself is forgotten once main is repaired", async () => {
  // One chance failure after the repair: with the one on the broken main it would be the second, and put the change out.
  let unlucky = 1
  const world = fakeGithub({ passes: (files, { branch }) => files.base !== "broken" && !(branch.startsWith("desk-relay/") && files.base === "fixed" && unlucky-- > 0) })
  world.open(1, { a: "new" })
  world.push({ base: "broken" })
  const poll = await machine(world)
  await run(world, poll, 36)
  world.push({ base: "fixed" })
  await run(world, poll, 120)
  assert.deepEqual(landed(world), [1])
  assert.equal(world.runs.filter(({ branch }) => branch.startsWith("desk-relay/")).length, 3)
  assert.deepEqual(world.untested, [])
})

test("together: a change closed between two reads is forgotten, and a list of candidates that can't be read is said", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  onRead(world, (api, route, options) => {
    if (route.endsWith("/pulls/1")) world.pulls.get(1).state = "closed"
    return api.get(route, options)
  })
  await poll()
  assert.equal(poll.state().prs[1], undefined)

  const other = fakeGithub()
  other.open(1, { a: "new" })
  other.push({ base: "1" })
  onRead(other, (api, route, options) => {
    if (route.includes("/git/matching-refs/")) throw Object.assign(new Error("Bad gateway"), { status: 502 })
    return api.get(route, options)
  })
  assert.match((await (await machine(other))()).errors[0].error, /Bad gateway/u)
})

test("together: one on the newest main that GitHub refuses says it passed on its own head", async () => {
  const world = fakeGithub()
  world.push({ base: "1" })
  world.now += CI_MS
  world.open(1, { a: "new" })
  let refusing = true
  world.refuse = (asked) => (refusing && asked.startsWith("PUT /pulls/1/merge") ? no(405, "Try again") : undefined)
  const poll = await machine(world)
  await poll()
  world.now += MIN
  await poll()
  assert.match(lineOf(poll, 1), /its own head/u)
  refusing = false
  await run(world, poll, 8)
  assert.deepEqual(landed(world), [1])
})

test("together: a run list saved by an older relay is read again", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await poll()
  const saved = JSON.parse(readFileSync(poll.file, "utf8"))
  for (const [route, entry] of Object.entries(saved[RELAY.name].cache)) if (route.includes("/actions/runs?head_sha=")) for (const item of entry.value.runs) delete item.event
  writeFileSync(poll.file, JSON.stringify(saved))
  await run(world, poll, 5)
  const lists = Object.entries(poll.state().cache).filter(([route]) => route.includes("/actions/runs?head_sha=")).map(([, { value }]) => value.runs)
  assert.ok(lists.some((list) => list.length > 0))
  assert.ok(lists.flat().every(({ event }) => event !== undefined), "each says what started it")
  await run(world, poll, 35)
  assert.deepEqual(landed(world), [1])
})

test("together: the config refuses what would let an untested change land", () => {
  const parse = (extra, strict = {}) => parseRelayConfig(JSON.stringify({ relays: [{ ...RELAY, ...extra, strict: { ...RELAY.strict, ...strict } }] }), "relays.json")[0]
  assert.equal(parse({}).strict.testTogether, 10)
  for (const value of [0, 21, 1.5, true]) assert.throws(() => parse({}, { testTogether: value }), /testTogether is not a whole number of pull requests to test at once, from 1 to 20/u)
  for (const off of [{ requireCurrentBase: false }, { serial: false }]) assert.throws(() => parse({}, off), /testTogether needs requireCurrentBase and serial/u)
  assert.throws(() => parse({ method: "rebase" }), /a rebase lands files no candidate tested/u)
  assert.throws(() => parse({ account: "relay-bot", mergeJournal: { clone: path.resolve("/journal"), origin: "https://github.com/o/journal.git", initialCommit: "a".repeat(40) } }), /already lets several machines share the line, so leave out mergeJournal/u)
  assert.throws(() => parse({ requireMainWorkflowGreen: "ci.yml" }), /leave out requireMainWorkflowGreen/u)
})

/** Counts the full, charged answers about one pull request. */
function charged(world, number) {
  const count = { full: 0 }
  onRead(world, async (api, route, options) => {
    const answer = await api.get(route, options)
    if (route.endsWith(`/pulls/${number}`) && !answer.notModified) count.full++
    return answer
  })
  return count
}
/** A minute in which somebody pushes to a branch the line has nothing to do with. */
const busy = async (world, poll, minutes) => {
  for (let i = 0; i < minutes; i++) {
    world.refs.set("somebody/else", `push-${world.now}`)
    await run(world, poll, 0)
  }
}

test("together: a push to another branch doesn't make the relay read every waiting pull request again", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" }, { green: false })
  const poll = await machine(world)
  const count = charged(world, 1)
  // The first look writes the relay's comment, which is a change too.
  await busy(world, poll, 4)
  const settled = count.full
  assert.ok(settled >= 1 && settled <= 2, `${settled}`)
  await busy(world, poll, 8)
  assert.equal(count.full, settled, "nothing about it changed")

  const pull = world.pulls.get(1)
  const costs = async (what, change) => {
    const before = count.full
    change()
    await busy(world, poll, 3)
    assert.ok(count.full > before, `${what} is read`)
  }
  await costs("a new comment", () => pull.notes.push({ id: 1, body: "Hello", user: { login: "someone" }, author_association: "MEMBER" }))
  await costs("a deleted comment", () => pull.notes.pop())
  await costs("a new title", () => (pull.title = "Another title"))
  await costs("a push", () => world.repush(1, { a: "newer" }))
})

test("together: one the open list leaves out is read every time, and still lands", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" }, { green: false })
  const poll = await machine(world)
  onRead(world, async (api, route, options) => {
    const answer = await api.get(route, options)
    return route.includes("/pulls?state=open") && !answer.notModified ? { ...answer, body: [] } : answer
  })
  await busy(world, poll, 4)
  const count = charged(world, 1)
  await busy(world, poll, 6)
  assert.ok(count.full >= 3, `${count.full}`)
  world.repush(1, { a: "newer" })
  await run(world, poll, 60)
  assert.deepEqual(landed(world), [1])
  assert.deepEqual(world.untested, [])
})

test("together: a base that can't be read is no reason to skip a pull request or keep its last answer", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" }, { green: false })
  const poll = await machine(world)
  await busy(world, poll, 6)
  const count = charged(world, 1)
  onRead(world, (api, route, options) => {
    if (route.endsWith("/git/ref/heads/main")) throw Object.assign(new Error("Bad gateway"), { status: 502 })
    return api.get(route, options)
  })
  for (let i = 0; i < 3; i++, world.now += MIN) {
    world.refs.set("somebody/else", `push-${world.now}`)
    await poll()
  }
  assert.ok(count.full >= 2, `${count.full}`)
})

test("together: an answer that is behind the open list isn't kept", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" }, { green: false })
  const poll = await machine(world)
  await busy(world, poll, 5)
  let stale
  onRead(world, (api, route, options) => (stale && route.endsWith("/pulls/1") ? { body: stale, etag: "stale", next: false } : api.get(route, options)))
  stale = (await (await world.connect()).get(`/repos/${REPO}/pulls/1`)).body
  world.repush(1, { a: "newer" })
  await busy(world, poll, 2)
  stale = undefined
  await busy(world, poll, 2)
  assert.equal(poll.state().prs[1].headSha, world.pulls.get(1).head)
})

test("together: a comment that arrives during a look doesn't cost a pull request its place", async () => {
  // One that is ready is looked at every three minutes, so one of these falls on a look.
  for (const minute of [6, 7, 8]) {
    const world = fakeGithub()
    for (let number = 1; number <= 5; number++) world.open(number, { [`f${number}`]: "new" })
    world.push({ base: "1" })
    const poll = await machine(world)
    await run(world, poll, minute)
    const before = world.runs.length
    let said = false
    onRead(world, async (api, route, options) => {
      const answer = await api.get(route, options)
      if (!said && route.includes("/pulls?state=open")) {
        said = true
        world.pulls.get(1).notes.push({ id: 1, body: "Hello", user: { login: "someone" }, author_association: "MEMBER" })
      }
      return answer
    })
    for (let i = 0; i < 4; i++) {
      await run(world, poll, 0)
      assert.ok(poll.state().prs[1].ready, `it keeps its place, minute ${minute + i}`)
    }
    assert.equal(world.runs.length, before, "nobody's tests start again")
    await run(world, poll, 60)
    assert.deepEqual(landed(world), [1, 2, 3, 4, 5])
    assert.deepEqual(world.untested, [])
  }
})

test("together: a moved base is a reason to read one again", async () => {
  for (const moves of [false, true]) {
    const world = fakeGithub()
    world.open(1, { a: "new" })
    // The relay never updates a draft, which would be a change of its own.
    world.pulls.get(1).draft = true
    const poll = await machine(world)
    await busy(world, poll, 6)
    const count = charged(world, 1)
    if (moves) world.push({ base: "1" })
    await busy(world, poll, 8)
    assert.equal(count.full > 0, moves, `${count.full} with a base that ${moves ? "moved" : "stayed"}`)
  }
})

test("together: an answer that can change by itself is read again, and so is an old one", async () => {
  for (const [what, says, often] of [["blocked", { mergeable_state: "blocked" }, true], ["unknown", { mergeable: null, mergeable_state: "unknown" }, true], ["conflict", { mergeable: false, mergeable_state: "dirty" }, false], ["clean", {}, false]]) {
    const world = fakeGithub()
    world.says = () => says
    world.open(1, { a: "new" }, { green: false })
    const poll = await machine(world)
    await busy(world, poll, 6)
    const count = charged(world, 1)
    await busy(world, poll, 8)
    if (often) assert.ok(count.full >= 3, `${what}: ${count.full}`)
    else assert.equal(count.full, 0, what)
    await busy(world, poll, 14)
    assert.ok(count.full >= 1, `${what} isn't kept for ever`)
  }
})

test("together: one that stops being mergeable without changing in the list still can't land", async () => {
  const world = fakeGithub()
  world.open(1, { a: "new" })
  world.push({ base: "1" })
  const poll = await machine(world)
  await run(world, poll, 5)
  world.says = ({ number }) => (number === 1 ? { mergeable_state: "blocked" } : {})
  await run(world, poll, 90)
  assert.deepEqual(landed(world), [])
  assert.equal(world.writes.filter(({ route }) => route.endsWith("/pulls/1/merge")).length, 0)
  world.says = undefined
  await run(world, poll, 60)
  assert.deepEqual(landed(world), [1])
  assert.deepEqual(world.untested, [])
})
