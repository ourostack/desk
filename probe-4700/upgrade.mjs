import {writeFileSync} from 'node:fs';
export default async ({run,git,append,assert,log,ref})=>{
  const target='test/upgrade-entry.js';
  for(let round=1;round<=2;round++){
    writeFileSync(target,'export {default,Desk} from "../../../legacy/hosted/open/src/index.js";\n');
    await run(async ({make,s,hub})=>{
      const note='plans/b.md';
      const {desk,at,inspect,show}=await make('journey',[['trips/a.md','By train.\n'],[note,'Cable car.\n']]);
      assert.match((await desk.search({note})).text,/Cable car/);
      await s.stop();
      inspect(db=>assert.equal(db.prepare('DELETE FROM files WHERE path=?').run(ref(git(at,'rev-parse','main:trips'))).changes,1));
      await s.start();
      const {answer}=hub;
      let heads=0;
      hub.answer=(req,url,body,...args)=>{
        if(url.pathname.endsWith('/info/refs')&&url.searchParams.get('service')==='git-upload-pack'&&++heads===2)
          append(at,[[note,'Cable car.\nFunicular.\n']]);
        return answer(req,url,body,...args);
      };
      const edit=await desk.save({note:'trips/a.md',add:'Friday.'});
      hub.answer=answer;
      await s.stop();
      let stale;
      inspect(db=>stale=!db.prepare('SELECT body FROM notes WHERE name=?').get(note).body.includes('Funicular'));
      log('legacy-repair',{round,heads,accepted:!edit.isError,stale,remote:show(note),trip:show('trips/a.md')});
      assert.ok(stale&&show(note).includes('Funicular')&&!edit.isError);
      writeFileSync(target,'export {default,Desk} from "../src/index.js";\n');
      await s.start();
      const word=await desk.search({words:'Funicular'});
      const direct=await desk.search({note});
      const result=await desk.save({note,add:'Sunday.'});
      await s.stop();await s.start();
      log('opened',{round,found:word.text.includes('Funicular.'),direct:direct.text.includes('Funicular.'),saved:!result.isError,remote:show(note),reopened:(await desk.search({note})).text.includes('Funicular.')});
    },{entry:target});
  }
};
