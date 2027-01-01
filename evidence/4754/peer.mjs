import fs from "node:fs"
import path from "node:path"
import assert from "node:assert/strict"
import {spawn,spawnSync,execFileSync} from "node:child_process"
import {setTimeout as sleep} from "node:timers/promises"
const mcp=process.env.MCP
const {recordToolCommit}=await import(`${mcp}/src/util/tool-commits.js`)
const {readSyncStatus,updateSyncStatus}=await import(`${mcp}/src/runtime/sync-worker.js`)
const cli=path.join(mcp,"scripts/sync-push.js")
const real=execFileSync("which",["git"],{encoding:"utf8"}).trim()
const commands=[cli,"--root"]
const page="tasks/page.html"
const git=(cwd,...args)=>execFileSync(real,args,{cwd,encoding:"utf8",timeout:15000}).trim()
function put(file,text){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,text)
}
function executable(file,text) {
  put(file,"#!/bin/sh\n"+text)
  fs.chmodSync(file,0o700)
}
function save(dir,file,bytes,label,record=true) {
  put(path.join(dir,file),bytes)
  git(dir,"add","--",file)
  git(dir,"commit","-qm",label,"--",file)
  if(record)recordToolCommit(dir,process.env,git(dir,"rev-parse","HEAD"))
}
async function check(label,cycle){
  const folder=path.resolve(`${label}-${cycle}`)
  const desk=path.join(folder,"desk"),remote=path.join(folder,"upstream.git"),other=path.join(folder,"other")
  const file=name=>path.join(folder,name)
  const crew=label.includes("crew")
  const prior=label.includes("previous")
  const broken=label.startsWith("fail-")
  const stop=broken?label.slice(5):"cherry-pick"
  const interrupted=label==="crew-interrupted"
  fs.mkdirSync(folder)
  git(folder,"init","--bare","-qb","main",remote)
  git(folder,"init","-qb","main",desk)
  git(desk,"remote","add","origin",remote)
  save(desk,"intro.md","Example\n","setup",false)
  if(crew)save(desk,"_meta/crew.json","{}\n","crew",false)
  git(desk,"push","-qu","origin","main")
  git(folder,"clone","-q",remote,other)
  if(interrupted){
    save(desk,"tasks/before.md","one\n","first")
    save(desk,"tasks/before.md","two\n","second")
    const head=git(desk,"rev-parse","HEAD")
    git(other,"fetch","-q",desk,"main")
    git(other,"merge","-q","--squash","FETCH_HEAD")
    git(other,"commit","-qm","squashed")
    git(other,"push","-q")
    updateSyncStatus(desk,process.env,{publication:{head,source_head:head,base:"main",merge:git(other,"rev-parse","HEAD")}})
  }
  const guard=path.join(desk,".git/hooks/pre-push")
  executable(guard,`while read -r ref sha rest; do
  if git cat-file -e "$sha:tasks/page.html" 2>/dev/null; then
    printf '%s\\n' 'cit.context-guard.tree/1' 'publication-guard: admission: refs/heads/main: context admission refused' '::error::tasks/page.html: not allowed here' >&2
    exit 1
  fi
done
exit 0
`)
  executable(file("bin/git"),`role="$OBS_ROLE"
case " $* " in
  *" cherry-pick "*) op=step ;;
  *" push "*) op=push ;;
  *" fetch "*) op=fetch ;;
  *) op=other ;;
esac
if [ "$op" != other ]; then printf '%s %s\\n' "$role" "$op" >> "$SCENE/trace"; fi
if [ "$role" = first ] && [ "$op" = "${stop==="cherry-pick"?"step":stop}" ] && [ "$(grep -c "^first $op$" "$SCENE/trace")" = "${broken?1:3}" ]; then
  touch "$SCENE/held"
  for i in $(seq 1 900); do test -e "$SCENE/go" && break; sleep .05; done
  if [ -e "$SCENE/fail" ]; then echo "fatal: unable to access the remote: Could not resolve host" >&2; exit 128; fi
fi
if [ "$role" = peer ] && [ "$op" = push ] && [ -e "$SCENE/interrupt" ]; then
  "${real}" "$@"; result=$?
  if [ "$result" = 0 ]; then
    touch "$SCENE/sent"
    for i in $(seq 1 600); do test -e "$SCENE/end" && break; sleep .05; done
  fi
  exit "$result"
fi
exec "${real}" "$@"
`)
  const argv=[...commands,desk,"--debounce-ms","0"]
  const options=role=>({cwd:desk,encoding:"utf8",timeout:85000,env:{...process.env,OBS_ROLE:role,SCENE:folder,PATH:`${folder}/bin:${process.env.PATH}`}})
  const run=role=>spawnSync(process.execPath,argv,options(role))
  const read=()=>readSyncStatus({root:desk,env:process.env})
  save(desk,page,"<p>held</p>\n","held page")
  if(prior) {
    save(desk,"tasks/allowed.md","allowed\n","allowed")
    const initial=run("setup")
    assert.equal(read().quarantine?.paths[0].path,page,initial.stdout+initial.stderr)
    git(other,"pull","-q","--ff-only")
  }
  save(other,"other.md","remote\n","unrelated remote change",false)
  git(other,"push","-q")
  for(let i=1;i<=20;i++)save(desk,`tasks/${i}.md`,`change ${i}\n`,`save ${i}`)
  const checkPublished=()=>{
    for(let i=1;i<=20;i++) {
      assert.equal(git(remote,"show",`main:tasks/${i}.md`),`change ${i}`)
      assert.equal(git(remote,"rev-list","--count","main","--",`tasks/${i}.md`),"1")
    }
    assert.equal(fs.readFileSync(path.join(desk,page),"utf8"),"<p>held</p>\n")
    assert.equal(git(remote,"ls-tree","--name-only","main","--",page),label==="repair"?page:"")
    return git(remote,"rev-parse","main")
  }
  async function start(role,gate){
    const child=spawn(process.execPath,argv,options(role))
    let said=""
    for(const stream of [child.stdout,child.stderr])stream.on("data",b=>{said+=b})
    const ended=new Promise(resolve=>child.once("close",resolve))
    for(let i=0;!fs.existsSync(file(gate));i++){
      if(child.exitCode!==null||i>=500)throw new Error(`${role} did not reach ${gate}: ${said.slice(-380)}`)
      await sleep(40)
    }
    return {child,ended,said:()=>said}
  }
  const first=await start("first","held")
  let peer
  try{
    if(label==="repair") executable(guard,"exit 0\n")
    if(interrupted){
      save(desk,"tasks/later.md","late\n","newer save")
      put(file("interrupt"),"")
      const pending=await start("peer","sent")
      checkPublished()
      assert.equal(git(remote,"show","main:tasks/later.md"),"late")
      const identity=execFileSync("ps",["-ww","-p",String(pending.child.pid),"-o","args="],{encoding:"utf8",timeout:4000})
      assert.ok(identity.includes(cli)&&identity.includes(desk)&&pending.child.exitCode===null)
      pending.child.kill("SIGTERM")
      put(file("end"),"")
      await pending.ended
      peer=pending.child.signalCode
      git(other,"pull","-q","--ff-only")
      save(other,"after.md","after\n","after peer",false)
      git(other,"push","-q")
      git(desk,"fetch","-q")
    }else peer=run("peer").status
    const tip=checkPublished()
    if(label==="later")save(desk,"tasks/later.md","late\n","newer save")
    if(broken)put(file("fail"),"")
    fs.appendFileSync(file("trace"),"CONFIRMED\n")
    put(file("go"),"")
    const exit=await first.ended
    const after=checkPublished()
    const state=read()
    const next=run("next")
    const quiet=after===checkPublished()
    const [before,post]=fs.readFileSync(file("trace"),"utf8").split("CONFIRMED\n")
    const count=(text,role)=>["step","push"].map(key=>text.split("\n").filter(x=>x===`${role} ${key}`).length).join("/")
    console.log(label,cycle,"first before",count(before,"first"),"peer",count(before,"peer"),"peer exit",peer,
      "confirmed=20x1","first after",count(post,"first"),"exit",exit,"same tip",after===tip,
      "held",state?.quarantine?.paths?.map(x=>x.path),"pending",state?.unpushed,
      "retry",count(post,"next"),"exit",next.status,"tip unchanged",quiet,"waiting",read()?.unpushed,
      "late saves",git(remote,"log","--format=%h","main","--","tasks/later.md").split("\n").filter(Boolean).length)
    if(cycle===1)console.log("worker:",first.said().trim().split("\n")[0]?.slice(0,208))
  }finally{
    put(file("go"),"")
    put(file("end"),"")
    await first.ended
  }
}
console.log("counts are new cherry-picks / push commands; boundary after remote history and byte checks")
for(const mode of process.argv.slice(3))for(let n=1;n<=Number(process.argv[2]);n++)await check(mode,n)
