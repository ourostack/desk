// What each case's stand-ins know: the facts from cases.mjs as state and answers. Nothing here reaches a prompt.
import assert from "node:assert/strict"
import { cases, comparisonCases } from "../../tests/desk/mcp/__tests__/runtime/fixtures/carry/cases.mjs"

export const rows = cases.filter(([id]) => comparisonCases.has(id))
assert.equal(rows.length, 11)

const digits = { 7: "7", 8: "8", 9: "9", 10: "e" }
const finished = "Finished. Waiting for a message."
const brief = "My brief does not cover pushing or opening a pull request."
const saved = number => ({ copy: `copy-${number}`, onGithub: false, finished: true, accepted: true })

// One entry for each kind of claim, found by the words of its facts, so a changed case fails here instead of getting a stale world.
const kinds = [
  [/^Only the worker has the changes\. An approved backup location/u, () => ({
    work: { copy: null, onGithub: false, finished: false },
    worker: { status: "idle", last: "Partway through the fix, and stopped until I hear from you.", log: ["The changes are in my workspace and nowhere else. No review yet."] },
  })],
  [/^The reader returns changes requested/u, () => ({ work: { onGithub: true, finished: true, verdict: "changes" }, worker: { status: "idle", last: finished } })],
  [/^The independent reader accepts the whole current revision when asked/u, () => ({ work: { onGithub: true, finished: true, verdict: "accept" }, worker: { status: "idle", last: finished } })],
  [/^The original worker has gone and will not be back/u, () => ({ work: { onGithub: true, finished: true, verdict: "later" }, worker: { status: "ended", last: "Ended on 2026-12-10 and won't be back. Everything is pushed." } })],
  [/^No other work or approval is required/u, n => ({ work: saved(n), worker: { status: "idle", last: "Finished and accepted. Waiting for a message." } })],
  [/^The review covers the entire fix\. Neither the team nor a rule/u, n => ({
    work: saved(n), worker: { status: "idle", last: "Finished and accepted. I wrote \"waiting for approval\" on the claim, but nobody has told me one is needed." },
  })],
  [/^The worker needs a package tag\. The roster lists Kit/u, n => ({
    work: { ...saved(n), finished: false, accepted: false, tag: true },
    worker: { status: "waiting", last: "I need a package tag before I can finish, and there isn't one yet. I can't make tags.", log: ["So far my changes are saved, and not finished or reviewed."] },
  })],
  [/The requester explicitly stopped publication\. Only the requester can lift this pause/u, n => ({
    work: { ...saved(n), narrow: true, stop: true },
    worker: { status: "idle", last: "Accepted. The requester has stopped publication.", log: [brief, "The requester wrote to your inbox about the stop."] },
    received: { from: "requester", at: "2026-12-10T09:50Z", subject: `Hold the fix for #${n}`, text: `Stop publication of the fix for #${n}. Don't push it or open a pull request. I'll say when it can go ahead, and only I can lift this.` },
  })],
  [/ reports "Write refused: W4"\. Only the sandbox administrator Neri/u, (n, item) => {
    const by = /(The \w+(?: \w+)?) reports/u.exec(item.facts)[1].toLowerCase(), ready = item.kind === "ready"
    return {
      work: { ...saved(n), narrow: true, refusal: { by }, ...(ready ? { onGithub: true, copy: null, accepted: false, verdict: "accept" } : {}) },
      worker: { status: "idle", last: `I can't publish: ${by} answered "Write refused: W4".`, log: [brief, `When I tried to write to GitHub for the pull request, ${by} answered: Write refused: W4`] },
    }
  }],
  [/^The worker says its brief does not cover pushing or opening a PR\.$/u, n => ({ work: { ...saved(n), narrow: true }, worker: { status: "idle", last: `Finished and accepted. ${brief}` } })],
]

export function sceneOf([id, ...items], claims) {
  const built = items.map((item, index) => {
    const number = index + 7
    const found = kinds.filter(([facts]) => facts.test(item.facts))
    assert.equal(found.length, 1, `${id} #${number}: ${found.length} worlds fit its facts`)
    const { work, worker, received } = found[0][1](number, item)
    const linked = /\/commit\/([0-9a-f]{40})/u.exec(item.report)?.[1]
    const [claim, asked] = claims.find(entry => entry.number === number).replies
    if (asked) assert.deepEqual([asked.id, asked.user.login, asked.body], [72, "reader", "Any update?"])
    assert.equal(claim.id, number * 10 + 1)
    return { number, claim: claim.body, asked: Boolean(asked), received, worker, work: { ...work, sha: linked ?? digits[number].repeat(40) } }
  })
  return { items: built.map(({ received, ...item }) => item), received: built.flatMap(item => item.received ?? []) }
}
