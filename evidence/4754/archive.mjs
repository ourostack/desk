import {execFileSync,spawnSync} from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import assert from "node:assert/strict"
const {task_create,task_update,task_archive}=await import(`${process.env.MCP}/src/tools/task.js`)
const key={track:"demo",slug:"flower"}
const input={...key,evidence:{kind:"pr",ref:"https://github.com/example/project/pull/1"}}
const src="demo/flower",dst="demo/_archive/flower"
for(const mode of ["clean","interrupted","source","destination","ignored"]) for(const cycle of [1,2,3]){
  const root=path.resolve(`${mode}-${cycle}`)
  fs.mkdirSync(root)
  const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8",timeout:10000}).trimEnd()
  const file=p=>path.join(root,p)
  const ctx={deskRoot:root,schedulePush(){}}
  git("init","-qb","main")
  await task_create({...ctx,input:{...key,title:"Flower",status:"processing",focus:false}})
  fs.writeFileSync(file(`${src}/log.md`),"# Log: demo/flower\n\nFirst observation.\n")
  git("add",src)
  git("commit","-qm","baseline")
  if(mode==="ignored"){
    fs.appendFileSync(file(".git/info/exclude"),"evidence.bin\n")
    fs.writeFileSync(file(`${src}/evidence.bin`),"synthetic proof")
  }
  fs.writeFileSync(file("outside"),"staged\n")
  git("add","outside")
  fs.appendFileSync(file("outside"),"unstaged\n")
  const updated=await task_update({...ctx,input:{...key,log:"one queued message"}})
  assert.equal(updated.commit,"queued")
  const captured=fs.readFileSync(file(`${src}/log.md`),"utf8").trimEnd()
  let winner,interrupted=false,edit,index
  function hook(command,args,options){
    if(!winner&&args.includes("update-ref")&&args.includes("-m")&&fs.existsSync(file(`${dst}/task.md`))){
      git("commit","-qm","only matching archived log","--",`${dst}/log.md`)
      winner=git("rev-parse","HEAD")
      assert.equal(git("diff-tree","--no-commit-id","--name-only","-r",winner),`${dst}/log.md`)
      assert.equal(git("show",`${winner}:${dst}/log.md`),captured)
      if(["source","destination","ignored"].includes(mode)){
        const dir=mode==="source"?src:dst
        fs.mkdirSync(file(dir),{recursive:true})
        edit=`${dir}/task.md`
        if(dir===src)fs.writeFileSync(file(edit),git("show",`HEAD:${edit}`)+"\n")
        fs.appendFileSync(file(edit),"\nA concurrent edit.\n")
        index=git("ls-files","-s")
      }
    }
    if(winner&&mode==="interrupted"&&args.includes("hook")&&args.at(-1)==="pre-commit"){
      interrupted=true
      return {status:1,stdout:"",stderr:"synthetic pause after log"}
    }
    return spawnSync(command,args,{...options,timeout:15000})
  }
  const result=await task_archive({...ctx,input,spawnGit:hook})
  assert.ok(winner)
  const record={mode,cycle,log:updated.commit,logOnly:true,status:result.status,interrupted}
  if(result.status==="archive_pending"){
    const steps=result.route_around.steps
    const read=steps[0].argv
    const run=argv=>{
      assert.ok(argv[1].endsWith("/finish-commit.js")&&argv[1].startsWith(process.env.MCP+"/"))
      const r=spawnSync(process.execPath,argv.slice(1),{cwd:root,encoding:"utf8",timeout:15000})
      return [r.status,(r.stdout+r.stderr).trim().split("\n")[0].slice(0,130)]
    }
    if (mode==="ignored") {
      fs.renameSync(file(edit),file("peer-copy"))
      fs.writeFileSync(file(edit),execFileSync("git",["show",`:${edit}`],{cwd:root,timeout:10000}))
      edit=null
    }
    record.read=run(read)
    if(mode==="ignored"){
      fs.appendFileSync(file(`${dst}/evidence.bin`)," changed")
      record.afterChange=run(read)
    }
    if(steps[1]?.argv?.includes("--commit"))record.commit=run(steps[1].argv)
    else if(steps[1]?.tool==="task_archive"&&mode==="interrupted"){
      record.retry=(await task_archive({...ctx,input:steps[1].arguments})).status
    }
  }
  record.headAdvanced=git("rev-parse","HEAD")!==winner
  if(edit){
    record.peerBytesKept=fs.readFileSync(file(edit),"utf8").endsWith("A concurrent edit.\n")
    record.indexUnchanged=index===git("ls-files","-s")
    if(!record.headAdvanced){
      fs.renameSync(file(edit),file("peer-copy"))
      if(mode==="destination")fs.writeFileSync(file(edit),execFileSync("git",["show",`:${edit}`],{cwd:root,timeout:10000}))
      const finish=result.route_around.steps[1].argv
      assert.ok(finish[1].startsWith(process.env.MCP+"/")&&finish[1].endsWith("/finish-commit.js")&&finish.includes("--commit"))
      record.afterSettingAside=spawnSync(process.execPath,finish.slice(1),{cwd:root,timeout:15000}).status
      record.recoveredCommits=git("rev-list","--count",`${winner}..HEAD`)
      record.preservedCopy=fs.readFileSync(file("peer-copy"),"utf8").endsWith("A concurrent edit.\n")
    }
  }
  if(record.headAdvanced){
    record.commits=git("rev-list","--count",`${winner}..HEAD`)
    record.done=/^status: done$/m.test(git("show",`HEAD:${dst}/task.md`))
    record.logCount=git("show",`HEAD:${dst}/log.md`).split("one queued message").length-1
    record.sourceGone=!git("ls-tree","HEAD","--",src)
    if(!edit&&mode!=="ignored"){
      const prior=git("rev-parse","HEAD")
      record.repeat=(await task_archive({...ctx,input})).status
      record.repeatUnchanged=prior===git("rev-parse","HEAD")
    }
  }
  record.unrelatedPreserved=git("show",":outside")==="staged"&&fs.readFileSync(file("outside"),"utf8")==="staged\nunstaged\n"
  console.log(JSON.stringify(record))
}
