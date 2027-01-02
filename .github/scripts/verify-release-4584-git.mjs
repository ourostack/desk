import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
const copy=path.resolve(process.argv[2]);
const timeoutMs=Number(process.argv[3]||2000),observeMs=Number(process.argv[4]||2500);
const commands=process.argv[5]?[process.argv[5]]:['clone','fetch','pull','push','ls-remote'];
const home=fs.mkdtempSync(path.join(path.dirname(copy),'git-proof-'));
const repo=path.join(home,'repo');fs.mkdirSync(repo);
const env={...process.env,HOME:home,USERPROFILE:home,GIT_TERMINAL_PROMPT:'0',GIT_SSH_COMMAND:'ssh -oBatchMode=yes -oStrictHostKeyChecking=no -oUserKnownHostsFile=/dev/null'};
const git=(...args)=>{const r=spawnSync('git',args,{cwd:repo,env,encoding:'utf8'});if(r.status)throw Error(r.stderr);return r.stdout.trim()};
git('init','-q','-b','main');git('config','user.name','Release observer');git('config','user.email','observer@example.invalid');
fs.writeFileSync(path.join(repo,'note.md'),'disposable\n');git('add','.');git('commit','-qm','fixture');
const sockets=new Set();let accepted=0;
const server=net.createServer(s=>{accepted++;sockets.add(s);s.on('data',()=>{});s.on('close',()=>sockets.delete(s));s.on('error',()=>{})});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const helper=path.join(copy,'plugins','desk','mcp','src','runtime','spawn-git-sync.js');
const hasHelper=fs.existsSync(helper);
const results=[];
try{
  for(const protocol of ['http','ssh'])for(const command of commands){
    const url=`${protocol}://127.0.0.1:${server.address().port}/repo.git`;
    const args=command==='clone'?['clone',url,path.join(home,`${protocol}-clone`)]:command==='ls-remote'?['ls-remote',url]:[command,url,'main'];
    const code=`import {spawnSync} from 'node:child_process';${hasHelper?`import {spawnGitSync as run} from ${JSON.stringify(pathToFileURL(helper).href)};`:'const run=spawnSync;'} const started=Date.now();const r=run('git',${JSON.stringify(args)},{cwd:${JSON.stringify(repo)},env:process.env,encoding:'utf8',timeout:${timeoutMs}});console.log(JSON.stringify({ms:Date.now()-started,status:r.status,error:r.error?.code}));`;
    const before=accepted;
    const child=spawn(process.execPath,['--input-type=module','-e',code],{env,stdio:['ignore','pipe','pipe']});
    let text='',error='';child.stdout.on('data',c=>text+=c);child.stderr.on('data',c=>error+=c);
    const exit=await new Promise(resolve=>child.on('close',resolve));
    await sleep(observeMs);
    const row={protocol,command,timeoutMs,observeMs,accepted:accepted-before,connectionsOpen:sockets.size,exit,answer:text.trim()?JSON.parse(text):null,stderr:error.slice(0,500)};
    results.push(row);console.log(JSON.stringify(row));
    for(const s of sockets)s.destroy();await sleep(100);
  }
  if(process.platform!=='win32')for(const protocol of ['http','ssh']){
    const url=`${protocol}://127.0.0.1:${server.address().port}/repo.git`;
    const code=`import {spawnSync} from 'node:child_process';${hasHelper?`import {spawnGitSync as run} from ${JSON.stringify(pathToFileURL(helper).href)};`:'const run=spawnSync;'} run('git',['ls-remote',${JSON.stringify(url)}],{cwd:${JSON.stringify(repo)},env:process.env,encoding:'utf8',timeout:60000});`;
    const child=spawn(process.execPath,['--input-type=module','-e',code],{env,detached:true,stdio:['ignore','ignore','ignore']});
    const before=accepted;const exit=new Promise(resolve=>child.on('exit',resolve));
    for(let i=0;i<100&&accepted===before;i++)await sleep(50);
    if(accepted===before)throw Error('Interrupted caller never connected');
    process.kill(child.pid,'SIGTERM');await exit;await sleep(5000);
    const row={protocol,command:'ls-remote',scenario:'caller-stopped',accepted:accepted-before,connectionsOpen:sockets.size};
    results.push(row);console.log(JSON.stringify(row));
    for(const s of sockets)s.destroy();await sleep(100);
  }
}finally{for(const s of sockets)s.destroy();server.close()}
const result={version:JSON.parse(fs.readFileSync(path.join(copy,'plugins','desk','.claude-plugin','plugin.json'))).version,sha:spawnSync('git',['-C',copy,'rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim(),platform:process.platform,implementation:hasHelper?'released helper':'old plain spawnSync transport',results};
fs.writeFileSync(path.join(home,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
