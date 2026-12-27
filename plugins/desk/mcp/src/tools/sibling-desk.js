// The `desk` field on card tools and desk_save selects a desk for one write.
// Only a desk in the operator's registry (desk/machine-desks.js) is reachable; a path or name that is not registered is refused, so the field never widens where a session can write.

import { realpathSync } from "node:fs"
import * as path from "node:path"
import { memberMessage, resolveMember } from "../desk/crew-member.js"
import { readMachineDesks, resolveMachineDesk } from "../desk/machine-desks.js"
import { needsMember } from "../desk/read-desks.js"

export const SIBLING_DESK_TOOLS = Object.freeze(["task_create", "task_update", "task_archive", "task_signoff", "desk_save"])

const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** Whether `desk` is the folder of the desk this session already writes to, which needs no registration. */
export const isBoundDesk = (desk, boundRoot) => typeof desk === "string" && path.isAbsolute(desk.trim()) && real(desk.trim()) === real(boundRoot)

function refusal(tool, problem) {
  return Object.assign(new Error(`${tool}: Pass a registered desk, or leave \`desk\` out: ${problem} Nothing was changed.`), { code: "card_tool_desk_not_registered" })
}

/**
 * Resolves `desk` to the registered `{ deskRoot, person }` for this write, or throws a refusal that says what to do.
 * A name, repo or owner resolves as in desk_status; an absolute path must be a registered desk's folder.
 */
// Only the operator-controlled registry counts (`DESK_REGISTRY` or the recorded registry path): the bound desk's own `_meta/desks.md` is writable by this session, so it cannot widen where the session writes.
export async function resolveSiblingDesk({ tool, desk, boundRoot, person, env }) {
  if (typeof desk !== "string" || desk.trim() === "") throw refusal(tool, "`desk` must be a non-empty string.")
  const machine = readMachineDesks({ homeDir: env.HOME, root: null, env })
  const wanted = desk.trim()
  const byPath = path.isAbsolute(wanted) ? machine.filter((candidate) => real(candidate.path) === real(wanted)) : []
  const found = byPath.length === 1 ? (byPath[0].present ? { desk: byPath[0] } : { problem: `The ${byPath[0].name} desk is registered at ${byPath[0].path} but is not on this machine.` }) : resolveMachineDesk(wanted, machine)
  if (found.desk === undefined) throw refusal(tool, `${found.problem}`)
  if (tool === "desk_save" && needsMember(found.desk.path) !== (found.desk.kind === "crew")) {
    throw refusal(tool, `Check the registration and roster for ${found.desk.name}: they disagree about whether this is a Crew desk.`)
  }
  if (found.desk.kind === "crew") {
    // DESK_PERSON is an alias on the bound desk. Resolve a sibling save by identity on its own roster.
    const member = await resolveMember({ deskRoot: found.desk.path, env: tool === "desk_save" ? { ...env, DESK_PERSON: "" } : env })
    if (member.person === null) throw refusal(tool, `${found.desk.name} is a Crew desk, and this machine's GitHub sign-in is not a member on its roster (${memberMessage(member)}). Sign in to gh as the account you joined with, or open a session in that desk.`)
    if (tool === "desk_save" && isBoundDesk(found.desk.path, boundRoot) && member.person !== person) {
      throw refusal(tool, "Naming this desk cannot change the member this session writes as.")
    }
    return { deskRoot: real(found.desk.path), person: member.person }
  }
  if (person) throw refusal(tool, "this session writes as a person-scoped member, and a solo desk's card is written by a session opened in that desk.")
  return { deskRoot: real(found.desk.path), person: null }
}
