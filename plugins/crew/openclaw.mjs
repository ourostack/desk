// OpenClaw entry for the Crew plugin.
//
// Crew's skills live once under ./skills/ and are shared verbatim across
// Copilot/Agency, Claude Code, and OpenClaw through each host's manifest.

import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const pluginRoot = path.dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(path.join(pluginRoot, "openclaw.plugin.json"), "utf8"))

export const CREW_SKILLS_DIR = path.join(pluginRoot, "skills")

export function createCrewOpenClawPlugin() {
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    skillsDir: CREW_SKILLS_DIR,
    register(api) {
      api?.logger?.debug?.(`crew: registered skills from ${CREW_SKILLS_DIR}`)
    },
  }
}

export default createCrewOpenClawPlugin()
