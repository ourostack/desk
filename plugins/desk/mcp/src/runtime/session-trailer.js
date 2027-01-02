// Makes every agent commit traceable to its session. Desk's Copilot session start installs three git hooks in the repository the
// session works in (worktrees share the repository's hooks folder, so one install covers them all):
//   - `prepare-commit-msg` appends `Session: <id>` to the message, with `git interpret-trailers`, so a message that already has a
//     Session trailer is left alone, and so is a merge, a squash or a fixup/squash/amend! commit;
//   - `commit-msg` removes `Co-authored-by` lines that name an AI tool or a bot, but only in a repository that has
//     `.github/scripts/attribution.mjs` (one that rejects AI attribution), so no one needs a force-push to fix a commit;
//   - `pre-push` prints a note on a non-fast-forward agent push to main, master or a branch with an open pull request (or when that
//     can't be looked up), with the command that puts the branch back; `DESK_ALLOW_OPEN_PR_FORCE_PUSH` naming the branch keeps it
//     quiet. The push goes ahead (`content-routing`, "Show, and let them choose"). It also prints one warning when the branch tip on the remote
//     carries a different session's trailer.
// The id is `COPILOT_AGENT_SESSION_ID`, else `AGENCY_SESSION_ID`. With neither set (a person committing or pushing) the hooks do nothing, so a
// hooks folder shared with a person's own commits is safe.
//
// Install rules match the card guard (desk/card-commit-guard.js): the folder is the one git resolves (`core.hooksPath` is respected),
// a hook that is not Desk's is kept as `<name>.desk-chained` and runs after Desk's, a tracked `core.hooksPath` is never modified, and
// installing again with the current text changes nothing. A `Session:` trailer matches none of the attribution checks (they look
// for `Co-authored-by`, `Generated with` and `...-by:` lines that name an AI tool or a bot).

import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs"
import * as path from "node:path"

import { hookTrackingFailure, readHookTracking, writeHookAtomic } from "../util/write-hook.js"

const SESSION_MARKER = "# desk-session-trailer"
const HOOK_VERSION = 6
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
 * `.github/scripts/attribution.mjs`, the final message loses the Co-authored-by lines that checker rejects. When that check can't run, the commit goes ahead with a note.
 */
function commitMsgScript() {
  return `${header("commit-msg")}chained="\${0%/*}/commit-msg${CHAINED_SUFFIX}"
unread() { echo "Desk commit-msg: could not read $chained, so that hook did not run on this commit. Make it a readable, executable file, then run git commit --amend --no-edit to run it." >&2; }
if [ -x "$chained" ] || { [ -e "$chained" ] && [ ! -r "$chained" ]; }; then
  # Desk's own hook, chained by an older install, would run itself without end, so a hook Desk can't read isn't run.
  if [ ! -f "$chained" ] || [ ! -r "$chained" ]; then
    unread
  else
    is_desk=0
    first=1
    if ! while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in *'${SESSION_MARKER}'*) is_desk=1; break ;; esac
      if [ "$first" -eq 1 ]; then
        first=0
        case "$line" in '#'*) ;; *) break ;; esac
      fi
    done < "$chained"; then
      unread
      is_desk=1
    fi
    if [ "$is_desk" -eq 0 ]; then "$chained" "$@" || exit $?; fi
  fi
fi
[ -f .github/scripts/attribution.mjs ] || exit 0
if ! node --input-type=module -e '${STRIP_SCRIPT}' "$1"; then
  echo "Desk commit-msg: could not check this commit message against .github/scripts/attribution.mjs (is node installed?), so it was committed unchecked. If it has an AI Co-authored-by line and nobody has pulled it yet, take the line out with git commit --amend." >&2
fi
exit 0
`
}

