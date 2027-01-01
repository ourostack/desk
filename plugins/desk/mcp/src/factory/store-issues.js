// A factory store's issues, through `gh api`: what the kaizen check, andon
// and the friction drain read and write. Every call goes through a runner
// with the `flush.js` `ghRunner` shape, `(args, { token, input, timeoutMs })
// -> { code, stdout, stderr, spawnError?, timedOut? }`, so the token reaches
// `gh` only as `GH_TOKEN` and never as an argument. Answers are parsed as
// data and reduced to the few fields the callers use.
//
// Failures throw an `Error` whose `code` is one stable value: `gh_missing`,
// `timeout`, `http_<status>` for an HTTP error, `unexpected_answer` for an
// answer of the wrong shape, `too_many_issues` or `too_many_comments` past
// the page limit of the list that overflowed, or `gh_failed`.
//
// `src/factory/**` imports only `node:` built-ins and other `src/factory/`
// files.

import { PATTERNS } from "./schema.js"

const PER_PAGE = 100
const MAX_PAGES = 20
const DEFAULT_TIMEOUT_MS = 60000
const HTTP_STATUS = /\(HTTP (\d{3})\)/u
const STATES = new Set(["open", "closed", "all"])

function failure(code) {
  const error = Object.assign(new Error(`factory issues: ${code}`), { code: "store_issues_factory_issues" })
  error.code = code
  return error
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

function issueView(raw) {
  if (!isObject(raw) || !Number.isSafeInteger(raw.number) || !Array.isArray(raw.labels)) throw failure("unexpected_answer")
  return {
    number: raw.number,
    url: typeof raw.html_url === "string" ? raw.html_url : null,
    title: typeof raw.title === "string" ? raw.title : "",
    body: typeof raw.body === "string" ? raw.body : "",
    labels: raw.labels.map((label) => (isObject(label) ? label.name : label)).filter((name) => typeof name === "string"),
    state: raw.state === "closed" ? "closed" : "open",
    closed_at: typeof raw.closed_at === "string" ? raw.closed_at : null,
    state_reason: typeof raw.state_reason === "string" ? raw.state_reason : null,
    author: typeof raw.user?.login === "string" ? raw.user.login : null,
    pull_request: raw.pull_request !== undefined && raw.pull_request !== null,
  }
}

function commentView(raw) {
  if (!isObject(raw) || !Number.isSafeInteger(raw.id)) throw failure("unexpected_answer")
  return { id: raw.id, author: typeof raw.user?.login === "string" ? raw.user.login : null, body: typeof raw.body === "string" ? raw.body : "" }
}

/**
 * `issuesClient({ runner, repo, token, timeoutMs }) -> client`: `listIssues({
 * label, state })`, `listComments(number)`, `createComment(number, body)`,
 * `updateComment(id, body)`, `addLabels(number, labels)`,
 * `removeLabel(number, label)`, `createIssue({ title, body, labels }) -> {
 * number, url }`, `updateIssue(number, patch)`, `readFile(file) -> text | null` (a file
 * on the default branch, `null` when it does not exist) and `visibility() ->
 * "public" | "private" | "unknown"` (the repository's, where anything but
 * GitHub's explicit `private: true` or `private: false` is `unknown`) for
 * the store `repo`. `searchOpen(words) -> issues` is GitHub's search by meaning
 * over the open issues of the whole organization `repo` is in, best first.
 * `coveringIssue(text) -> { repo, number, url } | undefined` is the open issue that a closed duplicate holding `text` points to.
 */
export function issuesClient({ runner, repo, token, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (typeof runner !== "function") throw Object.assign(new TypeError("issuesClient: Pass runner as a function"), { code: "store_issues_issuesclient_pass_runner_as_a" })
  if (typeof repo !== "string" || !PATTERNS.prRepo.test(repo)) throw Object.assign(new TypeError("issuesClient: Pass repo as owner/repo"), { code: "store_issues_issuesclient_pass_repo_as_owner" })
  if (typeof token !== "string" || token === "") throw Object.assign(new TypeError("issuesClient: Pass token as a non-empty string"), { code: "store_issues_issuesclient_pass_token_as_a" })

  async function api(method, route, body) {
    const args = ["api", "--method", method, "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2022-11-28", route]
    if (body !== undefined) args.push("--input", "-")
    const result = await runner(args, { token, input: body === undefined ? undefined : JSON.stringify(body), timeoutMs })
    if (result.spawnError === "ENOENT") throw failure("gh_missing")
    if (result.timedOut === true) throw failure("timeout")
    if (result.code !== 0) {
      const status = HTTP_STATUS.exec(String(result.stderr ?? ""))?.[1]
      throw failure(status === undefined ? "gh_failed" : `http_${status}`)
    }
    const text = String(result.stdout ?? "")
    if (text.trim() === "") return null
    try {
      return JSON.parse(text)
    } catch {
      throw failure("unexpected_answer")
    }
  }

  async function pages(route, view, overflow) {
    const items = []
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const answer = await api("GET", `${route}${route.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`)
      if (!Array.isArray(answer)) throw failure("unexpected_answer")
      items.push(...answer.map(view))
      if (answer.length < PER_PAGE) return items
    }
    throw failure(overflow)
  }

  const base = `repos/${repo}`
  return {
    async listIssues({ label, state }) {
      if (typeof label !== "string" || !STATES.has(state)) throw Object.assign(new TypeError("listIssues: Pass a label and a state"), { code: "store_issues_listissues_pass_a_label_and" })
      return pages(`${base}/issues?state=${state}&labels=${encodeURIComponent(label)}`, issueView, "too_many_issues")
    },
    async searchOpen(words) {
      const q = `${words} is:issue is:open org:${repo.split("/")[0]}`
      const answer = await api("GET", `search/issues?search_type=hybrid&per_page=30&q=${encodeURIComponent(q)}`)
      if (!isObject(answer) || !Array.isArray(answer.items)) throw failure("unexpected_answer")
      return answer.items.map(issueView)
    },
    async coveringIssue(text) {
      const query = "query($q:String!){search(type:ISSUE,query:$q,first:10){nodes{... on Issue{duplicateOf{number url state repository{nameWithOwner}}}}}}"
      const answer = await api("POST", "graphql", { query, variables: { q: `"${text}" repo:${repo} is:issue is:closed reason:duplicate` } })
      const found = answer?.data?.search?.nodes?.map((node) => node?.duplicateOf).find((issue) => issue?.state === "OPEN")
      return found && { repo: found.repository.nameWithOwner, number: found.number, url: found.url }
    },
    async listComments(number) {
      return pages(`${base}/issues/${number}/comments`, commentView, "too_many_comments")
    },
    async createComment(number, body) {
      await api("POST", `${base}/issues/${number}/comments`, { body })
    },
    async updateComment(id, body) {
      await api("PATCH", `${base}/issues/comments/${id}`, { body })
    },
    async addLabels(number, labels) {
      await api("POST", `${base}/issues/${number}/labels`, { labels })
    },
    async removeLabel(number, label) {
      await api("DELETE", `${base}/issues/${number}/labels/${encodeURIComponent(label)}`)
    },
    async createIssue({ title, body, labels }) {
      const answer = await api("POST", `${base}/issues`, { title, body, labels })
      if (!isObject(answer) || !Number.isSafeInteger(answer.number) || typeof answer.html_url !== "string") throw failure("unexpected_answer")
      return { number: answer.number, url: answer.html_url }
    },
    async updateIssue(number, patch) {
      await api("PATCH", `${base}/issues/${number}`, patch)
    },
    async readFile(file) {
      if (typeof file !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/u.test(file)) throw Object.assign(new TypeError("readFile: file must be a relative path"), { code: "store_issues_readfile_file_must_be_a" })
      let answer
      try {
        answer = await api("GET", `${base}/contents/${file}`)
      } catch (error) {
        if (error.code === "http_404") return null
        throw error
      }
      if (!isObject(answer) || answer.encoding !== "base64" || typeof answer.content !== "string") throw failure("unexpected_answer")
      return Buffer.from(answer.content, "base64").toString("utf8")
    },
    async visibility() {
      const answer = await api("GET", base)
      return answer?.private === true ? "private" : answer?.private === false ? "public" : "unknown"
    },
  }
}

/** `issueWithMarker(client, { marker, label, state, counts }) -> issue | undefined`: the oldest issue whose body carries `marker` and that `counts`. */
export async function issueWithMarker(client, { marker, label, state, counts = () => true }) {
  const matches = (await client.listIssues({ label, state })).filter((issue) => !issue.pull_request && issue.body.includes(marker) && counts(issue))
  return matches.sort((left, right) => left.number - right.number)[0]
}

/**
 * `fileOnce(client, issue, known) -> { result: "filed" | "known", url }`: creates `issue`, then looks again for `known` (see
 * `issueWithMarker`). When another session filed the same failure at the same moment, the older issue stays and this one is closed as its duplicate.
 */
export async function fileOnce(client, issue, known) {
  const { number, url } = await client.createIssue(issue)
  try {
    const first = await issueWithMarker(client, known)
    if (first?.number < number) {
      await client.createComment(number, `Duplicate of #${first.number}`)
      await client.updateIssue(number, { state: "closed", state_reason: "duplicate" })
      return { result: "known", url: first.url }
    }
  } catch {
    // The issue is filed; a duplicate that stays open is only noise, and the next hit goes to the older one.
  }
  return { result: "filed", url }
}
