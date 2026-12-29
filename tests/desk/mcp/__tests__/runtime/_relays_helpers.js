// The fake GitHub, relay settings and fixtures that relays.test.js and relays_more.test.js share.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { mkTempRoot } from "../_temp_roots.js"
import { createWorkJournal } from "../../../../../plugins/desk/mcp/src/factory/work-journal.js"
import { connectGithub } from "../../../../../plugins/desk/mcp/src/runtime/drains.js"
import { pollRelays, readRelayStates } from "../../../../../plugins/desk/mcp/src/runtime/relays.js"

export const NOW = Date.parse("2026-11-14T12:00:00Z")
export const SECOND = 1000
export const MIN = 60_000
export const SHA = "a".repeat(40)
export const MERGED_SHA = "b".repeat(40)

export const DISPATCH = {
  name: "data to pages",
  type: "dispatch",
  watch: { repo: "o/data", workflow: "data.yml", branch: "main", conclusion: "success" },
  fire: { repo: "o/pages", workflow: "pages.yml", inputs: { cit_commit: "{{run.head_sha}}", delivery_id: "relay-{{run.id}}" } },
}

/** The run-by-run cases below fire on the poll that sees a head, so they settle at once; the default settle has its own tests. */
export const IMMEDIATE = { ...DISPATCH, settleSeconds: 0 }

export const HEAD_A = "1".repeat(40)
export const HEAD_B = "2".repeat(40)

export const MERGE = {
  name: "pages merge",
  type: "merge-when-green",
  repo: "o/pages",
  label: "merge-when-green",
  method: "squash",
  deleteBranch: true,
  requiredChecks: ["typecheck", "npm test (ubuntu-latest, *)"],
  requireMainWorkflowGreen: "ci.yml",
}

export const run = (id, extra = {}) => ({ id, status: "completed", conclusion: "success", head_sha: `sha${id}`, head_branch: "main", html_url: `https://github.test/runs/${id}`, run_number: id, updated_at: new Date(NOW + id * SECOND).toISOString(), ...extra })
export const check = (name, conclusion = "success", status = "completed") => ({ name, status, conclusion: status === "completed" ? conclusion : null })
export const GREEN = [check("typecheck"), check("npm test (ubuntu-latest, 1/2)"), check("npm test (ubuntu-latest, 2/2)")]
export const comparison = /\/compare\/[0-9a-f]{40}\.\.\.([0-9a-f]{40})\?per_page=100&page=(\d+)$/u
export const commit = (sha, message = "Fix pages") => ({ sha, commit: { message } })

/** A GitHub that answers by pattern, keeps If-None-Match semantics and records every read and write. */
export function github() {
  const handlers = [{ method: "GET", pattern: /\/pulls\?state=open&per_page=100$/u, answer: () => [] }]
  const world = {
    reads: [],
    writes: [],
    thread: [],
    notModified: 0,
    on: (method, pattern, answer) => handlers.unshift({ method, pattern, answer }),
    answer: (method, route) => handlers.find((candidate) => candidate.method === method && candidate.pattern.test(route)).answer(route),
    pull: (number, extra = {}) => world.on("GET", new RegExp(`/pulls/${number}$`, "u"), () => ({ state: "open", draft: false, mergeable: true, mergeable_state: "clean", commits: 1, comments: number === 7 ? world.thread.length : 0, labels: [{ name: "merge-when-green" }], title: "Fix pages", body: "Why.\r\n\r\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>\nCo-authored-by: Ana <ana@example.com>", head: { sha: SHA, ref: "feature/x", repo: { full_name: "o/pages" } }, base: { ref: "main", sha: HEAD_A, repo: { full_name: "o/pages" } }, ...extra })),
    connect: async () => ({
      login: "relay-bot",
      get: async (route, { etag } = {}) => {
        world.reads.push({ route, etag })
        const handler = handlers.find((candidate) => candidate.method === "GET" && candidate.pattern.test(route))
        if (!handler) throw Object.assign(new Error(`no answer for ${route}`), { status: 404 })
        const body = handler.answer(route)
        const tag = `"${createHash("sha1").update(JSON.stringify(body)).digest("hex").slice(0, 12)}"`
        if (etag === tag) {
          world.notModified += 1
          return { notModified: true }
        }
        return { body, etag: tag, next: world.more?.(route) ?? false }
      },
      send: async (method, route, body) => {
        world.writes.push({ method, route, body })
        const handler = handlers.find((candidate) => candidate.method === method && candidate.pattern.test(route))
        return handler ? handler.answer(route, body) : { ok: true, status: 204, body: {} }
      },
      quota: () => (world.noQuota ? null : world.quota) ?? { remaining: 4000, limit: 5000, reset: NOW / 1000 + 3600, at: new Date(NOW).toISOString() },
      calls: () => ({ total: world.reads.length + world.writes.length, notModified: world.notModified }),
    }),
  }
  return world
}

