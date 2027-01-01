import {DatabaseSync} from 'node:sqlite';
import {sqliteFiles} from './sqlite.js';
import {execFileSync} from 'node:child_process';
export default async ({run,log,git,append,picture,assert,delay})=>{
  const grow=(at,from,count)=>append(at,Array.from({length:count},(_,i)=>['history.txt',`Record ${from+i}\n`+'forecast '.repeat(222223)]),true);
  for(let round=1;round<=2;round++) await run(async ({make,s})=>{
    const {desk,at,visit,inspect,web}=await make('coast',[['pier.md','harbour\n']]);
    grow(at,0,44);
    const lookup=()=>desk.search({words:'harbour'});
    for(let stop=1;stop<=2;stop++){
      let finished=false;
      const request=lookup().then(()=>{finished=true;return 'answered'},()=> 'interrupted');
      const until=Date.now()+30000;
      let observed=false;
      while(!finished && Date.now()<until && !observed){
        await delay(4);
        for(const file of sqliteFiles(s.store,'do')){
          const db=new DatabaseSync(file,{readOnly:true});
          try{
            if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='facts'").get()){
              observed=Number(db.prepare("SELECT value FROM facts WHERE name='taking'").get()?.value)>=stop;
              if(observed)break;
            }
          }catch(e){if((e.errcode&255)!==5)throw e}finally{db.close()}
        }
      }
      await s.stop();
      const outcome=await request;
      let taking;
      inspect(db=>taking=db.prepare("SELECT value FROM facts WHERE name='taking'").get()?.value);
      log('late-stop',{round,stop,observed,outcome,taking});
      if(!observed||outcome!=='interrupted'){
        log('fallback',{round,method:'inject two-stop marker with Worker stopped'});
        inspect(db=>db.exec("INSERT OR REPLACE INTO facts VALUES ('taking','2'); DELETE FROM facts WHERE name='indexed'"));
        await s.start();
        break;
      }
      await s.start();
    }
    const found=(await lookup()).text.includes('harbour');
    const partial=await visit('account');
    await s.stop();
    let advanced;
    inspect(db=>advanced=db.prepare("UPDATE facts SET value='0' WHERE name='whole_tried'").run().changes);
    await s.start();
    const second=await lookup();
    const again=await visit('account');
    log('daily-retry',{round,found,partial:/only part|too much to hold/.test(partial.html),initialCanMove:partial.html.includes('Keep it with us again'),advanced,stillFound:second.text.includes('harbour'),canMove:again.html.includes('Keep it with us again')});
    if(round===1)await picture('after-late-stops',again.html);
    if(again.html.includes('Keep it with us again')){
      log('move-back',{round,moved:/We keep your desk again/.test((await web.press(again,'Keep it with us again')).html)});
    }
  });
  await run(async ({make,s})=>{
    const {desk,at,visit,inspect,web}=await make('grown',[['pier.md','harbour\n']]);
    assert.ok((await desk.search({words:'harbour'})).text.includes('harbour'));
    for(const start of [0,30]){
      grow(at,start,30);
      const result=await desk.save({note:'pier.md',add:`At the ferry ${start}`});
      assert.ok(!result.isError);
    }
    const refused=await web.press(await visit('account'),'Keep it with us again');
    await picture('refused',refused.html);
    const later=await desk.save({title:'Stayed',text:'ibis'});
    const retry=async stage=>{
      await s.stop();
      let advanced;
      inspect(db=>advanced=db.prepare("UPDATE facts SET value='0' WHERE name='whole_tried'").run().changes);
      await s.start();
      const found=(await desk.search({words:'ibis'})).text.includes('ibis');
      const page=await visit('account');
      log(stage,{refused:/Nothing moved/.test(refused.html),accepted:!later.isError,advanced,found,canMove:page.html.includes('Keep it with us again')});
      return page;
    };
    await retry('still-large');
    const exec=args=>execFileSync('git',['-C',at,'-c','user.name=Sam','-c','user.email=sam@example.com',...args]).toString().trim();
    const compact=exec(['commit-tree','main^{tree}','-m','Synthetic short history']);
    exec(['update-ref','refs/heads/main',compact,git(at,'rev-parse','main')]);
    const saved=await desk.save({title:'Today',text:'swan'});
    const page=await retry('smaller');
    await picture('after-shortening',page.html);
    if(page.html.includes('Keep it with us again')){
      const moved=await web.press(page,'Keep it with us again');
      log('after-shortening',{saved:!saved.isError,moved:/We keep your desk again/.test(moved.html),kept:(await desk.search({words:'swan'})).text.includes('swan')});
    }
  });
};
