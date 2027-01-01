import {spawnSync} from "node:child_process"
import assert from "node:assert/strict"
const {mkCrewFixture, commitFiles, git, bare}=await import(`${process.env.COPY}/tests/desk/mcp/__tests__/runtime/_admission_isolation_helpers.js`)
const {readSyncStatus,updateSyncStatus,runPushWorker}=await import(`${process.env.MCP}/src/runtime/sync-worker.js`)
const {recordToolCommit}=await import(`${process.env.MCP}/src/util/tool-commits.js`)
const html="desks/alice/demo/flower/preview.html", note="desks/alice/demo/flower/notes.md", other="desks/alice/demo/flower/proof.txt"
const env=process.env
for (const variant of ["before","after","remote edit","remote delete","count"]) for(const cycle of [1,2,3]){
  const {desk,origin,elsewhere,setGuardConfig}=await mkCrewFixture({crew:false,prPolicy:false})
  const status=()=>readSyncStatus({root:desk,env})
  const save=async (files,message)=>{
    const sha=await commitFiles(desk,files,message)
    recordToolCommit(desk,env,sha)
    return sha
  }
  const push=spawnGit=>runPushWorker({root:desk,env,debounceMs:0,retryDelaysMs:[],fileProblem(){},spawnGit})
  const tip=()=>bare(origin,["rev-parse","main"]).trim()
  const value=()=>bare(origin,["ls-tree","main","--",html])?bare(origin,["show",`main:${html}`]).trim():"absent"
  const first=await save({[html]:"v1\n",[note]:"first\n"},"first")
  assert.equal((await push(spawnSync)).result,"blocked")
  const earlier=status()
  assert.equal(value(),"absent")
  if(variant==="count"){
    setGuardConfig({allowHtml:true})
    await save({[other]:"FORBIDDEN_CONTENT_MARKER\n"},"next withheld")
    const cli=spawnSync(process.execPath,[`${process.env.MCP}/scripts/sync-push.js`,"--root",desk,"--debounce-ms","0"],{env,encoding:"utf8",timeout:25000})
    console.log(variant,cycle,"version on remote",value(),"waiting",status().unpushed,"remaining files",status().quarantine?.paths?.map(p=>p.path),
      "exit",cli.status,"CLI",(cli.stdout+cli.stderr).match(/\(\d+ local commit.*?\)/)?.[0]??"not given")
    continue
  }
  await save({[html]:"v2\n"},"second")
  const last=await save({[note]:"later\n"},"surrounding save")
  assert.equal((await push(spawnSync)).result,"blocked")
  assert.equal(bare(origin,["show",`main:${note}`]),"later\n")
  const {pending_isolations,...later}=status()
  updateSyncStatus(desk,env,earlier)
  git(desk,["update-ref","refs/heads/main",first,last])
  setGuardConfig({allowHtml:true})
  const stopped=new Error("fixture stops the earlier worker")
  let publishing=false
  await assert.rejects(push((cmd,args,opts)=>{
    if(cmd==="git"&&!publishing&&args.includes("push")&&!args.includes("--dry-run")){
      publishing=true
      git(desk,["update-ref","refs/heads/main",last,first])
      if(variant!=="after")updateSyncStatus(desk,env,later)
    }else if(publishing&&variant==="after"&&status().delivered?.includes(first)){
      updateSyncStatus(desk,env,later)
      throw stopped
    }else if(publishing&&variant!=="after"&&args.includes("update-ref")&&args.includes("refs/remotes/origin/main")){
      throw stopped
    }
    return spawnSync(cmd,args,{...opts,timeout:15000})
  }),err=>err===stopped)
  assert.equal(value(),"v1")
  assert.equal(git(desk,["show",`HEAD:${html}`]),"v2\n")
  if(variant.startsWith("remote")){
    git(elsewhere,["pull","-q","--ff-only"])
    await commitFiles(elsewhere,{[html]:variant==="remote edit"?"different\n":null},"independent")
    git(elsewhere,["push","-q","origin","HEAD:main"])
  }
  const prior=tip()
  const result=await push(spawnSync)
  const after=tip()
  const changes=bare(origin,["rev-list","--count",`${prior}..${after}`,"--",html]).trim()
  const retry=await push(spawnSync)
  console.log(variant,cycle,"first worker stopped at v1; resumed",result.result,result.reason??"-","path commits",changes,
    "retry",retry.result,"unchanged",after===tip(),"remote",value(),"local",git(desk,["show",`HEAD:${html}`]).trim())
}
