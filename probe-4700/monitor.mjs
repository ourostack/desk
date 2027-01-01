import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
export default async ({log,assert})=>{
  if(!existsSync('sign-up-check.mjs')){
    const missing=spawnSync(process.execPath,['sign-up-check.mjs']);
    assert.match(missing.stderr.toString(),/MODULE_NOT_FOUND/);
    return log('monitor',{available:false});
  }
  const filename='test/browser-observer.mjs';
  const fixture=readFileSync('test/sign-up-check.test.js','utf8').split('\ntest("a newcomer gets')[0];
  assert.ok(fixture.endsWith('\n')&&!fixture.includes('\ntest('));
  writeFileSync(filename,fixture+`
  for(const round of [1,2])test('observe '+round,async()=>{
    const baseline=await kept();
    async function check(stage,env={}){
      const {said,code}=await look(env);
      const outcome=said.trim().split(/[:;]/)[0];
      console.log('sample',JSON.stringify({round,stage,outcome,code,incident:said.includes('AADSTS1100001'),codes:microsoft.codes.length,unchanged:await kept()===baseline}));
    }
    await check('healthy');
    microsoft.then=errs;
    for(const stage of ['outage','repeat','paused'])await check(stage,{PAUSE:'600000'});
    microsoft.then=asksDesk;
    await check('restored');
    microsoft.mails=false;
    await check('no-mail',{MAIL_WAIT:'1800'});
    rmSync(join(home,'state/state.json'),{force:true});
    rmSync(join(home,'letters.json'),{force:true});
    await check('mail-unreadable',{MAIL_WAIT:'1800'});
    settings={extensions:[],listeners:[]};
    microsoft.mails=true;
    writeFileSync(join(home,'letters.json'),'[]');
    await check('no-question');
  });`);
  const result=spawnSync(process.execPath,['--test','--test-reporter=tap',filename],{encoding:'utf8',timeout:300000});
  const samples=result.stdout.split('\n').filter(x=>x.startsWith('# sample '));
  for(const line of samples)console.log(line.slice(2));
  if(result.status)console.error(result.stdout.slice(-1800),result.stderr.slice(-400));
  assert.equal(result.status,0);
  assert.equal(samples.length,16);
  assert.ok(!samples.some(line=>line.includes('no-browser')));
};
