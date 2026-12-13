// Makes every agent commit traceable to its session. Desk's Copilot session start installs three git hooks in the repository the
// session works in (worktrees share the repository's hooks folder, so one install covers them all):
//   - `prepare-commit-msg` appends `Session: <id>` to the message, with `git interpret-trailers`, so a message that already has a
//     Session trailer is left alone, and so is a merge, a squash or a fixup/squash/amend! commit;
//   - `commit-msg` removes `Co-authored-by` lines that name an AI tool or a bot, but only in a repository that has
//     `.github/scripts/attribution.mjs` (one that rejects AI attribution), so no one needs a force-push to fix a commit;
//   - `pre-push` refuses non-fast-forward agent force pushes to branches with an open pull request (or unknown open-PR status)
//     unless explicitly authorized via `DESK_ALLOW_OPEN_PR_FORCE_PUSH`, and prints one warning when the branch tip on the remote
//     carries a different session's trailer.
// The id is `COPILOT_AGENT_SESSION_ID`, else `AGENCY_SESSION_ID`. With neither set (a person committing or pushing) the hooks do nothing, so a
// hooks folder shared with a person's own commits is safe.
//
// Install rules match the card guard (desk/card-commit-guard.js): the folder is the one git resolves (`core.hooksPath` is respected),
// a hook that is not Desk's is kept as `<name>.desk-chained` and runs after Desk's, a tracked `core.hooksPath` is never modified, and
// installing again with the current text changes nothing. A `Session:` trailer matches none of the attribution checks (they look
// for `Co-authored-by`, `Generated with` and `...-by:` lines that name an AI tool or a bot).

import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import * as path from "node:path"

const SESSION_MARKER = "# desk-session-trailer"
const HOOK_VERSION = 3
const CHAINED_SUFFIX = ".desk-chained"
const GIT_TIMEOUT_MS = 5000

// Shell built-ins only on the usual path: every program a hook starts costs a process, and a hook runs on every commit and push.
const SESSION_ID = `sid="\${COPILOT_AGENT_SESSION_ID:-\${AGENCY_SESSION_ID:-}}"
case "$sid" in *[![:graph:]]*) sid=$(printf '%s' "$sid" | tr -d '\\r\\n') ;; esac`

const chainTail = (name, withStdin) => `chained="\${0%/*}/${name}${CHAINED_SUFFIX}"
if [ -x "$chained" ] && ! grep -q '${SESSION_MARKER}' "$chained" 2>/dev/null; then
${withStdin ? `  printf '%s' "$input" | "$chained" "$@"` : `  "$chained" "$@"`}
  exit $?
fi
exit 0
`

// A second Desk copy reached through another tool's chain (a hook moved aside and chained back here) must not run or chain again.
const header = (name) => `#!/bin/sh
${SESSION_MARKER} ${name} v${HOOK_VERSION}
# Installed by Desk (and rewritten by it when it changes). A hook that was here before is kept as ${name}${CHAINED_SUFFIX} and runs after this one.
[ -z "\${DESK_SESSION_TRAILER_ACTIVE_${name.replace(/-/gu, "_")}:-}" ] || exit 0
export DESK_SESSION_TRAILER_ACTIVE_${name.replace(/-/gu, "_")}=1
`

/** The `prepare-commit-msg` hook text. */
function prepareCommitMsgScript() {
  return `${header("prepare-commit-msg")}${SESSION_ID}
add_session() {
  [ -n "$sid" ] || return 0
  case "\${2:-}" in merge|squash) return 0 ;; esac
  read -r first < "$1" 2>/dev/null
  case "$first" in fixup!*|squash!*|amend!*) return 0 ;; esac
  git interpret-trailers --in-place --if-exists doNothing --trailer "Session: $sid" "$1" 2>/dev/null
  return 0
}
add_session "$@"
${chainTail("prepare-commit-msg", false)}`
}

// Runs the repository's own attribution checker (`findings`), so the hook removes exactly the Co-authored-by lines that checker rejects
// and keeps a person's. Written without single quotes: it sits inside a single-quoted shell word.
const STRIP_SCRIPT = [
  'import{readFileSync,writeFileSync}from"node:fs";import{resolve}from"node:path";import{pathToFileURL}from"node:url";',
  'const f=process.argv[1];',
  'const{findings}=await import(pathToFileURL(resolve(".github/scripts/attribution.mjs")).href);',
  'const text=readFileSync(f,"utf8");',
  'const drop=new Set(findings(text).filter(x=>x.reason.startsWith("Co-authored-by")).map(x=>x.line));',
  'if(drop.size)writeFileSync(f,text.split(/\\r?\\n/).filter((_,i)=>!drop.has(i+1)).join("\\n"));',
].join("")

