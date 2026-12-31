'use strict';
// Observation only: counts servers, holds up Desk's start-up worker while hold.json says so, and stands in for GitHub in the poller.
const fs = require('node:fs'), w = require('node:worker_threads'), dir = process.env.OBS_DIR;
if (dir) {
  const log = o => fs.appendFileSync(`${dir}/events.jsonl`, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + '\n');
  const starts = () => { try { return fs.readFileSync(`${dir}/events.jsonl`, 'utf8').split('\n').filter(l => l.includes('"start":1')).length; } catch { return 0; } };
  if (w.isMainThread) {
    if (/[\\/]index\.js$/.test(process.argv[1] ?? '')) { process.env.OBS_T0 = String(Date.now()); log({ start: 1, script: process.argv[1] }); process.env.OBS_N = String(starts()); process.on('exit', c => log({ exit: c })); }
  } else if (w.workerData?.deskAdmissionWorker) {
    let h = null; try { h = JSON.parse(fs.readFileSync(`${dir}/hold.json`, 'utf8')); } catch {}
    if (h && !(h.onlyServers && Number(process.env.OBS_N) > h.onlyServers)) {
      const ms = (h.until ?? Number(process.env.OBS_T0) + h.fromStart) - Date.now();
      if (ms > 0) { log({ held: ms }); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); log({ released: 1 }); }
    }
  }
}
if (process.env.OBS_DB) {
  const db = () => JSON.parse(fs.readFileSync(process.env.OBS_DB, 'utf8'));
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', date: new Date().toUTCString(), 'x-ratelimit-remaining': '4900', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3000) } });
  const note = s => fs.appendFileSync(`${process.env.OBS_DB}.calls`, s + '\n');
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url)), d = db(), since = Date.parse(u.searchParams.get('since') ?? 0) || 0;
    note(`${init.method ?? 'GET'} ${u.pathname}${u.search}`);
    if (u.pathname === '/graphql') {
      const { query } = JSON.parse(init.body), repository = {};
      note(query.slice(0, 1500));
      for (const [, alias, n] of query.matchAll(/(\w+): issue\(number: (\d+)\)/g)) {
        const i = d.issues.find(x => x.number === Number(n)), cs = d.comments[n] ?? [];
        repository[alias] = i ? { number: i.number, state: 'OPEN', updatedAt: i.updated_at, closedByPullRequestsReferences: { totalCount: 0, nodes: [] },
          comments: { totalCount: cs.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: cs.slice().sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map(c => ({ databaseId: c.id, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at, authorAssociation: c.author_association, author: { __typename: 'User', login: c.user.login } })) },
          timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } : null;
      }
      for (const [, alias] of query.matchAll(/(\w+): object\(/g)) repository[alias] = null;
      return reply({ data: { rateLimit: { cost: 1 }, viewer: { login: 'synthetic-observer' }, repository } });
    }
    let m;
    if (u.pathname === '/user') return reply({ login: 'synthetic-observer', type: 'User' });
    if (/\/git\/matching-refs\//.test(u.pathname)) return reply([]);
    if ((m = /\/issues\/(\d+)\/comments$/.exec(u.pathname))) return reply((d.comments[m[1]] ?? []).filter(c => Date.parse(c.updated_at) >= since));
    if (/\/issues\/\d+\/(events|timeline)$/.test(u.pathname)) return reply([]);
    if ((m = /\/issues\/(\d+)$/.exec(u.pathname))) return reply(d.issues.find(x => x.number === Number(m[1])) ?? {}, 200);
    if (/\/issues$/.test(u.pathname)) return reply(d.issues.filter(i => Date.parse(i.updated_at) >= since));
    note('UNHANDLED'); return reply({ message: 'Not Found' }, 404);
  };
}
