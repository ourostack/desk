import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {startService, connect, person, browser} from './service.js';

const lane = process.argv[2];
const log = (event, data) => console.log(event, JSON.stringify(data));
const git = (at, ...args) => execFileSync('git', ['-C',at,...args], {stdio:['ignore','pipe','pipe']}).toString().trim();
function append(at, changes, separate=false) {
  const previous = git(at,'for-each-ref','refs/heads/main');
  const data = text => `data ${Buffer.byteLength(text)}\n${text}\n`;
  let batch = '';
  for (const [n,[name,text]] of changes.entries()) {
    if (!n || separate) batch += `commit refs/heads/main\ncommitter Sam <sam@example.com> ${1798000000+n} +0000\n${data('Change')}${previous && !n ? 'from refs/heads/main^0\n':''}`;
    batch += `M 100644 inline ${name}\n${data(text)}`;
  }
  execFileSync('git',['-C',at,'fast-import','--quiet'],{input:batch});
}
async function until(check, ms=15000) {
  const end=Date.now()+ms;
  while (!await check()) {
    if (Date.now() >= end) throw Error('observation timed out');
    await delay(100);
  }
}
let origin;
async function picture(name, html) {
  const {chromium} = await import(existsSync('../../browser-driver') ? '../../../browser-driver/index.mjs' : 'playwright-core');
  const browser = await chromium.launch({executablePath:process.env.CHROME});
  try {
    const page = await browser.newPage({viewport:{width:420,height:860},javaScriptEnabled:false});
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname==='/capture')return route.fulfill({contentType:'text/html',body:html});
      return route.continue();
    });
    await page.goto(origin+'/capture');
    await page.evaluate(()=>document.fonts.ready);
    await page.screenshot({path:`${process.env.RESULTS}/${name}.png`,fullPage:true});
  } finally {await browser.close();}
}
const ref = oid => `/git/objects/${oid.slice(0,2)}/${oid.slice(2)}`;
const refuse = (response, oid) => {
  const line=`ERR upload-pack: not our ref ${oid}`;
  response.writeHead(200,{'content-type':'application/x-git-upload-pack-result'}).end(`${(line.length+4).toString(16).padStart(4,'0')}${line}`);
};
async function run(fn,{entry}={}) {
  const s=await startService({entry});
  origin=s.url;
  try {
    const hub=s.github, state=hub.state;
    const make = async (name, files, size=10) => {
      const who=person(`${name}@ours.example`);
      if(lane==='upgrade'||process.env.CONTROL)s.ouro.signedUp.add(who.oid);
      const desk=await connect(s,who);
      const [{id}]=await s.rows('SELECT id FROM accounts ORDER BY rowid DESC LIMIT 1');
      const repo=hub.make(`sam/${name}`,{size});
      const {at}=repo;
      append(at,files);
      const meta=JSON.stringify({installation:repo.installation,id:repo.id,name:repo.full_name});
      await s.rows(`UPDATE accounts SET github='${meta}' WHERE id='${id}'`);
      const inspect=fn=>s.stores(db=>{
        if(db.prepare("SELECT value FROM facts WHERE name='name'").get()?.value!==id) return false;
        fn(db);
        return true;
      });
      const show=path=>git(at,'ls-tree','main','--',path) ? git(at,'show',`main:${path}`) : '';
      const ring=async n=>{for(let i=0;i<n;i++)assert.equal((await fetch(`${s.url}/__alarm/${id}`)).status,204)};
      const web=browser(s);
      const visit=async path=>{s.ouro.person=who;return web.visit(`${s.url}/${path}`)};
      return {desk,at,repo,id,inspect,show,ring,web,visit};
    };
    await fn({s,hub,state,make});
  } finally { await s.close(); }
}
const {default:trial}=await import(`./trial-${lane}.mjs`);
await trial({run,append,git,log,delay,until,picture,ref,refuse,connect,person,assert});