export async function setup(relays, { drains = [] } = {}) {
  const dir = await mkTempRoot("desk-relays-")
  const paths = { config: path.join(dir, "relays.json"), state: path.join(dir, "relays-state.json") }
  const drainFiles = { config: path.join(dir, "config.json"), state: path.join(dir, "state.json") }
  writeFileSync(paths.config, JSON.stringify({ relays }))
  writeFileSync(drainFiles.config, JSON.stringify({ drains }))
  const world = github()
  // Each poll is a new call that reads the state file again, the way each runner start is a new process.
  const poll = (at = NOW) => pollRelays({ paths, drainFiles, connect: world.connect, now: at })
  return { dir, paths, drainFiles, world, poll, state: (name) => readRelayStates(paths.state)[name] }
}

export const runsRoute = /\/repos\/o\/data\/actions\/workflows\/data\.yml\/runs\?status=success.*branch=main/u
export const prWrites = (world) => world.writes.filter((write) => write.route.includes("/pulls/"))
export const comments = (world) => world.writes.filter((write) => write.route.includes("/comments"))

export function mergeWorld(world, { checks = GREEN, statuses = [], main = [{ id: 9, conclusion: "success", html_url: "https://github.test/runs/9" }], pr = {} } = {}) {
  world.thread = []
  world.on("GET", /\/issues\?state=open&labels=merge-when-green/u, () => [{ number: 7, pull_request: {} }, { number: 8 }])
  world.pull(7, pr)
  world.on("GET", comparison, route => ({ total_commits: 1, commits: [commit(route.match(comparison)[1])] }))
  world.on("GET", /\/issues\/\d+\/comments\?/u, () => [])
  world.on("GET", /\/issues\/7\/comments\?/u, route => {
    const page = Number(new URLSearchParams(route.split("?")[1]).get("page"))
    return world.thread.slice((page - 1) * 100, page * 100)
  })
  world.on("GET", /\/commits\/a+\/check-runs/u, () => ({ total_count: checks.length, check_runs: checks }))
  // With no statuses GitHub still answers a combined state of pending, which says nothing.
  world.on("GET", /\/commits\/a+\/status/u, () => ({ state: statuses.length === 0 ? "pending" : "failure", total_count: statuses.length, statuses }))
  world.on("GET", /\/repos\/o\/pages$/u, () => ({ default_branch: "main" }))
  // As GitHub does, a runs list asked for with status=completed leaves out queued and in-progress runs.
  world.on("GET", /\/workflows\/ci\.yml\/runs\?branch=main/u, (route) => ({ workflow_runs: main.map((run) => ({ status: "completed", html_url: `https://github.test/runs/${run.id}`, ...run })).filter((run) => !route.includes("status=completed") || run.status === "completed") }))
  world.on("PUT", /\/pulls\/7\/merge$/u, () => ({ ok: true, status: 200, body: { merged: true, sha: MERGED_SHA } }))
  world.on("POST", /\/issues\/7\/comments$/u, (route, { body }) => {
    world.thread.push({ id: 55, user: { login: "relay-bot" }, body })
    return { ok: true, status: 201, body: { id: 55 } }
  })
}

export const job = (name, conclusion = "success", status = "completed") => ({ name, status, conclusion: status === "completed" ? conclusion : null })

// Separate local state, separate Git clones and just one shared origin. A cold observer cannot rely on the other's cache.
export async function mergeObservers(relay = MERGE, login = "relay-bot") {
  const first = await setup([relay])
  const second = await setup([relay])
  const { world } = first
  const origin = path.join(first.dir, "journal.git")
  execFileSync("git", ["init", "--bare", "-q", origin])
  const observers = [first, second].map(({ paths, drainFiles, dir }) => {
    const repo = path.join(dir, "observer")
    execFileSync("git", ["clone", "-q", origin, repo], { stdio: "pipe" })
    const mergeJournalOf = ({ card }) => createWorkJournal({ repo, card })
    const connect = async () => ({ ...await world.connect(), login })
    return (now = NOW, journalOf = mergeJournalOf) => pollRelays({ paths, drainFiles, now, connect, mergeJournalOf: journalOf })
  })
  const journal = createWorkJournal({ repo: path.join(first.dir, "observer"), card: `merge-when-green:github.com/${relay.repo.toLowerCase()}` })
  assert.equal(await journal.swap(null, { schema: "desk.merge-queue/1", pulls: {} }), true)
  mergeWorld(world, { main: [{ id: 9, conclusion: "failure" }] })
  world.on("PATCH", /\/comments\/(\d+)$/u, (route) => ({ ok: true, status: 200, body: { id: Number(route.split("/").at(-1)) } }))
  world.on("GET", /\/compare\/main\.\.\.a+/u, () => ({ status: "ahead" }))
  world.on("GET", /\/actions\/runs\/9\/jobs/u, () => ({ total_count: 1, jobs: [check("smoke", "failure")] }))
  return { world, observers, legacy: first.poll, origin, journal }
}

