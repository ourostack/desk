// Shared meetings in a Crew workspace: read-only layout check for `_shared/meetings/`.
//
// Uniform depth keeps recurring series and one-offs separate:
//   _shared/meetings/README.md
//   _shared/meetings/<series-or-bucket>/README.md
//   _shared/meetings/<series-or-bucket>/<YYYY-MM-DD>-<slug>/
//
// Missing `_shared/meetings/` is ok so existing workspaces without shared meetings stay green.

import { lstatSync, readdirSync } from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"

const MEETINGS = "_shared/meetings"
const SERIES_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const OCCURRENCE_NAME = /^\d{4}-\d{2}-\d{2}(?:-[a-z0-9][a-z0-9-]*)?$/u
const DATED_PREFIX = /^\d{4}-\d{2}-\d{2}(?:-|$)/u
const SERIES_FILES = new Set(["readme.md", "coverage.md", "source-index.json", "manifest.json"])

const notGit = (repo) => `Run this from the workspace clone or pass --repo <clone>. ${repo} is not inside a Git clone.`

function toplevel(repo) {
  if (typeof repo !== "string" || repo === "") return null
  const result = spawnSync("git", ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true })
  return result.status === 0 ? path.resolve(result.stdout.trim()) : null
}

function kindOf(file) {
  try {
    const stat = lstatSync(file)
    if (stat.isSymbolicLink()) return "link"
    return stat.isDirectory() ? "dir" : "file"
  } catch {
    return null
  }
}

function checkSeries(seriesDir, series, problems) {
  const entries = readdirSync(seriesDir).sort()
  const hasReadme = entries.some((entry) => entry.toLowerCase() === "readme.md" && kindOf(path.join(seriesDir, entry)) === "file")
  if (!hasReadme) {
    problems.push({
      kind: "series_missing_readme",
      path: `${MEETINGS}/${series}/`,
      why: "a meeting series or bucket folder needs a README.md index",
      fix: `Add ${MEETINGS}/${series}/README.md indexing the meetings in ${MEETINGS}/${series}/`,
    })
  }
  for (const entry of entries) {
    if (entry.startsWith(".")) continue
    const full = path.join(seriesDir, entry)
    const kind = kindOf(full)
    if (kind === "dir") {
      if (!OCCURRENCE_NAME.test(entry)) {
        problems.push({
          kind: "invalid_occurrence_name",
          path: `${MEETINGS}/${series}/${entry}/`,
          why: `an occurrence folder under ${MEETINGS}/${series}/ must follow <YYYY-MM-DD>-<slug> (or <YYYY-MM-DD>)`,
          fix: `Rename ${MEETINGS}/${series}/${entry}/ to ${MEETINGS}/${series}/<YYYY-MM-DD>-<slug>/ or move its files into the matching dated occurrence folder`,
        })
      }
      continue
    }
    if (kind === "file" && SERIES_FILES.has(entry.toLowerCase())) continue
    problems.push({
      kind: "series_stray_file",
      path: `${MEETINGS}/${series}/${entry}`,
      why: `only README.md, coverage.md, source-index.json, manifest.json and dotfiles belong at the series level of ${MEETINGS}/${series}/`,
      fix: `Move ${MEETINGS}/${series}/${entry} into ${MEETINGS}/${series}/<YYYY-MM-DD>-<slug>/ or remove it`,
    })
  }
}

function report(top, problems) {
  const lines = problems.map((problem) => `- ${problem.path}: ${problem.why}. Fix: ${problem.fix}`)
  const noun = problems.length === 1 ? "problem" : "problems"
  return { state: "problems", code: "layout_problems", repo: top, problems, message: `Fix ${problems.length} layout ${noun} under ${MEETINGS}/ so every meeting lives under <series-or-bucket>/<YYYY-MM-DD>-<slug>/.\n${lines.join("\n")}` }
}

/**
 * Check that `_shared/meetings/` (when present) follows `<series-or-bucket>/<YYYY-MM-DD>-<slug>/`
 * with a `README.md` index in each series or bucket.
 */
export function checkMeetings({ repo }) {
  const top = toplevel(repo)
  if (top === null) return { state: "not_git", code: "not_git", repo, message: notGit(repo) }
  const meetings = path.join(top, MEETINGS)
  const rootKind = kindOf(meetings)
  if (rootKind === null) {
    return { state: "ok", code: "layout_ok", repo: top, problems: [], message: `Next: nothing to do, because there is no ${MEETINGS}/ folder.` }
  }
  if (rootKind !== "dir") {
    return report(top, [{
      kind: "not_a_directory",
      path: MEETINGS,
      why: `${MEETINGS} must be a folder holding series and bucket directories, not a file or symbolic link`,
      fix: `Move or remove ${MEETINGS}, create ${MEETINGS}/ with a README.md index, and place meetings under ${MEETINGS}/<series-or-bucket>/<YYYY-MM-DD>-<slug>/`,
    }])
  }

  const problems = []
  for (const name of readdirSync(meetings).sort()) {
    if (name.startsWith(".")) continue
    const entryPath = path.join(meetings, name)
    const kind = kindOf(entryPath)
    if (kind !== "dir") {
      if (kind === "file" && name.toLowerCase() === "readme.md") continue
      problems.push({
        kind: "loose_file",
        path: `${MEETINGS}/${name}`,
        why: `only README.md and <series-or-bucket>/ folders belong at the root of ${MEETINGS}/`,
        fix: `Move ${MEETINGS}/${name} into ${MEETINGS}/<series-or-bucket>/<YYYY-MM-DD>-<slug>/ (use ${MEETINGS}/ad-hoc/ for a one-off) or remove it`,
      })
      continue
    }
    if (DATED_PREFIX.test(name)) {
      problems.push({
        kind: "dated_folder_at_root",
        path: `${MEETINGS}/${name}/`,
        why: `a dated meeting occurrence belongs inside a series or bucket folder, not directly under ${MEETINGS}/`,
        fix: `Move ${MEETINGS}/${name}/ into ${MEETINGS}/<series-or-bucket>/${name}/ (use ${MEETINGS}/ad-hoc/${name}/ for a one-off) and ensure that series folder has a README.md`,
      })
      continue
    }
    if (!SERIES_NAME.test(name)) {
      problems.push({
        kind: "invalid_series_name",
        path: `${MEETINGS}/${name}/`,
        why: "a meeting series or bucket folder must use lowercase kebab-case (such as weekly, eng, learn-and-share, ad-hoc, or customers)",
        fix: `Rename ${MEETINGS}/${name}/ to a lowercase kebab-case folder name matching ^[a-z0-9]+(?:-[a-z0-9]+)*$`,
      })
      continue
    }
    checkSeries(entryPath, name, problems)
  }

  if (problems.length === 0) {
    return { state: "ok", code: "layout_ok", repo: top, problems, message: `Next: nothing to do, because ${MEETINGS}/ is laid out correctly.` }
  }
  return report(top, problems)
}
