import {execFileSync} from 'node:child_process';
export default async ({run,git,append,log,assert,ref})=>{
  await run(async ({make,state,s})=>{
    for(const kind of ['exact','absent','wrong','folder','siblings']){
      const folder=['folder','siblings'].includes(kind);
      const {desk,at,inspect,show,ring}=await make(kind,folder?[['t/a.md','mole\n'],['t/b.md','bat\n'],['u/c.md','seal\n']]:[['a.md','mole\n']]);
      const first=await desk.search({words:'mole'});
      assert.match(first.text,/mole/);
      const change=folder?{note:'t/a.md',add:'tapir'}:{title:'W',text:'tapir'};
      state.down=true;
      const out=await desk.save(change);
      assert.match(out.text,/safely saved/);
      if(kind==='siblings')assert.match((await desk.save({note:'u/c.md',add:'ibex'})).text,/safely saved/);
      const {note}=await desk.search({words:'tapir'});
      state.down=false;
      const oid=folder?git(at,'rev-parse','main:t'):execFileSync('git',['hash-object','--stdin'],{input:'# W\n\ntapir\n'}).toString().trim();
      const path=folder?'t/a.md':`notes/${note}.md`;
      await s.stop();
      inspect(db=>{
        assert.equal(db.prepare('DELETE FROM files WHERE path=?').run(ref(oid)).changes,1);
        if(kind==='absent')assert.equal(db.prepare('DELETE FROM notes WHERE name=?').run(path).changes,1);
        if(kind==='wrong')assert.equal(db.prepare("UPDATE notes SET body='wrong' WHERE name=?").run(path).changes,1);
      });
      if(!folder)append(at,[['b.md','jerboa\n']]);
      await s.start();
      await ring(folder?6:4);
      const found=await desk.search({words:folder?'tapir':'jerboa'});
      const later=await desk.save({title:'Later',text:'alpaca'});
      const contents=git(at,'ls-tree','-r','--name-only','main').split('\n').map(show);
      log('after-alarms',{kind,incoming:folder?undefined:found.text.includes('jerboa'),original:show(path),other:folder?[show('t/b.md'),show('u/c.md')]:undefined,later:contents.filter(x=>x.includes('alpaca')).length,ack:!later.isError,waiting:/safely saved/.test(found.text),named:found.text.includes(note)&&found.text.includes(oid.slice(0,12)),fsck:git(at,'fsck','--full','--no-dangling')});
      if(kind==='absent'||kind==='wrong'){
        const retry=await desk.save(change);
        const reply=await desk.search({words:'alpaca'});
        const copies=git(at,'ls-tree','-r','--name-only','main').split('\n').filter(x=>show(x)==='# W\n\ntapir').length;
        log('same-title-and-body',{kind,ack:!retry.isError,named:reply.text.includes(oid.slice(0,12)),copies});
      }
    }
  },{entry:'test/alarm-worker.js'});
};