/**
 * The `commit-msg` hook text. A foreign `commit-msg` hook runs first, and keeps its failure; then, in a repository with
 * `.github/scripts/attribution.mjs`, the final message loses the Co-authored-by lines that checker rejects. A failed check refuses the commit.
 */
function commitMsgScript() {
  return `${header("commit-msg")}chained="\${0%/*}/commit-msg${CHAINED_SUFFIX}"
if [ -x "$chained" ] || { [ -e "$chained" ] && [ ! -r "$chained" ]; }; then
  if [ ! -f "$chained" ] || [ ! -r "$chained" ]; then
    echo "Desk commit-msg: could not read $chained to see whether it is Desk's own hook, so the commit is refused." >&2
    exit 1
  fi
  is_desk=0
  first=1
  if ! while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in *'${SESSION_MARKER}'*) is_desk=1; break ;; esac
    if [ "$first" -eq 1 ]; then
      first=0
      case "$line" in '#'*) ;; *) break ;; esac
    fi
  done < "$chained"; then
    echo "Desk commit-msg: could not read $chained to see whether it is Desk's own hook, so the commit is refused." >&2
    exit 1
  fi
  if [ "$is_desk" -eq 0 ]; then "$chained" "$@" || exit $?; fi
fi
[ -f .github/scripts/attribution.mjs ] || exit 0
if ! node --input-type=module -e '${STRIP_SCRIPT}' "$1"; then
  echo "Desk commit-msg: could not check this commit message against .github/scripts/attribution.mjs (is node installed?), so the commit is refused. Remove any AI Co-authored-by line by hand." >&2
  exit 1
fi
exit 0
`
}

// Step 1 of the non-fast-forward agent push check: validates the remote URL and unconditional DESK_ALLOW_OPEN_PR_FORCE_PUSH.
// Exits 0 if explicitly allowed, 2 (printing repoArg) if gh open-PR lookup is needed, or 1 (printing refusal on stderr).
// Written without single quotes so it sits inside a single-quoted shell word.
const FORCE_PUSH_PRE_CHECK_SCRIPT = [
  'const url=String(process.argv[1]||"").trim();',
  'const br=String(process.argv[2]||"").trim();',
  'const lead="Run git rm --cached <path>, commit the removal, and run a normal git push instead of force-pushing.";',
  'let host="",rest="";',
  'const pm=/^(?:https?|ssh|git):\\/\\/(?:[^\\/@]+@)?([^\\/:]+)(?::\\d+)?\\/(.+)$/i.exec(url);',
  'if(pm){host=pm[1].toLowerCase();rest=pm[2];}else{const sm=/^(?:[^\\/@]+@)?([^\\/:]+):(.+)$/i.exec(url);if(sm){host=sm[1].toLowerCase();rest=sm[2];}}',
  'if(host==="ssh.github.com")host="github.com";',
  'const segs=rest.split(/[?#]/)[0].replace(/^\\/+|\\/+$/g,"").split("/").filter(Boolean);',
  'const okHost=host==="github.com"||host.endsWith(".ghe.com");',
  'const own=segs[0]||"",rep=(segs[1]||"").replace(/\\.git$/i,"");',
  'if(!okHost||!own||!rep||!/^[A-Za-z0-9._-]+$/.test(own)||!/^[A-Za-z0-9._-]+$/.test(rep)||!br){',
  'process.stderr.write(lead+" Desk refused this non-fast-forward push to branch "+(br||"<unknown>")+" because the destination repository could not be resolved for open-PR lookup. Set DESK_ALLOW_OPEN_PR_FORCE_PUSH to the exact <owner>/<repo>:<branch> only if the operator explicitly approved it.\\n");process.exit(1);}',
  'const repoArg=host==="github.com"?own+"/"+rep:host+"/"+own+"/"+rep;',
  'const allowRaw=String(process.env.DESK_ALLOW_OPEN_PR_FORCE_PUSH||"");',
  'for(const item of allowRaw.split(/[\\s,]+/).map(s=>s.trim()).filter(Boolean)){',
  'if(item.includes("*"))continue;const c=item.indexOf(":");if(c<=0||c===item.length-1)continue;',
  'const rp=item.slice(0,c).split("/");let ah="github.com",ao="",ar="";',
  'if(rp.length===2){ao=rp[0];ar=rp[1];}else if(rp.length===3){ah=rp[0];ao=rp[1];ar=rp[2];}else continue;',
  'ah=ah.toLowerCase();ao=ao.toLowerCase();ar=ar.replace(/\\.git$/i,"").toLowerCase();',
  'const bp=item.slice(c+1);const h=bp.lastIndexOf("#");',
  'if(!(h>0&&/^\\d+$/.test(bp.slice(h+1)))&&ah===host&&ao===own.toLowerCase()&&ar===rep.toLowerCase()&&bp===br)process.exit(0);}',
  'process.stdout.write(repoArg);process.exit(2);',
].join("")

