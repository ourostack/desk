import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
const copy=path.resolve(process.argv[2]);
const plugin=path.join(copy,'plugins','desk');
const results=[];
const realSleep=spawnSync('which',['sleep'],{encoding:'utf8'}).stdout.trim();
const version=JSON.parse(fs.readFileSync(path.join(plugin,'.claude-plugin','plugin.json'))).version;
const sha=spawnSync('git',['-C',copy,'rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim();
for(const host of ['copilot','claude'])for(const hook of ['start','stop'])for(const variant of ['normal','open-input','large-input','delayed-node','delayed-timer']){
  const home=fs.mkdtempSync(path.join(path.dirname(copy),'hook-proof-'));
  const desk=path.join(home,'desk'),bin=path.join(home,'bin');fs.mkdirSync(desk);fs.mkdirSync(bin);
  spawnSync('git',['init','-q',desk]);
  const delay=variant==='delayed-node'?6:variant==='delayed-timer'?25:0;
  fs.writeFileSync(path.join(bin,'node'),`#!/bin/sh\n${JSON.stringify(realSleep)} ${delay}\nexec ${JSON.stringify(process.execPath)} "$@"\n`,{mode:0o755});
  fs.writeFileSync(path.join(bin,'sleep'),`#!/bin/sh\nif [ "$1" = 10 ] && [ "${variant}" = delayed-timer ]; then exec ${JSON.stringify(realSleep)} 22; fi\nexec ${JSON.stringify(realSleep)} "$@"\n`,{mode:0o755});
  const env={...process.env,HOME:home,DESK:desk,DESK_PLUGIN_ROOT:plugin,PLUGIN_ROOT:plugin,CLAUDE_PLUGIN_ROOT:plugin,PATH:bin+path.delimiter+process.env.PATH,DESK_SYNC_PUSH_PUBLICATION:'deferred'};
  const manifest=JSON.parse(fs.readFileSync(path.join(plugin,'hooks',host==='copilot'?'copilot-hooks.json':'hooks.json')));
  const entry=host==='copilot'?manifest.hooks[hook==='start'?'sessionStart':'agentStop'][0]:manifest.hooks[hook==='start'?'SessionStart':'Stop'][0].hooks[0];
  const command=host==='copilot'?entry.bash:entry.command;
  const deadline=(entry.timeoutSec||entry.timeout)*1000;
  const input=JSON.stringify({cwd:desk,session_id:`observer-${host}-${hook}-${variant}`,source:'startup',hookEventName:hook==='start'?'SessionStart':'Stop',padding:variant==='large-input'?'x'.repeat(512*1024):''});
  const began=Date.now();let stdout='',stderr='',timedOut=false;
  const child=spawn('/bin/bash',['-c',command],{cwd:desk,env,detached:true,stdio:['pipe','pipe','pipe']});
  child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL')}catch(e){if(e.code!=='ESRCH')throw e}},deadline);
  child.stdin.on('error',e=>{if(e.code!=='EPIPE')throw e});
  child.stdin.write(input);
  if(variant==='open-input')setTimeout(()=>child.stdin.end(),1000);else child.stdin.end();
  const exit=await new Promise(resolve=>child.on('close',resolve));clearTimeout(timer);
  const row={version,sha,host,hook,variant,deadlineMs:deadline,ms:Date.now()-began,timedOut,exit,outputBytes:Buffer.byteLength(stdout),guidance:stdout.includes('additionalContext'),stderrBytes:Buffer.byteLength(stderr)};
  results.push(row);console.log(JSON.stringify(row));
  try{process.kill(-child.pid,'SIGTERM')}catch(e){if(e.code!=='ESRCH')throw e}
  await sleep(100);
}
fs.writeFileSync('hooks-result.json',JSON.stringify({version,sha,platform:process.platform,results},null,2));
