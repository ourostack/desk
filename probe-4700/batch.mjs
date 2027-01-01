import {createHash,randomBytes} from 'node:crypto';
export default async ({run,log,git,assert,until})=>{
  for(const users of [1,2])await run(async({make,s})=>{
    const paths=Array.from({length:3000},(_,i)=>[`${users===1?'':'_shared/'}lists/item-${i}.md`,`# Harbour ${i}\n\n${i===108?'puffin':''} ${'Book a ferry. '.repeat(150)}\n`]);
    const {desk,at,id}=await make('harbour',paths);
    const links=[];
    for(const name of ['sam','jo'].slice(0,users)){
      const key=randomBytes(24).toString('base64url');
      if(users===2){
        await s.rows(`UPDATE accounts SET name='House' WHERE id='${id}'; INSERT INTO links VALUES ('${createHash('sha256').update(key).digest('hex')}','${id}','${name}')`);
      }
      links.push(async(method,params)=>{
        const url=users===1?`${s.url}/mcp`:`${s.url}/mcp/${key}`;
        const reply=await fetch(url,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...(users===1?{authorization:`Bearer ${desk.tokens.access_token}`}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(120000)});
        if(!reply.ok)throw Error('HTTP '+reply.status);
        const {result,error}=await reply.json();
        if(error)throw Error('RPC '+error.code);
        return result;
      });
    }
    const call=async(i,name,args)=>{
      const r=await links[i%users]('tools/call',{name,arguments:args});
      return {ok:!r.isError,text:r.content[0].text};
    };
    const list=await links[0]('tools/list',{});
    const props=list.tools.find(t=>t.name==='desk_save').inputSchema.properties;
    log('shape',{users,params:Object.keys(props),arrays:Object.keys(props).filter(k=>props[k].type==='array')});
    const search=i=>call(i,'desk_search',{words:'puffin'});
    const save=(i,args)=>call(i,'desk_save',{...args,...(users===2?{space:'House'}:{})});
    await until(async()=>{const reply=await search(0);return reply.text.includes('Harbour 108')&&!reply.text.includes('still reading')},150000);
    if(users===2)assert.match((await search(1)).text,/Harbour 108/);
    log('ready',{users,files:git(at,'ls-tree','-r','--name-only','main').split('\n').length});
    const samples=[];
    for(let round=1;round<=3;round++)for(const kind of ['search','save'])for(const count of [20,50]){
      const start=Date.now();
      const requests=Array.from({length:count},(_,i)=>{
        if(kind==='search')return search(i);
        const title=`Harbortrial ${round} ${count} ${i}`;
        samples.push(title);
        return save(i,{title,text:`Parcel ${round}-${count}-${i} on the quay.`});
      });
      const results=await Promise.allSettled(requests);
      const ms=Date.now()-start;
      const completed=results.filter(item=>item.status==='fulfilled'&&item.value.ok&&item.value.text.includes(kind==='search'?'Harbour 108':'Saved.')).length;
      const rejected=results.filter(item=>item.status==='rejected').length;
      const refused=results.filter(item=>item.status==='fulfilled'&&!item.value.ok).length;
      log('batch',{users,round,kind,count,completed,rejected,refused,ms});
    }
    const names=git(at,'ls-tree','-r','--name-only','main').split('\n').filter(x=>x.includes('harbortrial'));
    const parcels=git(at,'grep','-h','^Parcel ','main','--','*.md').split('\n');
    log('published',{users,expected:samples.length,files:names.length,unique:new Set(names).size,bodies:parcels.length,uniqueBodies:new Set(parcels).size});
    for(let i=0;i<users;i++){
      const measure=async(task)=>{
        const start=Date.now(),result=await task;
        return {...result,ms:Date.now()-start};
      };
      const huge=await measure(save(i,{title:`Large ${i}`,text:'x'.repeat(1000000)}));
      const first=await measure(save(i,{title:`Ferry ${i}`,text:'x'.repeat(390000)}));
      const note=/^note: (.+)$/m.exec(first.text)?.[1];
      log('sizes',{users,i,rejected:!huge.ok,limit:/400,?000/.test(huge.text),accepted:first.ok,ms:first.ms});
      assert.ok(note);
      for(const n of [300000,290000]){
        const grown=await call(i,'desk_save',{note,add:'z'.repeat(n)});
        assert.ok(grown.ok);
      }
      const reply=await measure(call((i+1)%users,'desk_search',{note}));
      log('answer',{users,i,ok:reply.ok,ms:reply.ms,bytes:Buffer.byteLength(reply.text),complete:reply.text.includes('z'.repeat(290000))&&reply.text.includes('x'.repeat(390000))});
    }
  });
};
