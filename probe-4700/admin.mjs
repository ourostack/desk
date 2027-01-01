import {readFileSync,writeFileSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ADMIN_ROLES,createAdminGraph} from '../../infra/admin-graph.mjs';
export default async ({log,assert})=>{
  const home=tmpdir();
  writeFileSync(join(home,'az'),'#!/bin/sh\necho made-up\n',{mode:0o755});
  const record=join(home,'calls.json');
  const failed='connect timed out';
  const scenarios=[
    ['app','GET /v1.0/applications','every address timed out',1],
    ['on','POST /v1.0/applications',failed,2],
    ['off','POST /made-up/oauth2/v2.0/token',failed,1],
    ['on','DELETE /v1.0/applications',failed,1],
    ['off','DELETE /v1.0/directory/deletedItems',failed,1],
    ['app','GET /v1.0/applications',failed,20],
    ['on','POST /v1.0/applications','lost after it arrived',1],
    ['on','POST /v1.0/applications','refused by Microsoft',1],
    ['on','POST /v1.0/applications','moved nearby',1],
    ['on','POST /made-up/oauth2/v2.0/token','refused by Microsoft',1],
  ];
  for(let round=1;round<=2;round++)for(const [mode,on,how,times] of scenarios){
    const env={HOME:home,PATH:home+':'+process.env.PATH,TENANT:'made-up',CLIENT:'desk-app',SERVICE:'https://desk.example',STARTED:{app:'no',off:'on',on:'made'}[mode],PLAN:JSON.stringify([{on,how,times}]),RECORD:record};
    const p=spawnSync(process.execPath,['--import','./test/newcomers-microsoft.js','newcomers.mjs',mode],{env,timeout:45000,encoding:'utf8'});
    assert.ifError(p.error);
    const {tenant,tried,arrived}=JSON.parse(readFileSync(record,'utf8'));
    rmSync(record);
    const count=xs=>xs.filter(x=>x.startsWith(on)).length;
    const left=[...tenant.applications,...tenant.servicePrincipals,...tenant.gone].filter(a=>a.displayName?.endsWith(' setup')).length;
    log('newcomers',{round,mode,on,how,exit:p.status,tried:count(tried),arrived:count(arrived),left,host:p.stderr.includes('graph.microsoft.com'),listeners:tenant.authenticationEventListeners.length});
  }
  const tenantId='test-tenant';
  const claims=Buffer.from(JSON.stringify({tid:tenantId,roles:ADMIN_ROLES})).toString('base64url');
  for(let round=1;round<=2;round++)for(const where of ['token','graph'])for(const kind of ['transient','persistent','503','307','reset']){
    let attempts=0;
    const fetch=async url=>{
      const token=url.includes('/token');
      if((token?'token':'graph')===where){
        attempts++;
        if(kind==='503'||kind==='307')return new Response('{}',{status:Number(kind)});
        if(kind==='reset'||kind==='persistent'||attempts<=2)
          throw new TypeError('fetch failed',{cause:Object.assign(Error('local'),{code:kind==='reset'?'ECONNRESET':'UND_ERR_CONNECT_TIMEOUT'})});
      }
      return new Response(token?JSON.stringify({access_token:`h.${claims}.t`}):'{}');
    };
    const client=createAdminGraph({tenantId,appId:'app',secret:'synthetic',fetch,sleep:async()=>{},tries:2,waitMs:1});
    const result=await client.call('POST','https://graph.microsoft.com/v1.0/example','{}').then(()=>({ok:true}),e=>({ok:false,host:e.message.includes(where==='token'?'login.microsoftonline.com':'graph.microsoft.com'),uncertain:/may or may not/.test(e.message)}));
    log('admin',{round,where,kind,attempts,...result});
  }
  const fixture=readFileSync('../test/provision-identity.test.js','utf8');
  const setup=fixture.slice(0,fixture.indexOf('// A staging app and production app'));
  const tenant=fixture.slice(fixture.indexOf('function spikeTenant('),fixture.indexOf('test("spike 1:'));
  assert.ok(!setup.includes('\ntest(')&&tenant.startsWith('function spikeTenant'));
  writeFileSync('../test/observer-fixture.mjs',setup+tenant+'\nexport {setup,spikeTenant,withAppleKeyInVault,emptyCloud};\n');
  const f=await import('../../test/observer-fixture.mjs');
  const clean=[];
  const t={after:fn=>clean.push(fn)};
  try{
    for(const status of [503,400]){
      const ctx=f.setup(t,{cloud:f.withAppleKeyInVault(f.emptyCloud())});
      const grants=[];
      const runner=async(cmd,args,o)=>{
        if(cmd==='az'&&args[0]==='rest'&&args[2]==='post'&&args[4].endsWith('appRoleAssignments')){
          grants.push(o.input);
          if(grants.length===1){
            const stderr=status===503?'ERROR: Service Unavailable({"message":"assignment already exists"})':'ERROR: Bad Request({"error":{"message":"Permission being assigned already exists on the object"}})';
            throw Object.assign(Error('az rest failed: '+stderr),{stderr});
          }
        }
        return ctx.fake.runner(cmd,args,o);
      };
      const result=await ctx.go({},{runner}).then(()=>({finished:true}),e=>({finished:false,uncertain:/may or may not/.test(e.message)}));
      log('grant',{status,...result,attempts:grants.length,same:grants.filter(x=>x===grants[0]).length});
    }
    for(const status of [503,401]){
      const {cloud,admin}=f.spikeTenant(f.withAppleKeyInVault(f.emptyCloud()));
      const ctx=f.setup(t,{cloud});
      await ctx.go();
      const before=admin.passwordCredentials.length;
      let injected=false;
      const fetch=async (url,o)=>{
        if(injected||!url.includes('/oauth2/v2.0/token'))return ctx.fake.fetch(url,o);
        injected=true;
        return new Response(JSON.stringify({error:'invalid_client'}),{status});
      };
      const result=await ctx.go({},{fetch}).then(()=>({finished:true}),e=>({finished:false,host:e.message.includes('login.microsoftonline.com')}));
      log('sign-in',{status,injected,...result,added:admin.passwordCredentials.length-before});
    }
    for(const target of ['consent','provider']){
      const ctx=f.setup(t,{cloud:f.withAppleKeyInVault(f.emptyCloud())});
      let made=0,stale=false,served=false;
      const runner=async(cmd,args,o)=>{
        const reply=await ctx.fake.runner(cmd,args,o);
        if(target==='consent'&&cmd==='az'&&args[0]==='rest'&&args[4]?.includes('oauth2PermissionGrants')){
          if(args[2]==='post'){made++;stale=true}
          if(args[2]==='get'&&stale&&!served){served=true;return {...reply,stdout:'{"value":[]}'}}
        }
        return reply;
      };
      const fetch=async(url,o)=>{
        const reply=await ctx.fake.fetch(url,o);
        if(target==='provider'&&url.endsWith('/identity/identityProviders')){
          if(o.method==='POST'){made++;stale=true}
          else if(stale&&!served){served=true;return new Response('{"value":[]}')}
        }
        return reply;
      };
      const finished=await ctx.go({},{runner,fetch}).then(()=>true,e=>{
        log('stale-list-stop',{target,reason:e.name});
        return false;
      });
      log('stale-list',{target,served,made,finished});
    }
    const checks=readFileSync('../test/identity-checks.test.js','utf8');
    const pre=checks.slice(0,checks.indexOf('\ntest("refuses when the Graph tenant'));
    const local=checks.slice(checks.indexOf('function localCloud('),checks.indexOf('test("spike 3: under'));
    assert.ok(!pre.includes('\ntest(')&&!local.includes('\ntest(')&&local.startsWith('function localCloud'));
    writeFileSync('../test/observer-renewal.mjs',pre+local+'\nexport {setup,localCloud,phraseOf};\n');
    const renewal=await import('../../test/observer-renewal.mjs');
    for(const how of ['connect','reset','503','400']){
      const {go,cloud,fake,logs}=renewal.setup(t,{cloud:renewal.localCloud()});
      let attempts=0;
      const fetch=async(url,o)=>{
        if(o.method!=='PATCH')return fake.fetch(url,o);
        attempts++;
        if(how==='connect'||how==='reset')throw new TypeError('fetch failed',{cause:Object.assign(Error('local'),{code:how==='connect'?'UND_ERR_CONNECT_TIMEOUT':'ECONNRESET'})});
        return new Response('{}',{status:Number(how)});
      };
      const run=await go({renewApple:true,adminApp:true,fetch,sleep:async()=>{}});
      const result=run.results.find(x=>x.check==='apple-renewal');
      const message=logs.concat(renewal.phraseOf(result)).join('\n');
      log('renewal',{how,attempts,code:result.code,host:message.includes('graph.microsoft.com'),refusal:/refused|did not accept/.test(message),writes:cloud.sets.length});
    }
  }finally{for(const done of clean)done()}
};