// Step 2 of the non-fast-forward agent push check: inspects gh pr list output and PR-scoped allowances; fails closed.
const FORCE_PUSH_EVAL_SCRIPT = [
  'const repoArg=String(process.argv[1]||"");',
  'const br=String(process.argv[2]||"");',
  'const rc=Number(process.argv[3]);',
  'const out=String(process.argv[4]||"");',
  'const lead="Run git rm --cached <path>, commit the removal, and run a normal git push instead of force-pushing.";',
  'const deny=(body)=>{process.stderr.write(lead+" "+body+"\\n");process.exit(1);};',
  'if(rc!==0){',
  'const d=(out.replace(/[\\r\\n]+/g," ").trim()||("gh exited "+rc)).slice(0,160);',
  'deny("Desk refused this non-fast-forward push to "+repoArg+" branch "+br+" because open-PR status is unknown ("+d+"). If the operator explicitly approved this exact force push, have them set DESK_ALLOW_OPEN_PR_FORCE_PUSH=\\""+repoArg+":"+br+"\\".");}',
  'let prs;try{prs=JSON.parse(out);}catch{prs=null;}',
  'if(!Array.isArray(prs)){deny("Desk refused this non-fast-forward push to "+repoArg+" branch "+br+" because open-PR lookup returned unreadable output. If the operator explicitly approved this exact force push, have them set DESK_ALLOW_OPEN_PR_FORCE_PUSH=\\""+repoArg+":"+br+"\\".");}',
  'const open=prs.filter(p=>p&&typeof p==="object"&&(typeof p.headRefName!=="string"||p.headRefName===br));',
  'if(open.length===0)process.exit(0);',
  'const segs=repoArg.split("/");',
  'const host=(segs.length===3?segs[0]:"github.com").toLowerCase();',
  'const own=(segs.length===3?segs[1]:segs[0]||"").toLowerCase();',
  'const rep=(segs.length===3?segs[2]:segs[1]||"").toLowerCase();',
  'const allowedPrs=new Set();',
  'for(const item of String(process.env.DESK_ALLOW_OPEN_PR_FORCE_PUSH||"").split(/[\\s,]+/).map(s=>s.trim()).filter(Boolean)){',
  'if(item.includes("*"))continue;const c=item.indexOf(":");if(c<=0||c===item.length-1)continue;',
  'const rp=item.slice(0,c).split("/");let ah="github.com",ao="",ar="";',
  'if(rp.length===2){ao=rp[0];ar=rp[1];}else if(rp.length===3){ah=rp[0];ao=rp[1];ar=rp[2];}else continue;',
  'const bp=item.slice(c+1);const h=bp.lastIndexOf("#");',
  'if(h>0&&/^\\d+$/.test(bp.slice(h+1))&&ah.toLowerCase()===host&&ao.toLowerCase()===own&&ar.replace(/\\.git$/i,"").toLowerCase()===rep&&bp.slice(0,h)===br)allowedPrs.add(Number(bp.slice(h+1)));}',
  'if(allowedPrs.size>0&&open.every(p=>allowedPrs.has(Number(p.number))))process.exit(0);',
  'const list=open.map(p=>p.url?"#"+p.number+" ("+p.url+")":"#"+p.number).join(", ");',
  'deny("Desk refused this non-fast-forward push to "+repoArg+" branch "+br+" because open PR "+list+" uses that branch. If the operator explicitly approved this exact force push, have them set DESK_ALLOW_OPEN_PR_FORCE_PUSH=\\""+repoArg+":"+br+"\\".");',
].join("")

