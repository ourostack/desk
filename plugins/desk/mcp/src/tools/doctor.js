import * as path from "node:path"
import { diagnosticFormat, previewRuntimeSnapshot } from "../runtime/preview-snapshot.js"
import { organizationFindings } from "../desk/organization.js"
import { operatorNames } from "../desk/naming.js"
import { personPrefix } from "../util/paths.js"
import { legacyLedgerPartitions, legacyLedgerSummary } from "../protected/legacy-ledger.js"
import { CARD_FRONTMATTER_REPAIR, findRepeatedKeyCards, repairRepeatedKeyCards } from "../desk/card-frontmatter-repair.js"
import { factoryStatus, factorySummary } from "./factory-context.js"
import { recentFailures } from "../runtime/desk-failure.js"
import { gitUpkeepFindings } from "../util/git-upkeep.js"
import { searchRouter } from "../search/files-router.js"

// Every code `organizationFindings` can return — printed in this fixed
// order regardless of which codes actually fired, so the section's shape is
// stable across desks and its absence lines read as "checked, found none"
// rather than "not checked".
export const ORGANIZATION_CODES = [
  "track_missing_scope",
  "track_operating_files_invalid",
  "track_person_name",
  "track_catch_all",
  "track_empty",
  "name_prompt_like",
  "name_credential_like",
  "name_shape",
  "loose_file",
  "duplicate_job",
  "stale_task",
  "stale_sibling_draft",
  "aging_snapshot",
  "stale_quarantine",
]

const ORGANIZATION_PATHS_SHOWN = 5

// Human-readable "Organization" section: count per code, first five paths
// per code (M4-3 brief). Printed even when clean, so a resuming agent can
// tell "checked, nothing to tidy" apart from "never checked".
// Exported for its tests.
export function organizationSection(findings) {
  // Every code `organizationFindings` returns is meant to be listed above (a test checks the list against the checks' source). A code
  // that is not gets its own group after the listed ones, so a new finding type can never make desk_doctor fail (`stale_quarantine` did).
  const byCode = new Map(ORGANIZATION_CODES.map((code) => [code, []]))
  for (const finding of findings) {
    if (!byCode.has(finding.code)) byCode.set(finding.code, [])
    byCode.get(finding.code).push(finding)
  }

  const lines = ["Organization"]
  if (findings.length === 0) {
    lines.push("  clean — no organization findings in this desk subtree")
    return lines.join("\n")
  }

  for (const [code, items] of byCode) {
    if (items.length === 0) continue
    lines.push(`  ${code}: ${items.length}`)
    for (const item of items.slice(0, ORGANIZATION_PATHS_SHOWN)) {
      const handle = item.handle === undefined ? "" : ` (handle ${item.handle})`
      lines.push(`    ${item.path}${handle} — ${item.hint}`)
    }
    if (items.length > ORGANIZATION_PATHS_SHOWN) {
      lines.push(`    ... and ${items.length - ORGANIZATION_PATHS_SHOWN} more`)
    }
  }
  return lines.join("\n")
}

// Organization checks need a real desk subtree to read, so they only run
// when a `deskRoot` is on hand and the caller didn't ask for the private,
// dependency-free `preview` snapshot (which must carry no workspace data).
// Both the no-deskRoot and preview paths stay fully synchronous, matching
// every existing caller of `doctorRuntime()` that reads its return value
// without awaiting it.
function collectOrganization({ deskRoot, person }) {
  if (typeof deskRoot !== "string" || deskRoot.trim() === "") return null
  const scanRoot = path.resolve(personPrefix(deskRoot, person))
  const findings = organizationFindings(deskRoot, {
    personPrefix: scanRoot,
    operatorNames: operatorNames(deskRoot),
  })
  return findings
}

export function doctorRuntime({ input, statusContext = {}, deskRoot, person = null, env = process.env, signal, spawnGit, schedulePush } = {}) {
  // `reindex` re-reads the desk into the session's search engine and answers once exact-word search is current.
  if (input?.reindex === true) return searchRouter(statusContext.search).reindex({ deskRoot, signal })
  if (input?.repair === CARD_FRONTMATTER_REPAIR) {
    return repairRepeatedKeyCards({ deskRoot, person, env, spawnGit, schedulePush, search: statusContext.search ?? null })
  }
  if (diagnosticFormat(input) === "preview") {
    return previewRuntimeSnapshot("ready")
  }
  const runtime = statusContext.runtime ?? {}

  const organizationResult = collectOrganization({ deskRoot, person })
  const organization = organizationResult ?? []
  const repeatedCards = organizationResult === null ? [] : findRepeatedKeyCards(deskRoot, { person })
  const repeatedSection = repeatedCards.length === 0
    ? null
    : [
      "Card frontmatter",
      ...repeatedCards.map((card) => `  ${card.displayPath} (handle ${card.handle}) — repeated frontmatter key; call desk_doctor with {"repair":"${CARD_FRONTMATTER_REPAIR}"} to repair safe duplicate keys`),
    ].join("\n")
  const gitUpkeep = organizationResult === null ? [] : gitUpkeepFindings(path.resolve(deskRoot))
  // The factory section, like the organization one, needs a bound desk.
  const factory = organizationResult === null ? null : factoryStatus({ env, deskRoot })
  // The retired manual ledger's leftover private partitions, counted and never opened (M3-12).
  const legacyLedger = legacyLedgerPartitions({ env })
  const failures = recentFailures()
  const sections = [
    "Desk MCP runtime dependencies are ready.",
    ...(failures.length === 0 ? [] : [["Recent Desk failures", ...failures.map(({ code, at, message }) => `  ${code} at ${at}: ${message}`)].join("\n")]),
    ...(gitUpkeep.length === 0 ? [] : [["Git", ...gitUpkeep.map(({ problem, fix }) => `  ${problem}. ${fix}.`)].join("\n")]),
    ...(organizationResult === null ? [] : [organizationSection(organization), repeatedSection, factorySummary(factory)]),
    legacyLedgerSummary(legacyLedger),
  ].filter((section) => section !== null)
  const summary = sections.join("\n\n")
  const remediation = [
    ...gitUpkeep.map(({ fix }) => `${fix}.`),
    ...(repeatedCards.length === 0 ? [] : [`Call desk_doctor with {"repair":"${CARD_FRONTMATTER_REPAIR}"} to repair repeated frontmatter keys in ${repeatedCards.map((card) => card.displayPath).join(", ")}.`]),
  ]

  return {
    status: "ok",
    mode: "healthy",
    reason: "ready",
    summary,
    runtime: {
      state: "ready",
      current_target: runtime.current_target ?? runtime.target,
      shipped_targets: runtime.shipped_targets ?? [],
      paths_checked: runtime.paths_checked ?? [],
      runtime_cache_path: runtime.runtime_cache_path ?? runtime.runtime_cache_dir,
      support_matrix_path: runtime.support_matrix_path,
    },
    organization,
    ...(gitUpkeep.length === 0 ? {} : { git_upkeep: gitUpkeep }),
    ...(factory === null ? {} : { factory }),
    legacy_work_ledger: legacyLedger,
    remediation,
  }
}
