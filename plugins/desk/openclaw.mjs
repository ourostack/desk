// OpenClaw entry for the Desk plugin.
//
// Reuses the canonical Desk skills under ./skills/ and dispatches every tool
// straight through ./mcp/src/server.js (`callTool`) with no duplicated tool
// definitions, schemas, or handlers.

import { readFileSync } from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { ACTION_TOOLS } from "./mcp/src/actions/served.js"
import { callTool } from "./mcp/src/server.js"
import { TOOL_ANNOTATIONS, TOOL_DESCRIPTIONS, TOOL_NAMES } from "./mcp/src/tool-names.js"
import { TOOL_INPUT_SCHEMAS } from "./mcp/src/tool-schemas.js"

const pluginRoot = path.dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(path.join(pluginRoot, "openclaw.plugin.json"), "utf8"))

export const DESK_SKILLS_DIR = path.join(pluginRoot, "skills")
export const OPENCLAW_DESK_TOOLS = Object.freeze([...TOOL_NAMES])
export const READ_ONLY_TOOLS = Object.freeze(
  new Set(TOOL_NAMES.filter((name) => TOOL_ANNOTATIONS[name]?.readOnlyHint === true)),
)

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

/**
 * Resolve plugin configuration from OpenClaw's PluginApi shape (`api.pluginConfig`,
 * `api.config.plugins.entries.desk.config`, or a flat config object in lightweight hosts).
 */
export function resolveDeskOpenClawConfig(api) {
  const fromPluginConfig = api?.pluginConfig
  if (fromPluginConfig && typeof fromPluginConfig === "object") return fromPluginConfig
  const fromEntries = api?.config?.plugins?.entries?.[manifest.id]?.config
  if (fromEntries && typeof fromEntries === "object") return fromEntries
  const flat = api?.config
  if (
    flat &&
    typeof flat === "object" &&
    ("workspaceDir" in flat || "readOnly" in flat || "person" in flat)
  ) {
    return flat
  }
  return {}
}

function resolveWorkspaceDir({ context, config, env }) {
  return (
    nonEmptyString(context?.workspaceDir) ??
    nonEmptyString(config?.workspaceDir) ??
    nonEmptyString(env?.DESK_ROOT) ??
    process.cwd()
  )
}

function resolvePerson({ context, config, env }) {
  return (
    nonEmptyString(context?.person) ??
    nonEmptyString(config?.person) ??
    nonEmptyString(env?.DESK_PERSON) ??
    null
  )
}

function isReadOnly({ context, config }) {
  if (typeof context?.readOnly === "boolean") return context.readOnly
  return config?.readOnly === true
}

function parseDetails(result) {
  const firstText = result?.content?.find((item) => item?.type === "text" && typeof item.text === "string")?.text
  if (!firstText) return undefined
  try {
    return JSON.parse(firstText)
  } catch {
    return { text: firstText }
  }
}

function normalizeExecuteArgs(first, second, third) {
  if (typeof first === "string" || first === undefined) {
    return {
      input: second && typeof second === "object" ? second : {},
      signal: third,
    }
  }
  return {
    input: first && typeof first === "object" ? first : {},
    signal: second,
  }
}

function createDeskTool(name, { api, context, env }) {
  const config = resolveDeskOpenClawConfig(api)
  if (isReadOnly({ context, config }) && !READ_ONLY_TOOLS.has(name)) {
    return null
  }
  const deskRoot = resolveWorkspaceDir({ context, config, env })
  const person = resolvePerson({ context, config, env })
  const label = ACTION_TOOLS[name]?.title ?? name

  return {
    name,
    label,
    description: TOOL_DESCRIPTIONS[name],
    parameters: TOOL_INPUT_SCHEMAS[name],
    async execute(toolCallIdOrParams, maybeParams, maybeSignal) {
      const { input, signal } = normalizeExecuteArgs(toolCallIdOrParams, maybeParams, maybeSignal)
      const result = await callTool({
        deskRoot,
        name,
        input,
        person,
        signal: signal ?? context?.abortSignal,
        env,
      })
      const details = parseDetails(result)
      return {
        content: result.content,
        ...(details !== undefined ? { details } : {}),
        ...(result.isError ? { isError: true } : {}),
      }
    },
  }
}

export function createDeskOpenClawPlugin({ env = process.env } = {}) {
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    skillsDir: DESK_SKILLS_DIR,
    tools: OPENCLAW_DESK_TOOLS,
    register(api) {
      if (typeof api?.registerTool !== "function") {
        throw new TypeError("desk OpenClaw plugin requires api.registerTool(factory, options)")
      }
      for (const name of OPENCLAW_DESK_TOOLS) {
        api.registerTool(
          (context = {}) => createDeskTool(name, { api, context, env }),
          { name },
        )
      }
    },
  }
}

export default createDeskOpenClawPlugin()
