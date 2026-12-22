// friction_rollup — scan open friction across `_meta/_friction/*.md`, `<track>/_friction/*.md` (excluding `_archive/`), `_meta/friction.md`
// and `_meta/improvement/*.md`, optionally reconcile linked GitHub issues/PRs via one batched GraphQL query per repo,
// cluster remaining items by root cause, and optionally apply reconciliation or archive an entry-only cluster.

import { deskRelativePath, personPrefix } from "../util/paths.js"
import { rollupFriction } from "../desk/friction-rollup.js"

export const FRICTION_ROLLUP_FIELDS = [
  "reconcile",
  "apply",
  "archive_cluster",
  "resolution",
  "min_cluster_size",
  "max_open_items",
  "max_age_hours",
  "limit",
]

function prefixOf(deskRoot, person) {
  return deskRelativePath(deskRoot, personPrefix(deskRoot, person))
}

function assertBooleanOrUndefined(name, value) {
  if (value !== undefined && typeof value !== "boolean") {
    throw Object.assign(new Error(`friction_rollup: Pass \`${name}\` as true or false: \`${name}\` must be a boolean`), { code: "friction_rollup_invalid_flag" })
  }
}

function assertPositiveIntOrUndefined(name, value, max) {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > max)) {
    throw Object.assign(new Error(`friction_rollup: Pass \`${name}\` as an integer from 1 to ${max}: \`${name}\` is out of range`), { code: "friction_rollup_invalid_number" })
  }
}

export async function friction_rollup({
  deskRoot,
  input,
  person = null,
  search,
  env = process.env,
  now,
  signal,
  graphqlRunner,
  spawnGit,
  schedulePush,
}) {
  const values = input ?? {}
  assertBooleanOrUndefined("reconcile", values.reconcile)
  assertBooleanOrUndefined("apply", values.apply)
  assertPositiveIntOrUndefined("min_cluster_size", values.min_cluster_size, 100)
  assertPositiveIntOrUndefined("max_open_items", values.max_open_items, 1000)
  assertPositiveIntOrUndefined("max_age_hours", values.max_age_hours, 24 * 365)
  assertPositiveIntOrUndefined("limit", values.limit, 200)
  if (values.archive_cluster !== undefined && (typeof values.archive_cluster !== "string" || values.archive_cluster.trim() === "")) {
    throw Object.assign(new Error("friction_rollup: Pass `archive_cluster` as a cluster_id string from friction_rollup"), { code: "friction_rollup_invalid_archive_cluster" })
  }
  if (values.resolution !== undefined && (typeof values.resolution !== "string" || values.resolution.trim() === "")) {
    throw Object.assign(new Error("friction_rollup: Pass `resolution` as a non-empty string with a PR URL or one-line disposition"), { code: "friction_rollup_invalid_resolution" })
  }
  if (values.archive_cluster !== undefined && values.apply !== true) {
    return {
      status: "refused",
      code: "archive_requires_apply",
      message: "Call friction_rollup with apply: true, archive_cluster and resolution to archive an entry-only cluster.",
    }
  }
  const prefix = prefixOf(deskRoot, person)
  return rollupFriction({
    deskRoot,
    personPrefix: prefix,
    reconcile: values.reconcile === true,
    apply: values.apply === true,
    archiveCluster: values.archive_cluster ?? null,
    resolution: values.resolution ?? null,
    minClusterSize: values.min_cluster_size,
    maxOpenItems: values.max_open_items,
    maxAgeHours: values.max_age_hours,
    limit: values.limit,
    env,
    now,
    signal,
    graphqlRunner,
    spawnGit,
    schedulePush,
    search,
  })
}
