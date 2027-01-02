import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
const copy = path.resolve(process.argv[2]);
const base = path.dirname(copy);
const home = fs.mkdtempSync(path.join(base, 'probe-home-'));
const desk = path.join(home, 'desk');
fs.mkdirSync(desk);
fs.mkdirSync(path.join(home,'tmp'));
for (const args of [['init','-q','--initial-branch=main',desk],['-C',desk,'config','user.name','Release observer'],['-C',desk,'config','user.email','observer@example.invalid']]) {
  const r=spawnSync('git',args); if(r.status) throw Error(r.stderr.toString());
}
fs.mkdirSync(path.join(desk,'_meta'));
fs.writeFileSync(path.join(desk,'_meta','desk.json'), JSON.stringify({schema_version:1,name:'Disposable release observer'}));
for(const args of [['-C',desk,'add','_meta'],['-C',desk,'commit','-q','-m','Disposable release observer']]){
  const r=spawnSync('git',args);if(r.status)throw Error(r.stderr.toString());
}
const plugin=path.join(copy,'plugins','desk');
const hostStyle=process.argv[4]||'claude';
const declared=JSON.parse(fs.readFileSync(path.join(plugin,'.mcp.claude-codex.json')));
const config=hostStyle==='copilot'?{mcpServers:Object.fromEntries(Object.entries(declared.mcpServers).map(([name,entry])=>[name,{...entry,args:[path.join(plugin,'mcp',name==='desk'?'bootstrap.cjs':'web.cjs'),...(name==='desk'?['--root',desk]:[])]}]))}:declared;
const version=JSON.parse(fs.readFileSync(path.join(plugin,'.claude-plugin','plugin.json'))).version;
const clients=[];
const observedWorkers=new Set();
function processes(){
  if(process.platform==='win32')return null;
  const listed=spawnSync('ps',['-axo','pid=,ppid=,args='],{encoding:'utf8'});
  if(listed.status!==0)throw Error('Could not inspect owned browser processes');
  const rows=listed.stdout.split('\n').map(line=>line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m=>({pid:Number(m[1]),parent:Number(m[2]),command:m[3]}));
  const own=new Set(clients.map(c=>c.child.pid));let changed=true;
  while(changed){changed=false;for(const r of rows)if(own.has(r.parent)&&!own.has(r.pid)){own.add(r.pid);changed=true}}
  const workers=rows.filter(r=>own.has(r.pid)&&r.command.includes(path.join(plugin,'mcp','index.js'))).map(r=>r.pid);
  for(const pid of workers)observedWorkers.add(pid);
  return {browserHelpers:rows.filter(r=>own.has(r.pid)&&r.command.includes('web.cjs')).length,ownedProcesses:rows.filter(r=>own.has(r.pid)).length,workers,aliveObservedWorkers:rows.filter(r=>observedWorkers.has(r.pid)).map(r=>r.pid)};
}
console.log(JSON.stringify({version,hostStyle,sha:spawnSync('git',['-C',copy,'rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim(),servers:Object.keys(config.mcpServers)}));
function start(name,entry) {
  const child=spawn(process.execPath,entry.args,{cwd:plugin,env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH,DESK_PLUGIN_ROOT:plugin,DESK:desk,DESK_MCP_IDLE_MS:'20000',HOME:home,USERPROFILE:home,TMP:path.join(home,'tmp'),TEMP:path.join(home,'tmp'),LOCALAPPDATA:path.join(home,'local'),APPDATA:path.join(home,'roaming')},stdio:['pipe','pipe','pipe']});
  let buffer='',id=0; const pending=new Map();
  child.stdout.on('data',c=>{buffer+=c;let end;while((end=buffer.indexOf('\n'))>=0){const l=buffer.slice(0,end);buffer=buffer.slice(end+1);let m;try{m=JSON.parse(l)}catch{continue}if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}}});
  let stderr='';
  child.stderr.on('data',bytes=>{stderr+=bytes});
  const rpc=(method,params={})=>new Promise((resolve,reject)=>{const n=++id;const timer=setTimeout(()=>{pending.delete(n);reject(Error(`${name} ${method} timed out`))},120000);pending.set(n,m=>{clearTimeout(timer);resolve(m)});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:n,method,params})+'\n')});
  clients.push({child,rpc,name,getStderr:()=>stderr}); return clients.at(-1);
}
try {
  for(const [name,entry] of Object.entries(config.mcpServers)){
    const c=start(name,entry);
    await c.rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'release-observer',version:'1'}});
    c.child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const result=await c.rpc('tools/list');
    console.log(JSON.stringify({name,pid:c.child.pid,tools:result.result?.tools?.filter(t=>['browser_context','browser_command','desk_status','desk_save'].includes(t.name)).map(t=>t.name)}));
  }
  if(process.argv[3]==='browser'){
    console.log(JSON.stringify({phase:'discovery-without-use',processes:processes()}));
    const web=clients.find(c=>c.name==='desk-web')||clients[0];
    const server=http.createServer((req,res)=>{res.end('<!doctype html><title>Release observer page</title><input aria-label="Draft"><p>Disposable page</p>')});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    let context;
    const call=async(name,args)=>{
      const r=await web.rpc('tools/call',{name,arguments:args});
      const text=r.result?.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n')||JSON.stringify(r);
      fs.writeFileSync(path.join(home,`${name}-${Date.now()}.json`),text);
      console.log(JSON.stringify({call:name,isError:r.result?.isError||!!r.error,text:text.replaceAll(home,'<disposable-home>').replaceAll(copy,'<release-copy>').slice(0,3500)}));
      if(r.result?.isError||r.error)throw Error(`Released ${name} refused; see result above`);
      return name==='browser_context'?JSON.parse(text):text;
    };
    try{
      const opened=await call('browser_context',{action:'open',browser:'fresh'});
      context=opened.contextId;
      if(!context)throw Error('A successful open did not identify its context');
      {
        console.log(JSON.stringify({phase:'after-first-open',processes:processes()}));
        const url=`http://127.0.0.1:${server.address().port}`;
        const page=await call('browser_command',{contextId:context,args:['goto',url]});
        if(!page.includes('Page Title: Release observer page')||!page.includes(url))throw Error('Navigation did not reach the disposable page');
        const ready=async phase=>{
          for(let attempt=0;attempt<6;attempt++){
            const status=await clients[0].rpc('tools/call',{name:'desk_status',arguments:{}});
            console.log(JSON.stringify({call:'desk_status',phase,attempt,text:JSON.stringify(status).replaceAll(home,'<disposable-home>').replaceAll(copy,'<release-copy>')}));
            if(status.error||status.result?.isError)throw Error('Desk status failed during full worker admission');
            const data=JSON.parse(status.result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n'));
            if(data.runtime?.loaded===true)return;
            if(attempt<5)await sleep(10000);
          }
          throw Error('No fully loaded Desk runtime was observed');
        };
        await ready('before-idle');
        const active=processes();
        console.log(JSON.stringify({phase:'desk-worker-active',processes:active}));
        if(!active.workers.length)throw Error('No actual Desk worker was observed before the idle period');
        const stderrBeforeIdle=clients[0].getStderr().length;
        await sleep(30000);
        const idle=processes();
        const retirement=clients[0].getStderr().slice(stderrBeforeIdle);
        console.log(JSON.stringify({phase:'retirement-diagnostics',text:retirement.replaceAll(home,'<disposable-home>').replaceAll(copy,'<release-copy>')}));
        if(/idle proxy:.*(?:server (?:exited|ended|is stuck)|failed|not restarting)/.test(retirement))throw Error('The worker crashed or was replaced, rather than cleanly retiring');
        console.log(JSON.stringify({phase:'after-idle',processes:idle}));
        if(idle.aliveObservedWorkers.length)throw Error('The observed Desk worker did not stop during the idle period');
        const idlePage=await call('browser_command',{contextId:context,args:['snapshot']});
        if(!idlePage.includes('Page Title: Release observer page')||!idlePage.includes(url))throw Error('The browser lost the page while Desk was idle');
        await ready('after-idle');
        const restarted=processes();
        console.log(JSON.stringify({phase:'desk-worker-restarted',processes:restarted}));
        if(!restarted.workers.length||restarted.workers.some(pid=>active.workers.includes(pid)))throw Error('A distinct restarted Desk worker was not observed');
        const restartedPage=await call('browser_command',{contextId:context,args:['snapshot']});
        if(!restartedPage.includes('Page Title: Release observer page')||!restartedPage.includes(url))throw Error('The browser lost the page after the Desk worker restarted');
        await call('browser_context',{action:'close',contextId:context});
        context=null;
        const reopened=await call('browser_context',{action:'open',browser:'fresh'});
        context=reopened.contextId;
        if(!context)throw Error('Reopening did not identify its fresh context');
      }
    } finally {
      if(context)await call('browser_context',{action:'close',contextId:context});
      server.close();
    }
  }
} finally {
  for(const c of clients){c.child.stdin.end();c.child.kill();}
}
