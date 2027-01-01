import fs from "node:fs"
import path from "node:path"
import {execFileSync} from "node:child_process"
const { inspectStateBranch, repairStateBranch } = await import(`${process.env.MCP}/src/runtime/state-branch.js`)
const { lostToCheckout } = await import(`${process.env.MCP}/src/runtime/deliver.js`)
for (const mode of ["different","identical","folder","move state ref","move HEAD"]) {
  const root = path.join(process.cwd(),mode)
  fs.mkdirSync(root)
  const git = (...args) => execFileSync("git",args,{cwd:root,encoding:"utf8",timeout:10000}).trim()
  git("init","-qb","main")
  git("commit","-qm","start","--allow-empty")
  const original = git("rev-parse","HEAD")
  git("update-ref","refs/remotes/origin/main",original)
  const file = path.join(root,"private.txt")
  fs.writeFileSync(file,"incoming\n")
  git("add","private.txt")
  git("commit","-qm","incoming")
  const incoming = git("rev-parse","HEAD")
  git("switch","-q","--detach",original)
  if (mode.startsWith("move")) git("update-ref","refs/heads/main",original)
  fs.appendFileSync(path.join(root,".git/info/exclude"),"private.txt\n")
  if (mode === "folder") fs.mkdirSync(file)
  const local = mode === "folder" ? path.join(file,"proof") : file
  fs.writeFileSync(local,mode === "identical" ? "incoming\n" : "mine\n")
  const inspection = await inspectStateBranch({root,branch:"main"})
  const out = await repairStateBranch({inspection, filesInWay: async options => {
    const lost = await lostToCheckout(options)
    if (mode === "move state ref") git("update-ref","refs/heads/main",incoming)
    if (mode === "move HEAD") git("commit","-qm","peer","--allow-empty")
    return lost
  }})
  console.log(mode, out.repaired, out.reason, out.message ?? "", "local bytes:",
    fs.existsSync(local) ? fs.readFileSync(local,"utf8").trim() : "absent")
}
