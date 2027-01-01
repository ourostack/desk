import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import assert from "node:assert/strict"
const f = await import(`${process.env.COPY}/tests/desk/mcp/__tests__/crew/_fixtures.js`)
const { joinWorkspace, startWorkspace } = await import(`${process.env.MCP}/src/crew/workspace.js`)
for (const mode of ["different","identical","folder"]) {
  const w = await f.teamRepo(f.CIT_SHAPED)
  fs.appendFileSync(path.join(w.clone, ".git/info/exclude"), "private.txt\n")
  const file = path.join(w.clone, "private.txt")
  if (mode === "folder") fs.mkdirSync(file)
  const local = mode === "folder" ? path.join(file,"note") : file
  fs.writeFileSync(local,mode === "identical" ? "incoming\n" : "mine\n")
  await f.pushFromElsewhere(w, {"private.txt":"incoming\n"})
  const out = await startWorkspace({repo:w.clone, spawnGit:w.spawnGit, gh:f.fakeGh(w.bare).gh,
    wait:f.noWait, apply:true, tooling:{repo:"acme/team-tooling"}})
  console.log("ignored", mode, out.state, "names file", out.message.includes("private.txt"),
    "remaining", fs.existsSync(local) ? fs.readFileSync(local,"utf8").trim() : "absent")
}
for (const method of ["merge", "squash", "rebase"]) {
  const w = await f.startedTeamRepo({repo:"acme/team-tooling"})
  await f.pushFromElsewhere(w, {".desk/publication.json": JSON.stringify({
    schema_version:1, mode:"pull-request", required_checks:["ci"]})+"\n"})
  const gh = f.fakeGh(w.bare, {methods:{[method]:true}})
  const dir = path.join(w.base, "member")
  assert.equal(spawnSync("git", ["clone","-q",w.bare,dir]).status, 0)
  f.git(dir, ["remote","set-url","origin",`${f.ORIGIN}.git`])
  let merged = 0, interrupt = false
  const invoke = () => joinWorkspace({
    repo:dir, identity:"member_example", alias:"member", apply:true, wait:f.noWait,
    gh:async (args, options) => {
      const reply = await gh.gh(args, options)
      if (args[0] === "pr" && args[1] === "merge" && reply.code === 0) interrupt = ++merged === 1
      return reply
    },
    spawnGit:(cmd,args,options) => {
      if (interrupt && args.includes("fetch")) {
        interrupt = false
        return {status:128,stdout:"",stderr:"fetch interrupted by fixture"}
      }
      return w.spawnGit(cmd,args,options)
    }
  })
  for (const pass of [1,2]) {
    const result = await invoke()
    const row = f.onMain(w.bare,"_meta/desks.md").split("\n").filter(s=>s.includes("member_example")).length
    console.log(method, pass, result.state, "confirmed", result.confirmed, "merges", merged,
      "desk present", f.mainFiles(w.bare).includes("desks/member/AGENTS.md"), "roster rows", row,
      String(result.message).slice(0, 430))
  }
}
