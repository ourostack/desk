export default async ({run,git,log,delay,refuse,assert})=>{
  for (let round=1;round<=2;round++) await run(async ({make,hub,state})=>{
    const note='trips/plan.md';
    const files=Array.from({length:17},(_,i)=>[`book/${i}.md`,`# Log ${i}\n\notter${i} everywhere\n`]);
    const {desk,at}=await make('plan',[...files,[note,'# Plan\n\nRidge\n']],9000000);
    const oid=git(at,'rev-parse',`main:${note}`);
    state.sends=1;
    assert.match((await desk.search({words:'everywhere'})).text,/still reading 18/);
    state.sends=Infinity;
    git(at,'config','http.receivepack','false');
    assert.match((await desk.save({title:'Waiting',text:'maple'})).text,/safely saved/);
    git(at,'config','http.receivepack','true');
    const {answer}=hub;
    let refused=0,requests=0,postedAt=null;
    const start=Date.now();
    hub.answer=(req,url,body,json,res)=>{
      if(body.includes(`want ${oid}`)){refused++;return refuse(res,oid)}
      if(body.includes('command=fetch')) requests++;
      if(url.pathname.endsWith('git-receive-pack'))res.once('finish',()=>postedAt=Date.now()-start);
      return answer(req,url,body,json,res);
    };
    for(const second of [0,50,100]) {
      await delay(Math.max(0,second*1000-(Date.now()-start)));
      const result=await desk.search({note});
      log('ask',{round,second,unread:/hasn't read it yet/.test(result.text),refused,requests,postedAt});
    }
    await delay(4000);
    const pushes=git(at,'log','--format=%s','main').split('\n').filter(x=>/\/waiting$/.test(x)).length;
    const snapshot={round,refused,requests,postedAt,pushes};
    const result=await desk.search({words:'everywhere'});
    log('progress-before-general-search',{...snapshot,readingAtSearch:/still reading \d+/.exec(result.text)?.[0],visible:/otter/.test(result.text)});
  });
};
