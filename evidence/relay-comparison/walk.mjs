import {init,run,move} from "./api.mjs";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
import assert from "node:assert/strict";
import {join} from "node:path";
const home=process.env.HOME;
const plugin=join(home,".local/share/desk-plugin/plugins/desk");
const cli=join(plugin,"mcp/scripts/drains.js");
const version=JSON.parse(fs.readFileSync(join(plugin,".claude-plugin/plugin.json"))).version;
const [batch="try",...cases]=process.argv.slice(2);
const source=spawnSync("git",["-C",plugin,"rev-parse","HEAD"],{timeout:4000,encoding:"utf8"}).stdout.trim();
for(const trial of cases){
const [kind,gate="off"]=trial.split("-");
const root=join(home,batch,kind+"-"+gate);
const folder=join(root,"ouroboros-skills/desk/drains");
assert(!fs.existsSync(root));
fs.mkdirSync(folder,{recursive:true});
const file=join(root,"github.json");
let db=init(kind);
const relay={name:"observe",type:"merge-when-green",repo:"fixture/queue",account:"fixture-bot",method:"merge",deleteBranch:false,
  requiredChecks:["verify","separate"],strict:{requiredWorkflows:["ci"],requireCurrentBase:true,serial:true},
  ...(gate==="on"?{requireMainWorkflowGreen:"ci.yml"}:{})};
fs.writeFileSync(join(folder,"relays.json"),JSON.stringify({relays:[relay]}));
const info={version,source,node:process.version,kind,gate,relay,initial:db.initial,bad:db.bad,moved:db.next,good:db.good,
  originalHeads:Object.values(db.prs).map(p=>p.head),baseRuns:db.runs.filter(r=>r.head_branch==="main").map(r=>[r.head_sha,r.conclusion])};
const trace=join(root,"trace.jsonl");
const write=x=>fs.appendFileSync(trace,JSON.stringify(x)+"\n");
write(info);
console.log(version,kind,gate);
function poll(label){
  db.now+=180000;
  db.events=[];db.requests=[];db.errors=[];
  fs.writeFileSync(file,JSON.stringify(db));
  const p=spawnSync(process.execPath,["--import",join(home,"bin/api.mjs"),cli,"relays","poll"],
     {encoding:"utf8",env:{...process.env,XDG_STATE_HOME:root,FIXTURE:file},timeout:25000});
  const clean=s=>s.replaceAll(home,"$HOME");
  db=JSON.parse(fs.readFileSync(file));
  if(p.status||p.stderr||db.errors.length)console.log(clean(p.stdout),clean(p.stderr),db.errors);
  assert.equal(p.status,0);
  const out=JSON.parse(clean(p.stdout));
  write({label,cli:out,events:db.events,heads:Object.values(db.prs).map(p=>p.head),
    base:db.base,checks:db.checks[db.prs[10].head]?.map(c=>[c.name,c.status,c.conclusion])||[],requests:db.requests});
  const rows=out.status[1].split(" | ");
  console.log(label,db.events.map(e=>e.action+" #"+e.n+" ("+e.head.slice(0,8)+" -> "+e.after?.slice(0,8)+")").join(", ")||"-",
    (rows.find(s=>s.startsWith("#10 "))||rows[0]).split(", spent")[0].slice(0,165));
  assert.equal(out.desk.version,version);
  assert.deepEqual(db.errors,[]);
  assert.deepEqual(out.errors,[]);
  assert(db.requests.length);
}
poll("first");
if(kind==="chance"){
  poll("still red");
  db.now+=24*3600000;
  poll("after a day");
  run(db,db.base,"success");
  poll("now green");
  continue;
}
if(!["normal","claim"].includes(kind))continue;
function followQueue(original){
for(let i=0;i<9&&db.prs[10].head===original;i++){
  const updated=db.events.find(e=>e.action==="update-branch");
  if(!updated)break;
  run(db,updated.after,"failure",updated.n);
  poll("inherited failure "+updated.n);
}
}
followQueue(db.prs[10].original);
if(db.prs[10].head===db.prs[10].original)continue;
const repair=db.prs[10].head;
run(db,repair,"pending",10);
poll("pending on first candidate");
move(db);
run(db,repair,"success",10);
poll("old head passes after move");
followQueue(repair);
if(!db.prs[10].open||db.prs[10].head===repair)continue;
const last=db.prs[10].head;
poll("no checks on new candidate");
run(db,last,"pending",10);
poll("pending on new candidate");
run(db,last,"failure",10);
poll("ci red");
run(db,last,"success",10,"missing");
poll("missing separate");
run(db,last,"success",10,"failure");
poll("separate red");
run(db,last,"success",10,"skipped");
poll("separate skipped");
run(db,last,"success",10);
poll("all green");
if(db.prs[10].open)continue;
run(db,db.base,"success");
for(const e of db.events)if(e.action==="update-branch")run(db,e.after,"success",e.n);
for(let i=0;i<19&&Object.values(db.prs).some(p=>p.open);i++){
  poll("recovery "+(i+1));
  if(!db.events.length)break;
  for(const e of db.events){
    if(e.action==="update-branch")run(db,e.after,"success",e.n);
    else run(db,db.base,"success");
  }
}
}