// Non-fast-forward agent push note: resolves destination repo, checks exact DESK_ALLOW_OPEN_PR_FORCE_PUSH, notes
// default branches, prepares host-scoped gh env (including ~/.local/bin wrapper PATH preference, GH_HOST,
// GH_ENTERPRISE_TOKEN, and COPILOT_GH_ACCOUNT_<encoded_host>_* for *.ghe.com), probes destination open PRs and
// same-host fork/upstream open PRs, stays quiet for single-writer open PRs targeting a verified REBASE merge queue when remote
// HEAD matches the PR head OID, and says so when it can't look one up. It always exits 0. Written without single quotes so it sits inside a
// single-quoted shell word.
const FORCE_PUSH_NOTE_SCRIPT = [
  'const cp=require("node:child_process"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
  'const url=String(process.argv[1]||"").trim(),br=String(process.argv[2]||"").trim(),rsha=String(process.argv[3]||"").trim();',
  'const note=(why)=>{const undo=repo&&/^[0-9a-f]{40,64}$/i.test(rsha)?"To put it back, first check nobody has pushed since, then run:\\ngh api"+(repo.host==="github.com"?"":" --hostname "+repo.host)+" --method PATCH \\x27repos/"+repo.nwo+"/git/refs/heads/"+br.split("/").map(encodeURIComponent).join("/").replaceAll("\\x27","%27")+"\\x27 -f sha="+rsha+" -F force=true\\n":"";process.stderr.write("Make sure this force push dropped nobody\\x27s commits. It rewrites "+(repo?repo.repoArg+" ":"")+"branch "+(br||"<unknown>")+", and "+why+".\\nIf it goes through, commits the new history leaves out are gone from the branch, other people\\x27s included, and review comments on them come loose. If it is rejected, nothing changed and there is nothing to undo.\\n"+undo+"Next time, a normal push keeps the history: merge the base branch, or add a commit (for a stray file, git rm --cached <path>). If the PR\\x27s merge queue rebases, it drops merge commits, so rebase on the base branch instead, and push with --force-with-lease=<branch>:<the commit you last pushed>. If that push is rejected, open a replacement PR from a fresh branch.\\n");process.exit(0);};',
  'const plat=process.platform,isWin=plat==="win32";',
  'const eg=(e,n)=>{if(typeof e[n]==="string")return e[n];if(!isWin)return "";const l=n.toLowerCase();const k=Object.keys(e).find(c=>c.toLowerCase()===l);return k&&typeof e[k]==="string"?e[k]:"";};',
  'const ed=(e,n)=>{if(!isWin){delete e[n];return;}const l=n.toLowerCase();for(const k of Object.keys(e))if(k.toLowerCase()===l)delete e[k];};',
  'const es=(e,n,v)=>{if(isWin)ed(e,n);e[n]=v;};',
  'const mkRepo=(h,o,r)=>{const ch=String(h||"").toLowerCase(),co=String(o||"").trim(),cr=String(r||"").trim().replace(/\\.git$/i,"");if((ch!=="github.com"&&!ch.endsWith(".ghe.com"))||!co||!cr||!/^[A-Za-z0-9._-]+$/.test(co)||!/^[A-Za-z0-9._-]+$/.test(cr))return null;const nwo=co+"/"+cr;return{host:ch,owner:co,repo:cr,nwo,repoArg:ch==="github.com"?nwo:ch+"/"+nwo};};',
  'const parseRemote=(u)=>{const t=String(u||"").trim();if(!t)return null;let h="",rest="";const pm=/^(?:https?|ssh|git):\\/\\/(?:[^\\/@]+@)?([^\\/:]+)(?::\\d+)?\\/(.+)$/i.exec(t);if(pm){h=pm[1].toLowerCase();rest=pm[2];}else{const sm=/^(?:[^\\/@]+@)?([^\\/:]+):(.+)$/i.exec(t);if(!sm)return null;h=sm[1].toLowerCase();rest=sm[2];}if(h==="ssh.github.com")h="github.com";const segs=rest.split(/[?#]/)[0].replace(/^\\/+|\\/+$/g,"").split("/").filter(Boolean);return segs.length>=2?mkRepo(h,segs[0],segs[1]):null;};',
  'const repo=parseRemote(url);',
  'if(!repo||!br)note("Desk couldn\\x27t tell which repository it goes to, so it couldn\\x27t look for an open PR");',
  'const allow=[];',
  'for(const item of eg(process.env,"DESK_ALLOW_OPEN_PR_FORCE_PUSH").split(/[\\s,]+/).map(s=>s.trim()).filter(Boolean)){',
  'if(item.includes("*"))continue;const c=item.indexOf(":");if(c<=0||c===item.length-1)continue;',
  'const rp=item.slice(0,c).split("/");let ah="github.com",ao="",ar="";',
  'if(rp.length===2){ao=rp[0];ar=rp[1];}else if(rp.length===3){ah=rp[0];ao=rp[1];ar=rp[2];}else continue;',
  'const bp=item.slice(c+1),h=bp.lastIndexOf("#");let b=bp,pn=null;',
  'if(h>0&&/^\\d+$/.test(bp.slice(h+1))){b=bp.slice(0,h);pn=Number(bp.slice(h+1));}',
  'if(b)allow.push({host:ah.toLowerCase(),owner:ao.toLowerCase(),repo:ar.replace(/\\.git$/i,"").toLowerCase(),branch:b,prNumber:pn});}',
  'const matchAllow=(r,b)=>allow.filter(a=>a.host===r.host&&a.owner===r.owner.toLowerCase()&&a.repo===r.repo.toLowerCase()&&a.branch===b);',
  'if(matchAllow(repo,br).some(a=>a.prNumber===null))process.exit(0);',
  'if(br.toLowerCase()==="main"||br.toLowerCase()==="master")note("everyone who works on the repository builds on it");',
  'const home=(isWin?(eg(process.env,"USERPROFILE").trim()||eg(process.env,"HOME").trim()):eg(process.env,"HOME").trim())||os.homedir();',
  'const enc=(s)=>{let o="";for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);if((c>=48&&c<=57)||(c>=65&&c<=90)||(c>=97&&c<=122))o+=s[i];else if(c>=32&&c<127)o+="_"+c.toString(16).toUpperCase().padStart(2,"0")+"_";else return "";}return o;};',
  'const ghCfg=()=>{const x=eg(process.env,"GH_CONFIG_DIR").trim();if(x)return x;const xg=eg(process.env,"XDG_CONFIG_HOME").trim();if(xg)return path.join(xg,"gh");if(isWin){const ad=eg(process.env,"APPDATA").trim();if(ad)return path.join(ad,"GitHub CLI");}return path.join(home,".config","gh");};',
  'const activeLogin=(h)=>{let fd,raw=null;try{fd=fs.openSync(path.join(ghCfg(),"hosts.yml"),"r");const b=Buffer.alloc(65536);raw=b.toString("utf8",0,fs.readSync(fd,b,0,65536,0));}catch{return "";}finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}}let ih=false,ci=null;for(const l of raw.split(/\\r?\\n/)){const t=l.trim();if(!t||t.startsWith("#"))continue;const ind=l.length-l.trimStart().length;if(ind===0){ih=false;ci=null;if(t.endsWith(":")){const k=t.slice(0,-1).trim().replace(/^["\\x27]|["\\x27]$/g,"");ih=k.toLowerCase()===h;}continue;}if(!ih)continue;if(ci===null)ci=ind;if(ind!==ci)continue;const m=/^user:\\s*(.+)$/.exec(t);if(m)return m[1].replace(/\\s+#.*$/,"").trim().replace(/^["\\x27]|["\\x27]$/g,"");}return "";};',
  'const copilotTok=(h,own)=>{const eh=enc(h);if(!eh)return "";const pfx="COPILOT_GH_ACCOUNT_"+eh+"_",pl=pfx.toLowerCase(),cs=[];for(const[k,v]of Object.entries(process.env)){if(typeof v!=="string"||!v.trim())continue;if(!(isWin?k.toLowerCase().startsWith(pl):k.startsWith(pfx)))continue;const suf=k.slice(pfx.length);if(/^(?:[A-Za-z0-9]|_(?:2D|5F|2E|5B|5D)_)+$/i.test(suf))cs.push({suf,v:v.trim()});}if(cs.length===0)return "";if(cs.length===1)return cs[0].v;for(const lg of[activeLogin(h),own].filter(Boolean)){const el=enc(lg);if(!el)continue;const ex=cs.filter(c=>c.suf===el);if(ex.length===1)return ex[0].v;const fl=cs.filter(c=>c.suf.toLowerCase()===el.toLowerCase());if(fl.length===1)return fl[0].v;}return "";};',
  'const ghEnv={...process.env};',
  'const lb=path.join(home,".local","bin");',
  'const isShb=(f)=>{let fd;try{if(!fs.statSync(f).isFile())return false;fd=fs.openSync(f,"r");const b=Buffer.alloc(2);return fs.readSync(fd,b,0,2,0)===2&&b[0]===35&&b[1]===33;}catch{return false;}finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}}};',
  'const hasLb=isWin?(["gh.exe","gh.com","gh.cmd","gh.bat"].some(n=>{try{return fs.statSync(path.join(lb,n)).isFile();}catch{return false;}})||isShb(path.join(lb,"gh"))):(()=>{const f=path.join(lb,"gh");try{if(!fs.statSync(f).isFile())return false;fs.accessSync(f,fs.constants.X_OK);return true;}catch{return false;}})();',
  'if(hasLb){const pk=isWin?(Object.keys(ghEnv).find(k=>k.toLowerCase()==="path")||"Path"):"PATH";const dl=isWin?";":":";const nm=s=>{const t=s.replace(/[\\\\/]+$/,"");return isWin?t.toLowerCase():t;};const tn=nm(lb);const rest=String(ghEnv[pk]||"").split(dl).filter(e=>e&&nm(e)!==tn);ghEnv[pk]=[lb,...rest].join(dl);}',
  'const incH=eg(process.env,"GH_HOST").trim().toLowerCase();',
  'if(repo.host==="github.com"){if(incH&&incH!=="github.com")es(ghEnv,"GH_HOST","github.com");}else{es(ghEnv,"GH_HOST",repo.host);const ent=eg(process.env,"GH_ENTERPRISE_TOKEN").trim()||eg(process.env,"GITHUB_ENTERPRISE_TOKEN").trim();const tok=ent||copilotTok(repo.host,repo.owner);if(tok){es(ghEnv,"GH_ENTERPRISE_TOKEN",tok);ed(ghEnv,"GITHUB_TOKEN");if(repo.host.endsWith(".ghe.com"))es(ghEnv,"GH_TOKEN",tok);else ed(ghEnv,"GH_TOKEN");}else if(incH!==repo.host){ed(ghEnv,"GH_TOKEN");ed(ghEnv,"GITHUB_TOKEN");}}',
  'const clean=(r)=>(r&&r.error&&(r.error.code||r.error.message)||String(r&&r.stderr||"").trim()||("gh exited "+(r&&r.status))).replace(/https?:\\/\\/\\S*authorization_request=\\S*/gi,"<redacted-sso-url>").replace(/[\\r\\n]+/g," ").trim().slice(0,160);',
  'const runGh=(args)=>{if(isWin){const pk=Object.keys(ghEnv).find(k=>k.toLowerCase()==="path")||"Path";for(const rd of String(ghEnv[pk]||"").split(";")){const d=rd.trim().replace(/^"|"$/g,"");if(!d)continue;for(const n of["gh.exe","gh.com"]){const f=path.join(d,n);try{if(fs.statSync(f).isFile())return cp.spawnSync(f,args,{encoding:"utf8",timeout:4000,windowsHide:true,env:ghEnv});}catch{}}const sf=path.join(d,"gh");if(isShb(sf)){const sr=cp.spawnSync("sh",[sf,...args],{encoding:"utf8",timeout:4000,windowsHide:true,env:ghEnv});if(!sr||!sr.error||sr.error.code!=="ENOENT")return sr;}}}return cp.spawnSync("gh",args,{encoding:"utf8",timeout:4000,windowsHide:true,env:ghEnv});};',
  'const matchPr=(p,sr)=>{if(!p||typeof p!=="object"||Array.isArray(p))return false;const rf=typeof p.headRefName==="string"?p.headRefName:(p.head&&typeof p.head.ref==="string"?p.head.ref:null);if(rf!==null&&rf!==br)return false;if(p.head&&p.head.repo&&typeof p.head.repo.full_name==="string")return p.head.repo.full_name.toLowerCase()===sr.nwo.toLowerCase();if(p.headRepository&&typeof p.headRepository.nameWithOwner==="string")return p.headRepository.nameWithOwner.toLowerCase()===sr.nwo.toLowerCase();if(p.isCrossRepository===true){const ow=(p.headRepositoryOwner&&typeof p.headRepositoryOwner.login==="string"?p.headRepositoryOwner.login:(p.head&&p.head.user&&typeof p.head.user.login==="string"?p.head.user.login:null));if(ow!==null&&ow.toLowerCase()!==sr.owner.toLowerCase())return false;if(p.headRepository&&typeof p.headRepository.name==="string"&&p.headRepository.name.toLowerCase()!==sr.repo.toLowerCase())return false;}if((!p.head||p.head.repo==null)&&p.head&&p.head.user&&typeof p.head.user.login==="string")return p.head.user.login.toLowerCase()===sr.owner.toLowerCase();return true;};',
  'const nl=(v)=>typeof v==="string"?v.trim().toLowerCase():"";',
  'const oidRe=/^[0-9a-f]{40,64}$/i,wfEmail=/^noreply@(?:github\\.com|[a-z0-9.-]+\\.ghe\\.com)$/i;',
  'const gql="query($owner: String!, $repo: String!, $number: Int!) { viewer { login } repository(owner: $owner, name: $repo) { defaultBranchRef { name } pullRequest(number: $number) { number state url baseRefName headRefName headRefOid isMergeQueueEnabled mergeQueue { configuration { mergeMethod } } author { login } commits(first: 100) { totalCount pageInfo { hasNextPage } nodes { commit { oid committedViaWeb author { user { login } } authors(first: 10) { totalCount pageInfo { hasNextPage } nodes { user { login } } } committer { user { login } email } } } } } } }";',
  'const checkPrRebase=(p)=>{const pnNum=Number(p.number);if(!Number.isInteger(pnNum)||pnNum<=0)return{ok:false,d:"open PR number is invalid"};if(!oidRe.test(rsha))return{ok:false,d:"remote HEAD SHA is missing or invalid"};const r=runGh(["api","graphql","--hostname",p.repo.host,"-f","query="+gql,"-f","owner="+p.repo.owner,"-f","repo="+p.repo.repo,"-F","number="+pnNum]);if(!r||r.error||r.status!==0)return{ok:false,d:"rebase-merge-queue check failed ("+clean(r)+")"};let j;try{j=JSON.parse(String(r.stdout||""));}catch{return{ok:false,d:"rebase-merge-queue check returned invalid JSON"};}if(!j||typeof j!=="object"||!j.data||typeof j.data!=="object"||(Array.isArray(j.errors)&&j.errors.length>0))return{ok:false,d:"rebase-merge-queue check returned errors"};const vw=nl(j.data.viewer&&j.data.viewer.login);if(!vw)return{ok:false,d:"authenticated GitHub login is missing"};const rn=j.data.repository,pn=rn&&rn.pullRequest;if(!rn||!pn||pn.state!=="OPEN"||pn.headRefName!==br)return{ok:false,d:"PR #"+pnNum+" is not open on branch "+br};const dbr=typeof (rn.defaultBranchRef&&rn.defaultBranchRef.name)==="string"?rn.defaultBranchRef.name:"";const bbr=typeof pn.baseRefName==="string"?pn.baseRefName:"";if((dbr&&br===dbr)||(bbr&&br===bbr))return{ok:false,d:"branch "+br+" is protected"};const mm=typeof (pn.mergeQueue&&pn.mergeQueue.configuration&&pn.mergeQueue.configuration.mergeMethod)==="string"?pn.mergeQueue.configuration.mergeMethod.trim().toUpperCase():"";if(pn.isMergeQueueEnabled!==true||mm!=="REBASE")return{ok:false,d:mm?"base branch "+(bbr||"target")+" uses a "+mm.toLowerCase()+" merge queue, not a rebase merge queue":"base branch "+(bbr||"target")+" does not have a rebase merge queue"};const hoid=typeof pn.headRefOid==="string"?pn.headRefOid.trim():"";if(!oidRe.test(hoid)||hoid.toLowerCase()!==rsha.toLowerCase())return{ok:false,d:"remote HEAD "+rsha.slice(0,12)+" does not match PR #"+pnNum+" head "+hoid.slice(0,12)};if(nl(pn.author&&pn.author.login)!==vw)return{ok:false,d:"PR #"+pnNum+" is not authored by "+vw};const cs=pn.commits;if(!cs||typeof cs.totalCount!=="number"||!Array.isArray(cs.nodes)||cs.totalCount===0||cs.nodes.length<cs.totalCount||(cs.pageInfo&&cs.pageInfo.hasNextPage===true))return{ok:false,d:"PR #"+pnNum+" commits are empty or truncated"};let saw=false;for(const nd of cs.nodes){const c=nd&&nd.commit;if(!c||typeof c!=="object")return{ok:false,d:"malformed PR commit"};if(typeof c.oid==="string"&&c.oid.toLowerCase()===hoid.toLowerCase())saw=true;if(nl(c.author&&c.author.user&&c.author.user.login)!==vw)return{ok:false,d:"PR #"+pnNum+" includes a commit not authored by "+vw};const as=c.authors;if(!as||typeof as.totalCount!=="number"||!Array.isArray(as.nodes)||as.totalCount<1||as.nodes.length<as.totalCount||(as.pageInfo&&as.pageInfo.hasNextPage===true))return{ok:false,d:"PR #"+pnNum+" commit author metadata is incomplete"};for(const a of as.nodes)if(nl(a&&a.user&&a.user.login)!==vw)return{ok:false,d:"PR #"+pnNum+" includes another author or co-author"};if(!c.committer||typeof c.committer!=="object")return{ok:false,d:"PR #"+pnNum+" commit committer metadata is missing"};const cl=nl(c.committer.user&&c.committer.user.login);const ce=typeof c.committer.email==="string"?c.committer.email.trim():"";const wf=c.committedViaWeb===true&&(cl==="web-flow"||(c.committer.user===null&&wfEmail.test(ce)));if(cl!==vw&&!wf)return{ok:false,d:"PR #"+pnNum+" includes a commit committed by another or unlinked committer"};}if(!saw)return{ok:false,d:"PR #"+pnNum+" head commit was not found in inspected commits"};return{ok:true};};',
  'const checkFound=(prs)=>{if(prs.every(p=>matchAllow(repo,br).some(a=>a.prNumber===Number(p.number))||(p.repo.repoArg!==repo.repoArg&&matchAllow(p.repo,br).some(a=>a.prNumber===Number(p.number)))))process.exit(0);let fail="";for(const p of prs){const chk=checkPrRebase(p);if(!chk.ok){fail=chk.d;break;}}if(!fail)process.exit(0);const list=prs.map(p=>{const ref=p.repo.repoArg!==repo.repoArg?p.repo.repoArg+"#"+p.number:"#"+p.number;return p.url?ref+" ("+p.url+")":ref;}).join(", ");note("open PR "+list+" uses it ("+fail+")");};',
  'const unsure=(d)=>note("Desk couldn\\x27t tell whether an open PR uses it ("+d+")");',
  'const dr=runGh(["pr","list","--repo",repo.repoArg,"--head",br,"--state","open","--json","number,url,headRefName,headRepositoryOwner,headRepository,isCrossRepository"]);',
  'if(!dr||dr.error||dr.status!==0)unsure(clean(dr));',
  'let dp;try{dp=JSON.parse(String(dr.stdout||""));}catch{dp=null;}',
  'if(!Array.isArray(dp))unsure("open-PR lookup returned unreadable output");',
  'const dOpen=dp.filter(p=>matchPr(p,repo)).map(p=>({number:p.number,url:p.url||p.html_url||null,repo}));',
  'if(dOpen.length>0)checkFound(dOpen);',
  'const probed=new Set([repo.nwo.toLowerCase()]);let pc=0;',
  'const probeUp=(cand)=>{const k=cand.nwo.toLowerCase();if(probed.has(k)||pc>=5)return;probed.add(k);pc++;const q=encodeURIComponent(repo.owner+":"+br);const ur=runGh(["api","--hostname",cand.host,"repos/"+cand.owner+"/"+cand.repo+"/pulls?state=open&head="+q+"&per_page=100"]);if(!ur||ur.error||ur.status!==0)unsure("upstream "+cand.repoArg+": "+clean(ur));let up;try{up=JSON.parse(String(ur.stdout||""));}catch{up=null;}if(!Array.isArray(up))unsure("upstream "+cand.repoArg+" returned unreadable output");const uOpen=up.filter(p=>matchPr(p,repo)).map(p=>({number:p.number,url:p.html_url||p.url||null,repo:cand}));if(uOpen.length>0)checkFound(uOpen);};',
  'const gr=cp.spawnSync("git",["config","--get-regexp","^remote\\\\..*\\\\.(push)?url$"],{encoding:"utf8",timeout:5000,windowsHide:true,env:{...process.env,GIT_TERMINAL_PROMPT:"0"}});',
  'const byN=new Map();if(gr&&!gr.error&&gr.status===0){for(const l of String(gr.stdout||"").split(/\\r?\\n/)){const m=/^remote\\.(.+)\\.(?:push)?url\\s+(.+)$/i.exec(l.trim());if(!m)continue;const pr=parseRemote(m[2]);if(!pr||pr.host!==repo.host||pr.nwo.toLowerCase()===repo.nwo.toLowerCase())continue;const nm=m[1].toLowerCase();const arr=byN.get(nm)||[];arr.push(pr);byN.set(nm,arr);}}',
  'for(const pn of["upstream","origin"])for(const c of(byN.get(pn)||[]))probeUp(c);',
  'const mr=runGh(["api","--hostname",repo.host,"repos/"+repo.owner+"/"+repo.repo]);',
  'if(!mr||mr.error||mr.status!==0)unsure("fork lookup "+repo.repoArg+": "+clean(mr));',
  'let mp;try{mp=JSON.parse(String(mr.stdout||""));}catch{mp=null;}',
  'if(!mp||typeof mp!=="object"||Array.isArray(mp))unsure("fork lookup "+repo.repoArg+" returned unreadable output");',
  'if(mp.fork===true){for(const fn of[mp.parent&&mp.parent.full_name,mp.source&&mp.source.full_name]){if(typeof fn!=="string")continue;const ss=fn.trim().split("/").filter(Boolean);if(ss.length===2){const c=mkRepo(repo.host,ss[0],ss[1]);if(c)probeUp(c);}}}',
  'for(const[nm,arr]of byN.entries()){if(nm==="upstream"||nm==="origin")continue;for(const c of arr)probeUp(c);}',
  'process.exit(0);',
].join("")

