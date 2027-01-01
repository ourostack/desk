import fs from "node:fs";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
const home = process.env.HOME;
const git = (args,input) => execFileSync("git", ["--git-dir",join(home,"toy.git"),...args], {
  encoding:"utf8",input,timeout:4000,env:{...process.env,GIT_AUTHOR_NAME:"test",GIT_AUTHOR_EMAIL:"test@example.invalid",
    GIT_COMMITTER_NAME:"test",GIT_COMMITTER_EMAIL:"test@example.invalid",GIT_AUTHOR_DATE:"2026-10-01T00:00:00Z",GIT_COMMITTER_DATE:"2026-10-01T00:00:00Z"}
}).trim();
const repo="fixture/queue", origin=`https://github.com/${repo}`;
const user={login:"fixture-bot",id:7,type:"User"};
const workflow=".github/workflows/ci.yml";
const repository={full_name:repo,default_branch:"main",id:11,owner:user,private:false};
const clock=Date.parse("2026-12-31T00:00:00Z");
const date = t => new Date(t).toISOString();
const branch=n=>`topic-${n}`;
function node(db,subject,parents,files) {
  const tree=files ? git(["mktree"],Object.entries(files).map(([key,text])=>
    `100644 blob ${git(["hash-object","-w","--stdin"],text)}\t${key}\n`).join(""))
    :git(["merge-tree","--write-tree",...parents]).split("\n")[0];
  const sha=git(["commit-tree",tree,...parents.flatMap(p=>["-p",p]),"-m",subject]);
  db.nodes[sha]={subject,parents,tree};
  return sha;
}
function config(red,edit=false) {
  return `active=${red ? "broken":"ready"}\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nnote=${edit?"later":"initial"}\n`;
}
export function init(kind) {
  if(!fs.existsSync(join(home,"toy.git")))git(["init","--bare","-q","-b","main"]);
  const db={prs:{},nodes:{},runs:[],jobs:{},checks:{},comments:[],now:clock,seq:100,events:[],requests:[],errors:[]};
  const good={settings:config(false)}, broken={settings:kind==="chance"?config(false,true):config(true)}, tip={...broken,notes:"draft\n"};
  db.good=node(db,"initial",[],good);
  db.bad=node(db,"change setting",[db.good],broken);
  db.base=kind==="current"?db.bad:node(db,"add note",[db.bad],tip);
  db.initial=db.base;
  db.next=node(db,"edit second setting",[db.base],{...tip,settings:config(true,true)});
  run(db,db.good,"success");
  run(db,db.bad,kind==="chance"?"success":"failure");
  if(kind==="twice"||kind==="same")run(db,db.bad,"failure");
  if(kind==="same")run(db,db.bad,"success");
  else if(db.base!==db.bad)run(db,db.base,kind==="twice"?"success":"failure");
  if(kind==="lucky") {
    db.base=db.next;
    run(db,db.base,"success");
  }
  if(kind==="retry") run(db,db.base,"success");
  for(let n=1;n<=10;n++){
    const repair=n===10 && kind!=="chance" && kind!=="only";
    const head=repair ? node(db,"restore setting",[db.bad],good)
      :node(db,`add item ${n}`,[db.good],{...good,[`item${n}`]:`change ${n}\n`});
    const claim=(kind==="false"||kind==="only")&&n===2||kind==="claim"&&n===10;
    db.prs[n]={head,original:head,title:claim||kind==="title"&&n===2?"Fixes main: settings":`Change ${n}`,labels:["merge-when-green",...(claim||kind==="label"&&n===2?["fixes-main"]:[])],open:true};
    run(db,head,"success",n);
  }
  return db;
}
export function run(db,sha,conclusion,n=0,extra="success"){
  const id=++db.seq, pending=conclusion==="pending", time=date(db.now+id);
  const result={id,head_sha:sha,name:"ci",path:workflow,workflow_id:1,run_number:id,run_attempt:1,
    head_branch:n?branch(n):"main",head_repository:repository,repository,event:n?"pull_request":"push",
    status:pending?"in_progress":"completed",conclusion:pending?null:conclusion,created_at:time,updated_at:time,
    html_url:`${origin}/actions/runs/${id}`,check_suite_id:10000+id};
  db.runs.unshift(result);
  db.jobs[id]=["verify","lint"].map((name,i)=>({
    id:id*10+i,name,run_id:id,head_sha:sha,status:result.status,conclusion:i&&!pending?"success":result.conclusion,
    started_at:time,completed_at:pending?null:time,html_url:`${result.html_url}/job/${id*10+i}`}));
  db.checks[sha]=db.jobs[id].map(job=>({...job,check_suite:{id:result.check_suite_id},app:{slug:"github-actions"}}));
  if(extra!=="missing") db.checks[sha].push({id:id*10+2,name:"separate",head_sha:sha,status:"completed",conclusion:extra,started_at:time,completed_at:time});
}
export function move(db){
  db.base=db.next;
  run(db,db.base,"failure");
}
function ancestry(db,sha) {
  const seen=new Set();
  function add(s){if(!seen.has(s)){seen.add(s);db.nodes[s].parents.forEach(add)}}
  add(sha);
  return [...seen];
}
function commit(db,sha) {
  const c=db.nodes[sha];
  if(!c) throw Error(`no commit ${sha}`);
  return {sha,parents:c.parents.map(sha=>({sha})),commit:{message:c.subject,tree:{sha:c.tree},author:{date:date(clock)}}};
}
function diff(a,b) {
  return git(["diff","--raw","--no-abbrev",a,b]).split("\n").filter(Boolean).map(line=>{
    const [prefix,filename]=line.split("\t"), [,,old,sha,status]=prefix.split(" ");
    return {sha,filename,status:({A:"added",D:"removed",M:"modified"})[status],changes:1,additions:+(status!=="D"),deletions:+(status!=="A"),
       patch:git(["diff",a,b,"--",filename]).split("\n").slice(status==="M"?4:5).join("\n")};
  });
}
function compare(db,a,b){
  const aa=ancestry(db,a),bb=ancestry(db,b);
  const base=bb.find(s=>aa.includes(s));
  const ahead=bb.filter(s=>!aa.includes(s)),behind=aa.filter(s=>!bb.includes(s));
  return {base_commit:commit(db,a),merge_base_commit:commit(db,base),files:diff(base,b),
    status:a===b?"identical":behind.length?ahead.length?"diverged":"behind":"ahead",ahead_by:ahead.length,behind_by:behind.length,
    total_commits:ahead.length,commits:ahead.reverse().map(s=>commit(db,s))};
}
function pr(db,n){
  const p=db.prs[n],behind=!ancestry(db,p.head).includes(db.base);
  return {id:n,number:n,state:p.open?"open":"closed",merged:!p.open,draft:false,title:p.title,body:"",user,html_url:`${origin}/pull/${n}`,
    labels:p.labels.map(name=>({name})),mergeable:true,mergeable_state:behind?"behind":"clean",changed_files:1,comments:db.comments.filter(c=>c.number===n).length,
    base:{ref:"main",sha:db.base,repo:repository},head:{ref:branch(n),sha:p.head,repo:repository},created_at:date(clock+n),updated_at:date(db.now)};
}
function route(db,url,method,body){
  const path=decodeURIComponent(url.pathname), q=url.searchParams;
  if(path==="/user")return user;
  const prefix=`/repos/${repo}`;
  if(!path.startsWith(prefix)) throw Error("unknown repository: "+path);
  const p=path.slice(prefix.length);
  const ref=r=>r==="main"?db.base:r.startsWith("topic-")?db.prs[+r.slice(6)].head:r;
  const open=Object.keys(db.prs).map(Number).filter(n=>db.prs[n].open);
  let m;
  if(method==="GET"){
    if(!p)return repository;
    if(p==="/pulls")return open.map(n=>pr(db,n)).reverse();
    if(p==="/issues")return open.map(n=>({...pr(db,n),pull_request:{url:`${origin}/pull/${n}`}})).reverse();
    if(m=p.match(/^\/pulls\/(\d+)$/))return pr(db,+m[1]);
    if(m=p.match(/^\/issues\/(\d+)\/comments$/))return db.comments.filter(c=>c.number===+m[1]);
    if(m=p.match(/^\/pulls\/(\d+)\/(files|commits)$/))return compare(db,db.base,db.prs[m[1]].head)[m[2]];
    if(p==="/contents/.github/merge-checks.json")return new Response('{"message":"Not Found"}',{status:404});
    if(p===`/contents/${workflow}`)return {path:workflow,type:"file",content:Buffer.from("name: ci\non: [push, pull_request]\n").toString("base64"),encoding:"base64"};
    if(m=p.match(/^\/contents\/(settings|notes|item\d+)$/)){
      const sha=ref(q.get("ref"));
      if(!git(["ls-tree",sha,m[1]]))return new Response('{"message":"Not Found"}',{status:404});
      return {type:"file",path:m[1],sha:git(["rev-parse",`${sha}:${m[1]}`]),content:Buffer.from(git(["show",`${sha}:${m[1]}`])+"\n").toString("base64"),encoding:"base64"};
    }
    if(p==="/branches/main")return {name:"main",commit:commit(db,db.base)};
    if(p==="/git/ref/heads/main"||p==="/git/refs/heads/main")return {ref:"refs/heads/main",object:{sha:db.base,type:"commit"}};
    if(m=p.match(/^\/commits\/([^/]+)$/)){
      const sha=ref(m[1]),c=commit(db,sha);
      return {...c,files:c.parents.length?diff(c.parents[0].sha,sha):[]};
    }
    if(m=p.match(/^\/compare\/(.+)\.\.\.(.+)$/)){
      const answer=compare(db,ref(m[1]),ref(m[2]));
      const size=Number(q.get("per_page")||250),page=Number(q.get("page")||1);
      answer.commits=answer.commits.slice(size*(page-1),size*page);
      if(page!==1)delete answer.files;
      return answer;
    }
    if(p==="/commits")return ancestry(db,ref(q.get("sha")||"main")).map(s=>commit(db,s));
    if(p==="/actions/runs"||/^\/actions\/workflows\/(1|ci.yml)\/runs$/.test(p)){
      const runs=db.runs.filter(r=>(!q.has("branch")||q.get("branch")===r.head_branch)&&(!q.has("head_sha")||q.get("head_sha")===r.head_sha)&&
         (!q.has("event")||r.event===q.get("event"))&&(!q.has("status")||r.status===q.get("status")||r.conclusion===q.get("status")));
      return {total_count:runs.length,workflow_runs:+q.get("page")>1?[]:runs};
    }
    if(m=p.match(/^\/actions\/runs\/(\d+)\/jobs$/))return {total_count:db.jobs[m[1]].length,jobs:db.jobs[m[1]]};
    if(m=p.match(/^\/commits\/([^/]+)\/check-runs$/)){
      const checks=db.checks[ref(m[1])]||[];
      return {total_count:checks.length,check_runs:checks};
    }
    if(m=p.match(/^\/commits\/([^/]+)\/status$/))return {state:"pending",sha:ref(m[1]),total_count:0,statuses:[]};
    if(p.endsWith("/statuses"))return [];
  }
  if(method==="POST"&&(m=p.match(/^\/issues\/(\d+)\/comments$/))){
    const c={id:9000+db.comments.length,number:+m[1],user,body:body.body,created_at:date(db.now),author_association:"MEMBER"};
    db.comments.push(c);return c;
  }
  if(method==="POST"&&p==="/actions/workflows/ci.yml/dispatches")
    return Response.json({message:"Workflow does not have 'workflow_dispatch' trigger"},{status:422});
  if(method==="PATCH"&&(m=p.match(/^\/issues\/comments\/(\d+)$/))){
    const c=db.comments.find(c=>c.id===+m[1]);c.body=body.body;return c;
  }
  if(method==="PUT"&&(m=p.match(/^\/pulls\/(\d+)\/(update-branch|merge)$/))){
    const n=+m[1],action=m[2],pr=db.prs[n],head=pr.head,base=db.base;
    const event={action,n,head,base,body,checks:(db.checks[head]||[]).map(c=>[c.name,c.status,c.conclusion])};db.events.push(event);
    if(!pr.open||head!==(body.expected_head_sha||body.sha))throw Error("not open or wrong head");
    if(action==="update-branch"){
      pr.head=event.after=node(db,`update ${n}`,[head,base]);
      return new Response('{"message":"Updating"}',{status:202});
    }
    pr.open=false;
    db.base=event.after=node(db,`merge ${n}`,[base,head]);
    return {sha:db.base,merged:true,message:"Merged"};
  }
  throw Error(`unhandled ${method} ${p}`);
}
if(process.env.FIXTURE){
  const file=process.env.FIXTURE;
  const db=JSON.parse(fs.readFileSync(file));
  Date.now=()=>db.now;
  globalThis.fetch=async (resource,options={})=>{
    const url=new URL(resource.url||resource);
    const method=options.method||resource.method||"GET";
    db.requests.push([method,url.pathname+url.search]);
    try{
      if(url.host!=="api.github.com")throw Error("unknown host");
      const result=route(db,url,method,options.body?JSON.parse(options.body):null);
      if(result instanceof Response)return result;
      return Response.json(result,{status:method==="POST"?201:200});
    }catch(e){
      db.errors.push(e.message);
      return Response.json({message:e.message},{status:400});
    }finally{
      fs.writeFileSync(file,JSON.stringify(db));
    }
  };
}
