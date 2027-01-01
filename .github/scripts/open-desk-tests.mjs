// Runs one shard of my.ouro.bot's tests (hosted/open/test), split by how long each file takes, so that the shards finish at about the same time.
// Many of these tests wait out the service's own minutes, so one job for all of them came within a minute of its limit and was cut off (#4688).
// Usage: node .github/scripts/open-desk-tests.mjs <shard> <shards>
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { assignShards } from "./suite-shards.mjs"

// Seconds on ubuntu-latest, from main's run 53052986705. A file that isn't here counts as the default.
const table = {
  defaultSeconds: 15,
  files: {
    "github.test.js": 585,
    "catch-up.test.js": 350,
    "sign-up-check.test.js": 350,
    "repo.test.js": 100,
    "open.test.js": 60,
    "check.test.js": 40,
    "account.test.js": 40,
    "links.test.js": 35,
    "daily-limit.test.js": 30,
    "share.test.js": 25,
  },
}
// Well under the job's own limit: a pull request that makes a shard this slow hears it, before main's runs are cut off.
const BUDGET_MINUTES = 14

const [index, total] = process.argv.slice(2).map(Number)
const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../hosted/open")
const files = fs.readdirSync(path.join(folder, "test")).filter((name) => name.endsWith(".test.js"))
const plan = assignShards(files, total, table)
if (!plan[index - 1]?.files.length) throw new Error(`There is nothing for shard ${index} of ${total} to run`)
const mine = plan[index - 1].files
console.log(`Shard ${index} of ${total}: ${mine.join(", ")}. Expected seconds in each shard: ${plan.map(({ seconds }) => seconds).join(", ")}`)

const began = Date.now()
const { status, error } = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", "--test-concurrency=1", ...mine.map((name) => `test/${name}`)], { cwd: folder, stdio: "inherit" })
if (error) throw error
const minutes = (Date.now() - began) / 60_000
const line = `Open Desk tests, shard ${index} of ${total}: ${minutes.toFixed(1)} minutes, with a budget of ${BUDGET_MINUTES}`
console.log(line)
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`)
process.exitCode = status ?? 1
if (minutes > BUDGET_MINUTES) {
  const onPullRequest = process.env.GITHUB_EVENT_NAME === "pull_request"
  console.log(`::${onPullRequest ? "error" : "warning"}::${line}. Make the slowest tests faster, split the longest file, or add a shard in hosted-tests.yml and update the seconds in open-desk-tests.mjs.`)
  if (onPullRequest) process.exitCode ||= 1
}