/** The `pre-push` hook text. */
function prePushScript() {
  return `${header("pre-push")}${SESSION_ID}
nl='
'
input=""
while IFS= read -r line || [ -n "$line" ]; do input="$input$line$nl"; done
note_force_push() {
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
    if ! command -v node >/dev/null 2>&1; then
      echo "Make sure this force push dropped nobody's commits. It rewrites $remote_branch, which was at $remote_sha, and Desk couldn't look for an open PR because node isn't on PATH." >&2
      continue
    fi
    node -e '${FORCE_PUSH_NOTE_SCRIPT}' "$remote_url" "$remote_branch" "$remote_sha"
  done
  return 0
}
note_force_push "$@"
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
  const chainedFile = `${file}${CHAINED_SUFFIX}`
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
    } else if (existsSync(chainedFile) && readFileSync(chainedFile, "utf8").includes(SESSION_MARKER)) {
      // Another hook (for example Desk's card-guard pre-push) already holds this hook and chains our hook here:
      // update our chained copy in place so the two installers never trade places.
      if (readFileSync(chainedFile, "utf8") === wanted) {
        chmodSync(chainedFile, 0o755)
        return { name, state: "current" }
      }
      writeHookAtomic(chainedFile, wanted)
      return { name, state: "updated" }
    } else {
      if (existsSync(chainedFile)) renameSync(chainedFile, `${chainedFile}.bak-${new Date().toISOString().replace(/\D/gu, "").slice(0, 14)}`)
      renameSync(file, chainedFile)
      chained = true
    }
  } else {
    mkdirSync(dir, { recursive: true })
  }
  writeHookAtomic(file, wanted)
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
    const tracked = readHookTracking(folder, dir, (args) => git(spawnGit, folder, args))
    const failure = hookTrackingFailure(tracked, dir)
    if (failure) return { state: "failed", reason: failure }
    if (tracked.stdout.trim() !== "") return { state: "tracked", reason: `core.hooksPath (${dir}) holds tracked files, so Desk left it alone` }
    return {
      state: "ok",
      hooks: [installHook(dir, "prepare-commit-msg", prepareCommitMsgScript()), installHook(dir, "commit-msg", commitMsgScript()), installHook(dir, "pre-push", prePushScript())],
    }
  } catch (error) {
    return { state: "failed", reason: error.message }
  }
}
