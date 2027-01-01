import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
const D = await import(`${process.env.MCP}/src/runtime/drains.js`)
const {decide} = (await import(`${process.env.MCP}/../hooks/lib/git-guard.cjs`)).default
const repo = "example/project", account = "observer"
const origin = Date.parse("2026-12-21T06:00:00Z")
const at = minute => new Date(origin+minute*60000).toISOString().replace(".000Z","Z")
const issue = (number, minute=-240) => ({number, updated_at:at(minute), state:"open", labels:[], assignees:[],
  title:`Case ${number}`,body:"Fixture",comments:0})
const note = (id,body,min=0) => ({id,body,created_at:at(min),updated_at:at(min),user:{login:account}})
function setup(label, rows, named=true) {
  const dir = path.join(process.cwd(),label)
  fs.mkdirSync(dir)
  const env = {...process.env,XDG_STATE_HOME:dir,COPILOT_HOME:path.join(dir,"copilot")}
  const session = randomUUID()
  const paths = {config:path.join(dir,"config.json"),state:path.join(dir,"state.json")}
  fs.writeFileSync(paths.config,JSON.stringify({drains:[{repo,session,account,...(named && {claimAs:"garden"})}]}))
  const none = async()=>[]
  const records = new Map()
  const stats = {comments:0, claims:0}
  const api = {login:account,openIssues:async()=>rows,openPulls:none,issueEvents:none,timeline:none,
    comments:async(_,n)=>{ stats.comments++; return records.get(n)??[] },
    claimRefs:async()=>{stats.claims++;return {refs:{}}},
    claimChecks:async(_,items)=>new Map(items.map(i=>[i.number,[]])),
    keptClaims:async()=>new Map(),get:async route=>({body:rows.find(i=>route.endsWith("/"+i.number))})}
  const poll = (min,more={})=>D.pollDrains({paths,env,now:origin+min*60000,ackCommand:[],connect:async()=>api,...more})
  const ack = (wake,min,error)=>D.ackWake({env,paths,repo,wake:wake.id,session:wake.session,now:origin+min*60000,error})
  return {dir,env,session,paths,api,poll,ack,stats,records,state:()=>D.readDrainStates(paths.state)[repo]}
}
const events = out=>out.wakes.flatMap(w=>w.events?.map(e=>[e.number,e.why])??[["notice",w.message?.includes("checkpoint")]])
for (const variant of ["no start","working","renew","push","moving PR","hold","wait","retry","read gap"]) {
  const row = {...issue(7,0),comments:1,assignees:[{login:account}],labels:["drain: triaged"]}
  const w = setup(variant,[row])
  const claim = (min=0)=>note(71,`Claimed by peer: ${variant==="working"?"building now.":"being handed to a worker, which has yet to say it has started."}${variant==="push"?"\nBranch: feature":""}\n\n<!-- ouro-claim: peer -->`,min)
  w.records.set(7,[claim()])
  if (variant==="hold") row.labels.push("blocked")
  if (variant==="wait") {
    row.labels.push("waiting")
    row.body=`Look again by: ${at(600)}`
    w.records.get(7).push(note(72,`${row.body}\n<!-- ouro-drain-status -->`))
    row.comments++
  }
  const originalGet = w.api.get
  if (variant==="moving PR") w.api.openPulls=async()=>[{number:42,state:"open",body:"Fixes #7",head:{ref:"topic",repo:{full_name:repo}}}]
  if (variant==="push"||variant==="moving PR") w.api.get=async route=>route.includes("/activity")?{body:[{timestamp:at(28)}]}:originalGet(route)
  w.api.changedIssues=async()=>({notModified:true})
  let prior
  for (const min of [0,29,30,31,60,120,121,149,150,360]) {
    if(variant==="read gap"){
      w.api.claimRefs=async()=>{w.stats.claims++;if(min===30)throw new Error("temporary test outage");return {refs:{}}}
    }
    if (variant==="renew" && min===30) {
      row.updated_at=at(29)
      row.comments=2
      w.records.get(7).push(note(72,"Claim renewed by peer: building this now.\n\n<!-- ouro-claim: peer -->",29))
    }
    const count = {...w.stats}
    const out = await w.poll(min)
    const found=events(out)
    if (found.length || [29,30,120,360].includes(min) || out.errors.length) console.log(variant,min,JSON.stringify(found),
      "claims/discussion reads",w.stats.claims-count.claims,w.stats.comments-count.comments,
      "errors",out.errors.map(e=>e.code),prior&&found.length?`same ID ${out.wakes[0].id===prior}`:"")
    for (const wake of out.wakes) {
      prior=wake.id
      w.ack(wake,min,variant==="retry"&&min===30?"synthetic unconfirmed delivery":undefined)
    }
  }
}
for (const named of [false,true]) {
  const rows=Array.from({length:400},(_,i)=>({...issue(i+1),comments:1}))
  const w=setup("burst-"+named, rows, named)
  const marker=(named?"<!-- ouro-drain-status: garden -->\n":"")+"<!-- ouro-drain-status -->"
  const stamp = min => at(min).slice(0,16)+"Z"
  for (const row of rows) w.records.set(row.number,[note(row.number,`${row.number<=200?`Look again by: ${stamp([5,6].includes(row.number)?1:1440)}`:"Triaged."}\n${marker}`,-240)])
  let cost=0, broken=false, pages=0, since
  const comments=w.api.comments
  w.api.comments=async (r,n)=>{cost+=500;if(n===400&&broken)throw new Error("simulated unavailable issue");return comments(r,n)}
  const get=w.api.get
  w.api.get=async route=>{cost+=50;return get(route)}
  w.api.changedIssues=async(_,from)=>{since=from;return {issues:rows.filter(i=>i.updated_at>=from).sort((a,b)=>b.updated_at.localeCompare(a.updated_at))}}
  w.api.openIssuePage=async(_,p)=>{pages++;return {body:rows.toSorted((a,b)=>b.updated_at.localeCompare(a.updated_at)).slice(100*p-100,p*100),next:p*100<rows.length}}
  await w.poll(0)
  broken=true
  rows[399].updated_at=at(-60)
  for (let n=5;n<=130;n++){
    rows[n-1].updated_at=at(n<7?-30:0)
    w.records.set(n,[note(n,`${n===5?"Review withdrawn":`Look again by: ${stamp(n===6?1:1440)}`}\n${marker}`,n<7?-30:0)])
  }
  rows.push({...issue(401,-30),comments:1})
  w.records.set(401,[note(401,"Claimed by peer: building now.\n<!-- ouro-claim: peer -->",-30)])
  for (let min=1;min<=6;min++){
    if(min===2)rows.push(issue(402,1.5))
    if(min===4){broken=false;w.records.set(400,[{...note(400,"New detail",-60),user:{login:"guest"}}])}
    pages=cost=0;since=null
    const out=await w.poll(min,{clock:()=>cost})
    console.log("burst",named?"named":"unnamed",min,"full pages",pages,"delta since",since,"listed leftovers",w.state().leftovers?.length??"none recorded","events",JSON.stringify(events(out)).slice(0,260),"errors",out.errors.map(e=>e.code).slice(0,3))
    for (const wake of out.wakes) w.ack(wake,min)
  }
}
for (const mode of ["working","absent","late work","repeat"]) {
  const rows=[issue(1)]
  const w=setup("handoff-"+mode,rows,false)
  process.env.COPILOT_HOME=w.env.COPILOT_HOME
  const config={model:"example",context_tier:"long_context",reasoning_effort:"high"}
  function active(id) {
    const dir=path.join(w.env.COPILOT_HOME,"session-state",id)
    fs.mkdirSync(dir,{recursive:true})
    const file=path.join(dir,"events.jsonl")
    fs.writeFileSync(file,[{type:"session.start",data:{sessionId:id,contextTier:"long_context"}},
      {type:"session.usage_record",data:{usage:{model:config.model,reasoningEffort:"high"}}},
      {type:"assistant.message",data:{model:config.model}}].map(x=>JSON.stringify(x)).join("\n")+"\n")
    fs.utimesSync(file,origin/1000,origin/1000)
    fs.writeFileSync(path.join(dir,`inuse.${process.pid}.lock`),"")
    return {ok:true,session:id,expected:config}
  }
  await w.poll(-1)
  rows.push(issue(2,0))
  const wake=(await w.poll(0)).wakes[0]
  w.ack(wake,0,"history is over the 500 MB resume cap")
  if(mode!=="absent")active(w.session)
  const starts=[]
  const successor=randomUUID()
  const recover=opts=>D.recoverDrainTarget({...opts,env:w.env,readSetup:()=>config,start:input=>{
    const text=D.successorKickoff(input)
    const message=text.split("\n").find(line=>line.startsWith("Session "))
    if(message) console.log("kickoff excerpt",message.replaceAll(input.checkpoint??"<absent>","<checkpoint>").replaceAll(w.session,"<old>").slice(0,210))
    starts.push({checkpoint:Boolean(input.checkpoint),link:!!input.checkpoint&&text.includes(input.checkpoint),
      fallback:text.split("\n").filter(line=>/no checkpoint|did not save|has not saved/i.test(line)).length})
    return active(successor)
  }})
  const first=await w.poll(1,{recover})
  const hook=()=>decide({sessionId:w.session,timestamp:1,cwd:process.cwd(),toolName:"bash",toolArgs:{command:"ls"}},{phase:"pre",env:w.env})
  const notice=mode==="absent"?{}:hook()
  console.log("handoff",mode,"before save",JSON.stringify(starts),events(first),"notice",notice.permissionDecision??"none",
    "names checkpoint",/checkpoint/.test(notice.permissionDecisionReason??""))
  if(mode==="absent")continue
  const checkpoint=path.join(D.drainsHome({env:w.env}),"replaced",w.session,"example--project.md")
  fs.mkdirSync(path.dirname(checkpoint),{recursive:true})
  fs.writeFileSync(checkpoint,"One pending review\n")
  if(mode==="late work"||mode==="repeat"){
    fs.utimesSync(checkpoint,origin/1000-60,origin/1000-60)
    const {decide:tool}= (await import(`${process.env.MCP}/../hooks/lib/lane-model.cjs`)).default
    const send=()=>tool({sessionId:w.session,timestamp:1,cwd:process.cwd(),toolName:"create_session",
      toolArgs:{prompt:"Take sample work"}},{env:w.env})
    send()
    send()
    if(mode==="late work")fs.utimesSync(path.join(w.env.COPILOT_HOME,"session-state",w.session,"events.jsonl"),origin/1000-1800,origin/1000-1800)
    const middle=await w.poll(2,{recover})
    console.log("stale",mode,"starts",starts.length,"wakes",events(middle),"warned",middle.wakes.some(w=>/checkpoint/i.test(w.message)))
    fs.writeFileSync(checkpoint,"Review and another assignment\n")
  }
  const after=await w.poll(3,{recover})
  console.log("handoff",mode,"after save",JSON.stringify(starts),"wakes",events(after),"errors",after.errors.map(e=>e.code))
}
