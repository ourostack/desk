import {mkdirSync} from "node:fs"
import {setTimeout as sleep} from "node:timers/promises"
import path from "node:path"
const {createDeskSession}=await import(`${process.env.MCP}/src/runtime/desk-session.js`)
const server=await import(`${process.env.MCP}/src/server.js`)
const root=path.resolve("desk")
for (const dir of ["_meta","_archive"]) mkdirSync(path.join(root,dir),{recursive:true})
const policy={lexical:"required",semantic:"unsupported",write_authority:"workspace",authority_provider:null,root:"workspace"}
let runs=0, cancelled=0
const recovery=process.argv[2]==="recovery"
let release
const started=performance.now()
const elapsed=()=>Math.round((performance.now()-started)/1000)
const runtime={
  ...server,
  createSearchEngine:()=>({warm(){},noteChange(){},searchStatus:()=>({state:"ready",message:"Search is ready."}),async close(){}}),
  async callTool(request) {
    const n=++runs
    console.log("detail start",n,"at",elapsed())
    const delay=recovery? (n===2?0:900) : Number(process.argv[2])
    if(recovery&&n===1) {
      const first=await server.callTool(request)
      await new Promise(resolve=>{release=resolve})
      console.log("returning older response",n,"after replacement; aborted",request.signal.aborted)
      return first
    }
    try {await sleep(delay,undefined,{signal:request.signal})}
    catch(error){if(error.name!=="AbortError")throw error;cancelled++;console.log("cancelled",n,"at",elapsed());throw error}
    const result=await server.callTool(request)
    console.log("detail finish",n,"at",elapsed())
    return result
  }
}
const session=createDeskSession({args:{person:null},deskStateDir:path.resolve("state"),readinessStateHome:path.resolve("readiness"),
  resolveInputs:async()=>({root:{root,source:"explicit-root"},activation:{activationStatus:null,readinessPolicy:policy,stateBranch:null}}),
  loadRuntime:async()=>({runtimeServer:runtime,runtimeStatus:{state:"ready"}})})
try {
  await session.admission.refresh()
  const base=performance.now()
  for (let n=0;n<(recovery?3:Number(process.argv[4]));n++){
    if(recovery&&n===2){
      await sleep(600)
      release()
      await sleep(100)
    }
    await sleep(Math.max(1,base+(recovery?(n===1?11000:0):n*Number(process.argv[3]))-performance.now()))
    console.log("request",n+1,new Date().toISOString())
    const before=performance.now()
    const answer=JSON.parse((await session.callTool({name:"desk_status",input:{detail:true}})).content[0].text)
    console.log("at",elapsed(),"ms",Math.round(performance.now()-before),"status",answer.status,
      "pending",!!answer.detail_pending,"has full sync",!!answer.sync,"factory",!!answer.factory,
      "detail",answer.status_detail?.split(";")[0]??"current","origin",answer.status_detail_from,
      "started",runs,"cancelled",cancelled)
  }
} finally {await session.dispose()}
