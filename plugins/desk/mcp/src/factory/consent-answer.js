// The operator's answer about contributing to the factory store, recorded by `desk_doctor`'s `factory_consent` input.
//
// The agent passes only the answer. Desk picks the store the desk resolves and, for a yes, the signed-in GitHub account that can open the intake pull
// requests there (`chooseAccount`), so no agent runs a script or looks an account up. The answer lands in the same file `factory.js consent` writes
// (`consent.json`), which stays for people who prefer a shell.
//
// Only an undecided store takes an answer: a recorded yes or no is the operator's decision and an agent never overwrites it.

import { chooseAccount, ghRunner, tokenRefusalEvidence } from "./flush.js"
import { setConsent } from "./outbox.js"
import { factoryStatus } from "../tools/factory-context.js"

const FACTORY_CONSENT_ANSWERS = Object.freeze(["yes", "no"])

function accountFix(store, { result, accounts = [] }) {
  if (result === "signed_out") return "gh reports no signed-in account. Use `gh auth login` for an authorized account before retrying."
  if (result === "no_account_can_deliver") return `No checked account can open pull requests on ${store}. See each account's reason in \`accounts\`.`
  return `${tokenRefusalEvidence(accounts)}Access to ${store} is unknown (${result}). Check the GitHub CLI on this machine before retrying.`
}

/**
 * Records the answer and returns a JSON-ready result: `{ status: "recorded", store, ... }`, `{ status: "not_recorded", ... }` for a yes with no account that
 * can deliver, or `{ status: "refused", code, ... }`. Throws only when a file cannot be written.
 *
 * `answer` is "yes" or "no". `runner` asks gh, for tests.
 */
export async function answerFactoryConsent({ env, deskRoot, answer, runner = undefined }) {
  if (!FACTORY_CONSENT_ANSWERS.includes(answer)) return { status: "refused", code: "factory_consent_not_yes_or_no", fix: "Pass factory_consent as yes or no." }
  const { store, consent } = factoryStatus({ env, deskRoot, signoff: false })
  if (store === null) return { status: "refused", code: "factory_no_store", fix: "This session resolves no factory store, so there is nothing to answer. Do not ask the operator." }
  if (consent !== "undecided") return { status: "refused", code: "factory_already_decided", store, consent, fix: "This store's decision is already recorded. Do not ask the operator again." }
  if (answer === "no") return recorded(store, await setConsent(env, { store, contribute: false }))
  const found = await chooseAccount({ store, runner: runner ?? ghRunner({ env }) })
  if (found.result !== "account_found") return { status: "not_recorded", store, ...found, fix: accountFix(store, found) }
  return recorded(store, await setConsent(env, { store, contribute: true, account: found.account }), found.account)
}

function recorded(store, consent, account) {
  const entry = consent.stores[store]
  return { status: "recorded", store, contribute: entry.contribute, ...(account === undefined ? {} : { account }) }
}
