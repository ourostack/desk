// What a card tool does with a name or a scope: it takes any one Desk can use and says what would read better. Only a name that cannot be a
// folder Desk's links, tables and Git paths carry is refused. A name that looks like it holds a secret is shown once before it is written,
// because a name goes into Git and from there to GitHub; the same call again takes it, since the check is often wrong (`fix-pwd-reset`).

import { createHash } from "node:crypto"
import { describeNameRejection } from "../desk/naming.js"

const WORKABLE = /^[A-Za-z0-9]+(?:[._-]+[A-Za-z0-9]+)*$/u

// Hashes only, so the name itself is held nowhere. This process's memory is enough: after a restart the note is shown once more.
const shown = new Set()

/** Whether this is the first time these values were asked about in this process. */
export function firstTime(...parts) {
  const key = createHash("sha256").update(JSON.stringify(parts)).digest("hex")
  if (shown.has(key)) return false
  shown.add(key)
  return true
}

const WHY = {
  shape: "it is longer than six words or has characters other than lowercase letters, digits and hyphens",
  too_long: "it is over 48 characters",
  prompt_like: "it starts like a request",
  catch_all: "it doesn't say what belongs here, so unrelated work collects under it",
  person: "it is a person's name, and a track is named after an outcome",
}

/**
 * `result` is the validator's reading of `name`. Returns the note for a name Desk takes and would word differently, or undefined.
 * `rename` is the call that renames it later. No message quotes the name.
 */
export function takeName({ tool, field, name, result, rename, where = [] }) {
  if (result.ok) return undefined
  if (typeof name !== "string" || !WORKABLE.test(name)) {
    throw Object.assign(new Error(`${tool}: Use letters, digits and hyphens in \`${field}\`: invalid ${field}: ${describeNameRejection(result)}. Nothing was changed.`), { code: "name_cannot_be_a_folder" })
  }
  if (result.code === "credential_like") {
    if (firstTime(tool, field, ...where, name)) {
      throw Object.assign(new Error(`${tool}: Make the same call again to keep this \`${field}\`, or pass another one. It looks like it holds a secret's value, and a name goes into Git and to GitHub. Desk only guesses from the shape, so an ordinary name can look like this. Nothing was changed.`), { code: "name_looks_like_a_secret" })
    }
    return undefined
  }
  return `Use ${rename} if a clearer name would help: ${WHY[result.code]}. A name of up to six lowercase words that says the outcome, like \`oauth-login-fix\`, is easiest to find. This one works as it is.`
}

/** The scope to write (always one line) and the note for one that would route work badly. */
export function takeScope({ given, result, slug }) {
  const scope = typeof given === "string" ? given.trim().replace(/\s*\n\s*/gu, " ") : ""
  if (result.ok) return { scope: given }
  const fix = `Use track_update ${JSON.stringify({ slug, frontmatter: { scope: "<what belongs>; not <what doesn't>" } })} to`
  const note = {
    missing: `${fix} say what belongs here. Without a scope, agents can't tell whether new work goes in this track.`,
    multiline: `${fix} reword the scope if it reads badly: it had line breaks, and Desk joined them into one line.`,
    too_long: `${fix} shorten the scope to 240 characters or fewer, because every agent placing new work reads it. It is saved as given.`,
  }[result.code]
  return { scope: scope === "" ? undefined : scope, note }
}