// The Git observers above exercise real races. This journal lets a competing writer move the record at a specific swap.
export async function mergeQueueFixture({ relay = MERGE, initial = { schema: "desk.merge-queue/1", pulls: {} }, contend } = {}) {
  const { world, paths, drainFiles } = await setup([relay])
  mergeWorld(world)
  let saved = initial
  const journal = {
    read: async () => structuredClone(saved),
    swap: async (before, next) => {
      if (JSON.stringify(before) !== JSON.stringify(saved)) return false
      const competing = contend?.(structuredClone(before), structuredClone(next))
      saved = competing ?? structuredClone(next)
      return !competing
    },
  }
  const poll = (now = NOW) => pollRelays({ paths, drainFiles, now, connect: world.connect, mergeJournalOf: () => journal })
  const cold = async (now) => {
    const other = await setup([relay])
    return pollRelays({ paths: other.paths, drainFiles: other.drainFiles, now, connect: world.connect, mergeJournalOf: () => journal })
  }
  return { world, poll, cold, read: journal.read, replace: (value) => { saved = value }, journal }
}

// ── What a poll costs: a 304 is free, so only a changed answer, a write or a first read counts against the account's quota ──

export const reads = (w) => w.world.reads.length

/** The real client for a merge relay: the fake GitHub's handlers answer behind a fake fetch, which records who asked and with which validator. */
export async function mergeCacheWorld(options = {}) {
  const w = await setup([{ ...MERGE, requireMainWorkflowGreen: undefined, account: "writer", readAccount: "reader", ...options }])
  const tokens = { writer: "fake-token-w-1", reader: "fake-token-r-1" }
  const http = []
  const fake = await w.world.connect()
  const spawn = (_command, args) => ({ status: 0, stdout: `${tokens[args[args.indexOf("--user") + 1]]}\n` })
  const fetchImpl = async (url, init) => {
    const { pathname, search } = new URL(url)
    const route = pathname + search
    const who = Object.keys(tokens).find((name) => init.headers.Authorization === `Bearer ${tokens[name]}`)
    const method = init.method ?? "GET"
    http.push({ who, method, route, ifNoneMatch: init.headers["If-None-Match"] })
    const headers = (etag) => ({ get: (name) => (name.toLowerCase() === "etag" ? etag ?? null : null), has: () => false })
    if (method !== "GET") {
      const answer = await fake.send(method, route, init.body ? JSON.parse(init.body) : undefined)
      return { status: answer.status, ok: answer.ok, headers: headers(), json: async () => answer.body, text: async () => "" }
    }
    try {
      const answer = await fake.get(route, { etag: init.headers["If-None-Match"] })
      if (answer.notModified) return { status: 304, ok: false, headers: headers(), json: async () => ({}), text: async () => "" }
      return { status: 200, ok: true, headers: headers(answer.etag), json: async () => answer.body, text: async () => "" }
    } catch (error) {
      return { status: error.status ?? 500, ok: false, headers: headers(), json: async () => ({}), text: async () => "" }
    }
  }
  const connect = (account, opts) => connectGithub(account, { ...opts, spawn, fetchImpl, pauseMs: 0, env: { PATH: "/bin", MS_DESK_QUOTA: "off" } })
  const poll = (at) => pollRelays({ paths: w.paths, drainFiles: w.drainFiles, connect, now: at })
  const checkReads = () => http.filter((call) => call.method === "GET" && call.route.includes("/check-runs"))
  return { ...w, http, poll, checkReads }
}

export const reply = (status, headers = {}) => ({ status, ok: status < 400, headers: { get: (name) => headers[name.toLowerCase()] ?? null, has: (name) => name.toLowerCase() in headers }, json: async () => ({ workflow_runs: [] }), text: async () => "" })
