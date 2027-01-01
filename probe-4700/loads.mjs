export default async ({run,log,assert,delay})=>{
  for (const stops of [7,20,process.env.EARLY_TRIAL==='1'?21:23]) await run(async ({make,hub,s,state})=>{
    const {desk,inspect}=await make('loading',[['tiny.md','# Tiny\n\nteal\n']]);
    const {answer}=hub;
    let cut;
    const partial=[];
    hub.answer=(req,url,body,...rest)=>{
      if(body.includes('command=fetch')){
        partial.push(body.includes('filter blob:none'));
        cut();
        return;
      }
      return answer(req,url,body,...rest);
    };
    const counters=()=>{
      let result;
      inspect(db=>result=Object.fromEntries(db.prepare("SELECT name,value FROM facts WHERE name IN ('taking','loading','part')").all().map(r=>[r.name,r.name==='part'?!!r.value:r.value])));
      return result;
    };
    for(let i=1;i<=stops;i++){
      const hit=new Promise(resolve=>cut=resolve);
      const result=desk.search({words:'teal'}).then(()=>false,()=>true);
      await Promise.race([hit,delay(14000,null,{ref:false}).then(()=>{throw Error('download did not start')})]);
      await s.stop();
      assert.equal(await result,true);
      if([1,7,19,20,21,22,23].includes(i)) log('stopped',{stops,i,partial:partial.at(-1),...counters()});
      await s.start();
    }
    hub.answer=answer;
    const before=state.taken.length;
    let reply=await desk.search({words:'teal'});
    if(stops===23){
      log('after-23',{daily:/once a day/.test(reply.text),downloads:state.taken.length-before});
      if(/once a day/.test(reply.text)){
        await s.stop();
        inspect(db=>assert.equal(db.prepare("UPDATE facts SET value='0' WHERE name='tried'").run().changes,1));
        await s.start();
        reply=await desk.search({words:'teal'});
      }
    }
    await s.stop();
    log('resumed',{stops,found:reply.text.includes('# Tiny'),...counters()});
  });
};