/** The `pre-push` hook text. */
function prePushScript() {
  return `${header("pre-push")}${SESSION_ID}
nl='
'
input=""
while IFS= read -r line || [ -n "$line" ]; do input="$input$line$nl"; done
guard_open_pr_force_push() {
  [ -n "$sid" ] || return 0
  remote_name="\${1:-}"
  remote_url="\${2:-}"
  [ -n "$remote_url" ] || remote_url=$(git remote get-url --push "$remote_name" 2>/dev/null || git remote get-url "$remote_name" 2>/dev/null)
  printf '%s' "$input" | while read -r _ local_sha remote_ref remote_sha; do
    case "$remote_sha" in ""|*[!0]*) ;; *) continue ;; esac
    case "$local_sha" in ""|*[!0]*) ;; *) continue ;; esac
    [ -n "$remote_sha" ] && [ -n "$local_sha" ] || continue
    case "$remote_ref" in refs/heads/*) ;; *) continue ;; esac
    if git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then continue; fi
    remote_branch=\${remote_ref#refs/heads/}
    repo_arg=$(node -e '${FORCE_PUSH_PRE_CHECK_SCRIPT}' "$remote_url" "$remote_branch")
    pre_rc=$?
    if [ "$pre_rc" -eq 0 ]; then continue; fi
    if [ "$pre_rc" -ne 2 ]; then exit 1; fi
    gh_out=$(gh pr list --repo "$repo_arg" --head "$remote_branch" --state open --json number,url,headRefName 2>&1)
    gh_rc=$?
    if ! node -e '${FORCE_PUSH_EVAL_SCRIPT}' "$repo_arg" "$remote_branch" "$gh_rc" "$gh_out"; then
      exit 1
    fi
  done
  return $?
}
guard_open_pr_force_push "$@" || exit $?
warn_other_session() {
  [ -n "$sid" ] || return 0
  printf '%s' "$input" | while read -r _ _ remote_ref remote_sha; do
    case "$remote_sha" in ""|*[!0]*) ;; *) continue ;; esac
    [ -n "$remote_sha" ] || continue
    remote_branch=\${remote_ref#refs/heads/}
    case "$remote_branch" in main|master) continue ;; esac
    other=$(git log -1 --format='%(trailers:key=Session,valueonly,separator=%x2C)' "$remote_sha" 2>/dev/null)
    [ -n "$other" ] && [ "$other" != "$sid" ] || continue
    echo "Warning: the latest commit on $remote_ref was made by session $other, and this is session $sid. Another session may be working on that branch; check before pushing more commits there." >&2
  done
  return 0
}
warn_other_session
${chainTail("pre-push", true)}`
}

const git = (spawnGit, cwd, args) => spawnGit("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true })

function installHook(dir, name, wanted) {
  const file = path.join(dir, name)
  let chained = false
  let state = "installed"
  if (existsSync(file)) {
    const current = readFileSync(file, "utf8")
    if (current.includes(SESSION_MARKER)) {
      if (current === wanted) {
        chmodSync(file, 0o755)
        return { name, state: "current" }
      }
      state = "updated"
    } else {
      const chainedFile = `${file}${CHAINED_SUFFIX}`
      if (existsSync(chainedFile)) renameSync(chainedFile, `${chainedFile}.bak-${new Date().toISOString().replace(/\D/gu, "").slice(0, 14)}`)
      renameSync(file, chainedFile)
      chained = true
    }
  } else {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(file, wanted)
  chmodSync(file, 0o755)
  return chained ? { name, state, chained } : { name, state }
}

/**
 * Installs the session-trailer hooks for the repository containing `folder`. Returns `{ state, hooks?, reason? }`: "skipped" (not a git
 * repository), "tracked" (`core.hooksPath` holds tracked files, so nothing was changed), "failed" (with the reason) or "ok" with the
 * per-hook result (`installed`, `updated`, `current`). Never throws.
 */
export function installSessionTrailerHooks(folder, { spawnGit = spawnSync } = {}) {
  try {
    const hooksPath = git(spawnGit, folder, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"])
    if (hooksPath.status !== 0 || hooksPath.stdout.trim() === "") return { state: "skipped", reason: "not a git repository" }
    const dir = hooksPath.stdout.trim()
    const tracked = git(spawnGit, folder, ["ls-files", "--", dir])
    if (tracked.status === 0 && tracked.stdout.trim() !== "") return { state: "tracked", reason: `core.hooksPath (${dir}) holds tracked files, so Desk left it alone` }
    return {
      state: "ok",
      hooks: [installHook(dir, "prepare-commit-msg", prepareCommitMsgScript()), installHook(dir, "commit-msg", commitMsgScript()), installHook(dir, "pre-push", prePushScript())],
    }
  } catch (error) {
    return { state: "failed", reason: error.message }
  }
}
