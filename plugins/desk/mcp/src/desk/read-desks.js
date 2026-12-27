// Boot and the two read tools use the same live registry and membership checks. No index, network or checkout writes.
import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import * as path from "node:path"
import { localMember } from "./crew-member.js"
import { crewWorkspace, isCrewWorkspace } from "./crew-roster.js"
import { readMachineDesks, resolveMachineDesk } from "./machine-desks.js"
import { personPrefix } from "../util/paths.js"
import { isHosted } from "../runtime/hosted.js"

function select(machine, desks) {
  if (desks === undefined) return machine
  if (desks === "current") return machine.filter(desk => desk.current)
  const invalid = problem => {
    throw Object.assign(new Error(`Call desk_status to check desk names, then pass desks: ["name"] or desks: "current". ${problem}`), { code: "invalid_desks" })
  }
  if (!Array.isArray(desks) || !desks.length || desks.some(name => typeof name !== "string" || !name.trim())) {
    invalid("The desk selection was empty or malformed.")
  }
  return [...new Set(desks.map(name => {
    const found = resolveMachineDesk(name, machine, { byName: true })
    if (!found.desk) invalid(found.problem)
    return found.desk
  }))]
}

const stat = file => lstatSync(file, { throwIfNoEntry: false })
const linked = file => {
  const info = stat(file)
  return info?.isSymbolicLink() || (info?.isFile() && info.nlink !== 1)
}

function unsafeMetadata(root) {
  const meta = path.join(root, "_meta")
  const folder = stat(meta)
  return (folder && !folder.isDirectory()) || linked(path.join(meta, "desks.md")) || linked(path.join(meta, "featured.md"))
}

export function needsMember(root) {
  return unsafeMetadata(root) || isCrewWorkspace(root)
}

function scope(desk, { env, homeDir, person }) {
  const root = desk.path
  if (desk.silent) return { reason: "Its folder did not answer in time." }
  if (!desk.present) return { reason: "Not on this machine." }
  if (!desk.current && (!path.isAbsolute(root) || !stat(root).isDirectory() || path.relative(realpathSync(root), root))) {
    return { reason: "Register the desk's real folder, not a link." }
  }
  if (unsafeMetadata(root)) {
    return { reason: "Check that _meta is a folder and its registry and featured list are regular files, not links." }
  }
  if (desk.kind !== "crew" && !(desk.current && person) && !isCrewWorkspace(root)) return { person: null }
  // DESK_PERSON names the session's member. A different workspace has its own roster, even for the same login.
  const identityEnv = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "DESK_PERSON"))
  const workspace = crewWorkspace(root)
  const member = desk.current && person
    ? workspace.roster?.find(row => row.alias === person)?.alias
    : localMember({ deskRoot: root, env: identityEnv, homeDir, workspace }).person
  if (!member || linked(path.join(root, "desks")) || !stat(personPrefix(root, member))?.isDirectory()) {
    return { reason: "Check the Crew roster and your own desk folder with desk_status." }
  }
  return { person: member }
}

export function readDesks({ deskRoot, env = process.env, homeDir = env.HOME || homedir(), person, primary = deskRoot, desks, silent }) {
  const machine = isHosted(env) ? [] : readMachineDesks({ root: primary, env, homeDir, machineOnly: true, silent })
  const current = machine.find(desk => desk.current)
  // A linked session reads the checkout it opened, not a second copy from the registered primary.
  const here = { name: path.basename(deskRoot), ...current, current: true, path: deskRoot, present: true }
  const selected = select([here, ...machine.filter(desk => !desk.current && desk.path !== deskRoot)], desks)
  const targets = []
  const skipped = []
  for (const desk of selected) {
    try {
      const result = scope(desk, { env, homeDir, person })
      if (result.reason) skipped.push({ desk: desk.name, reason: result.reason })
      else targets.push({ ...desk, person: result.person })
    } catch {
      skipped.push({ desk: desk.name, reason: "Check that Desk can read the registered folder." })
    }
  }
  return { targets, skipped }
}
