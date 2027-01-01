import {DatabaseSync} from 'node:sqlite';
import {existsSync,readFileSync} from 'node:fs';
export default async ({run,log,connect,person})=>{
  for(let round=1;round<=2;round++)await run(async ({s})=>{
    const count=async()=> (await s.rows('SELECT count(*) AS n FROM accounts WHERE ours=0'))[0].n;
    const {news,newsAttempts:ids}=s.ouro;
    const before=await count();
    const tester=await connect(s,person('designated@ours.example'));
    const readable=/desk is empty/.test((await tester.search()).text);
    await s.tick();
    log('designated',{round,readable,before,after:await count(),attempts:ids.length});
    await connect(s,person('control@example.com'));
    s.ouro.newsReplyLost=true;
    await s.tick();
    const pending=await s.rows("SELECT sent FROM news WHERE name='people-1'");
    await s.stop();await s.start();
    await s.tick();await s.tick();
    log('replay',{round,people:await count(),pending:pending[0]?.sent===0,attempts:ids.length,stable:ids.length===2&&ids[0]===ids[1],stored:news.length});
    await s.rows("DELETE FROM news WHERE name='people-1'");
    await s.tick();
    log('recreated',{round,attempts:ids.length,fresh:ids.length===3&&ids[2]!==ids[0],stored:news.length});
  });
  const path='migrations/0006_news_delivery.sql';
  if(!existsSync(path))return log('migration',{available:false});
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync('migrations/0001_start.sql','utf8'));
    db.exec("INSERT INTO news(name,what,number,sent) VALUES ('people-1','people',1,123),('people-2','people',2,0)");
    db.exec(readFileSync(path,'utf8'));
    log('migration',db.prepare('SELECT sent,delivery=name AS retained FROM news ORDER BY number').all());
  }finally{db.close()}
};
