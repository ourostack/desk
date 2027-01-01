export default async ({run,log,refuse,until,git,delay})=>{
  for(let round=1;round<=3;round++) await run(async ({make,hub,state})=>{
    const {at,desk}=await make('queue',Array.from({length:400},(_,i)=>[`log/${i}.md`,`# Log ${i}\n\nbook${i}\n`]),9000000);
    const {answer}=hub;
    const first=Promise.withResolvers(),queued=Promise.withResolvers();
    state.queued=queued.resolve;
    const refused=new Set();
    let atPush;
    hub.answer=async(req,url,body,...rest)=>{
      if(url.pathname.endsWith('/git-receive-pack'))atPush=refused.size;
      const oid=/want ([0-9a-f]{40})/.exec(body)?.[1];
      if(!oid || body.includes('filter blob:none'))return answer(req,url,body,...rest);
      first.resolve();
      await queued.promise;
      refused.add(oid);
      refuse(rest[1],oid);
    };
    const search=desk.search({words:'book'});
    await Promise.race([first.promise,delay(15000,null,{ref:false}).then(()=>{throw Error('no refusal')})]);
    const t=Date.now();
    const saved=await desk.save({title:'Meanwhile',text:'pelican'});
    const ms=Date.now()-t;
    const atAnswer=refused.size;
    const result=await search;
    log('push',{round,atPush,atAnswer,ms,reportedSaved:/^Saved/.test(saved.text),unread:/still reading \d+/.exec(result.text)?.[0]});
    await until(()=>refused.size===400,115000);
    log('settled',{round,refused:refused.size,published:git(at,'grep','-l','pelican','main').split('\n').length});
  },{entry:'test/links-worker.js'});
};
