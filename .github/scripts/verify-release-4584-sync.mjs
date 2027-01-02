import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
const copy=path.resolve(process.argv[2]);
const variant=process.argv[3]||'older-files';
const home=fs.mkdtempSync(path.join(path.dirname(copy),'sync-proof-'));
const env={...process.env,HOME:home,USERPROFILE:home,DESK_SYNC_PUSH_PUBLICATION:'deferred',GIT_TERMINAL_PROMPT:'0'};
const git=(cwd,...args)=>{
  const r=spawnSync('git',args,{cwd,env,encoding:'utf8'});if(r.status)throw Error(r.stderr);return r.stdout.trim();
};
const seed=path.join(home,'seed'),remote=path.join(home,'remote.git'),desk=path.join(home,'desk');
fs.mkdirSync(seed);
git(seed,'init','-q','-b','main');
git(seed,'config','user.name','Release observer');git(seed,'config','user.email','observer@example.invalid');
fs.mkdirSync(path.join(seed,'_meta'));fs.writeFileSync(path.join(seed,'_meta','desk.json'),'{"schema_version":1,"name":"Disposable release observer"}');
for(const [name,text] of [['changed.md','one\n'],['draft.md','draft base\n'],['staged.md','staged base\n']])fs.writeFileSync(path.join(seed,name),text);
git(seed,'add','.');git(seed,'commit','-qm','before');
const a=git(seed,'rev-parse','HEAD');
git(home,'clone','-q','--bare',seed,remote);git(home,'clone','-q',remote,desk);
git(desk,'config','user.name','Release observer');git(desk,'config','user.email','observer@example.invalid');
fs.writeFileSync(path.join(desk,'staged.md'),'staged private draft\n');git(desk,'add','staged.md');
fs.writeFileSync(path.join(desk,'draft.md'),'unstaged private draft\n');fs.writeFileSync(path.join(desk,'untracked.md'),'untracked private draft\n');
await sleep(1600);
fs.writeFileSync(path.join(seed,'changed.md'),'two\n');fs.writeFileSync(path.join(seed,'added.sh'),'echo released\n');
git(seed,'add','.');git(seed,'commit','-qm','intermediate');
const b=git(seed,'rev-parse','HEAD');
git(seed,'push','-q',remote,'main');
git(desk,'fetch','-q');
git(desk,'update-ref','-m','desk: catch up with delivered commits','refs/heads/main',b,a);
if(variant==='index-only'||variant==='intentional'){
  fs.writeFileSync(path.join(desk,'changed.md'),'two\n');
  fs.writeFileSync(path.join(desk,'added.sh'),'echo released\n');
}
if(variant==='intentional'){
  fs.writeFileSync(path.join(desk,'changed.md'),'one\n');
  git(desk,'add','changed.md');
}
await sleep(1600);
fs.writeFileSync(path.join(seed,'incoming.md'),'arrived\n');git(seed,'add','.');git(seed,'commit','-qm','incoming');git(seed,'push','-q',remote,'main');
const target=git(seed,'rev-parse','HEAD');
const run=spawnSync(process.execPath,[path.join(copy,'plugins','desk','mcp','scripts','session-sync.js'),'--root',desk],{env,encoding:'utf8',timeout:60000});
const version=JSON.parse(fs.readFileSync(path.join(copy,'plugins','desk','.claude-plugin','plugin.json'))).version;
const out={version,sha:git(copy,'rev-parse','HEAD'),platform:process.platform,scenario:variant,exit:run.status,error:run.error?.code,output:run.stdout.replaceAll(home,'<disposable-home>'),stderr:run.stderr.replaceAll(home,'<disposable-home>'),reachedTarget:git(desk,'rev-parse','HEAD')===target,changed:fs.readFileSync(path.join(desk,'changed.md'),'utf8'),added:fs.existsSync(path.join(desk,'added.sh')),incoming:fs.existsSync(path.join(desk,'incoming.md')),stagedDraft:git(desk,'show',':staged.md')==='staged private draft',unstagedDraft:fs.readFileSync(path.join(desk,'draft.md'),'utf8')==='unstaged private draft\n',untrackedDraft:fs.readFileSync(path.join(desk,'untracked.md'),'utf8')==='untracked private draft\n',gitStatus:git(desk,'status','--short')};
fs.writeFileSync(path.join(home,'result.json'),JSON.stringify(out,null,2));console.log(JSON.stringify(out));
