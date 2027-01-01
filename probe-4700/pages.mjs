export default async ({run,git,log,picture})=>{
  await run(async ({make,hub,state,s})=>{
    const {desk,repo,at,visit}=await make('original',[['plan.md','seagull\n']],9000000);
    const {visit:unchecked}=await make('undecided',[['other.md','stork\n']]);
    await desk.search({words:'seagull'});
    const partial=await visit('account');
    await picture('partial',partial.html);
    state.down=true;
    const failed=await unchecked('account');
    state.down=false;
    await picture('unchecked',failed.html);
    log('pages',{partial:/only part/.test(partial.html),sizeClaim:/too (big|much)/.test(partial.html),unchecked:/couldn't check/.test(failed.html),allHere:/copy of all/.test(failed.html)});
    const empty=hub.make('sam/empty');
    const {answer}=hub;
    let reads=0;
    let readOnly=false;
    hub.answer=(req,url,body,json,res)=>{
      if(url.pathname.endsWith('/installations/7/repositories'))return json({repositories:[empty]});
      if(readOnly&&url.pathname.endsWith('/access_tokens')&&JSON.parse(body).permissions.contents!=='read')return json({},403);
      if(url.pathname.endsWith('original.git/info/refs')&&url.searchParams.get('service')==='git-upload-pack')reads++;
      return answer(req,url,body,json,res);
    };
    git(at,'config','http.receivepack','false');
    const waiting=await desk.save({title:'Waiting',text:'Travel'});
    readOnly=true;
    for(const condition of ['readable','unavailable']){
      if(condition==='unavailable'){
        repo.installation=0;await s.stop();await s.start();
      }
      reads=0;
      const {html}=await visit('github');
      log(condition,{waiting:waiting.isError,reads,readable:/can still read/.test(html),unavailable:/can't reach/.test(html),offered:/Use sam\/empty/.test(html)});
      await picture(condition,html);
    }
  });
};
