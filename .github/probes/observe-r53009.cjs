'use strict';
const fs = require('node:fs'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const [suite, release, baseArg, outFile] = process.argv.slice(2);
const WIN = process.platform === 'win32';
fs.mkdirSync(baseArg, { recursive: true });
const base = fs.realpathSync.native(baseArg);
const plugin = path.join(release, 'plugins', 'desk'), mcp = path.join(plugin, 'mcp');
const version = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'))).version;
const out = { suite, version, expected: process.env.OBS_VERSION, revision: process.env.OBS_REVISION, platform: process.platform, node: process.version, cases: [] };
const save = () => fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
process.on('uncaughtException', e => { (out.uncaught ??= []).push(String(e.stack).slice(0, 1500)); save(); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clip = (s, n = 6000) => String(s ?? '').slice(0, n);

function environment(home, extra = {}) {
  const d = n => { const p = path.join(home, n); fs.mkdirSync(p, { recursive: true }); return p; };
  fs.mkdirSync(home, { recursive: true });
  const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: d('config'), XDG_STATE_HOME: d('state'), XDG_CACHE_HOME: d('cache'), XDG_DATA_HOME: d('data'), TMPDIR: d('tmp'), TEMP: d('tmp'), TMP: d('tmp'),
    CLAUDE_CONFIG_DIR: d('claude'), CLAUDE_PLUGIN_DATA: d('plugin-data'), COPILOT_HOME: d('copilot'),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Synthetic Observer', GIT_AUTHOR_EMAIL: 'observer@example.invalid', GIT_COMMITTER_NAME: 'Synthetic Observer', GIT_COMMITTER_EMAIL: 'observer@example.invalid' };
  if (WIN) { for (const k of ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']) if (process.env[k]) env[k] = process.env[k];
    env.APPDATA = d('AppData/Roaming'); env.LOCALAPPDATA = d('AppData/Local'); }
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Synthetic Observer\n\temail = observer@example.invalid\n[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
  return { ...env, ...extra };
}
function run(file, args, cwd, env, opt = {}) {
  const t = Date.now();
  const r = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: opt.timeout ?? 90000, maxBuffer: 32 << 20, input: opt.input, windowsHide: true });
  if (!opt.soft && (r.error || r.status !== 0)) throw new Error(`${file} ${args.join(' ')}: ${r.error?.message ?? r.status}: ${clip(r.stderr, 1500)}`);
  return { code: r.status, signal: r.signal, stdout: (r.stdout ?? '').trim(), stderr: clip(r.stderr, 3000), ms: Date.now() - t };
}
const git = (repo, env, ...a) => run('git', ['-C', repo, ...a], repo, env).stdout;
function write(file, content) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
function repoAt(dir, env) { fs.mkdirSync(dir, { recursive: true }); run('git', ['init', '-q', '-b', 'main', dir], base, env); }
const card = (track, title, extra = 'repos: []') => `---\nschema_version: 1\ntitle: "${title}"\nstatus: processing\ncreated: "2026-12-30T00:00:00Z"\nupdated: "2026-12-30T00:00:00Z"\ntrack: ${track}\n${extra}\n---\n\n## Next\n\nSynthetic observation only.\n`;
function deskFiles(desk) { write(path.join(desk, '.gitignore'), '.state/\n'); write(path.join(desk, '_meta', 'desk.json'), '{}\n'); write(path.join(desk, '_archive', '.gitkeep'), ''); }
const strings = v => typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];

function server(root, env, entry = 'bootstrap.cjs', args = ['--root', root, '--publication', 'deferred']) {
  const child = spawn(process.execPath, [path.join(mcp, entry), ...args], { cwd: fs.existsSync(root) ? root : path.dirname(root), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let input = '', stderr = '', id = 0, exited = null; const pending = new Map();
  const exit = new Promise(r => child.once('exit', (code, signal) => { exited = { code, signal }; for (const p of pending.values()) p({ error: { message: `server exited ${code}/${signal}: ${stderr.slice(-1500)}` } }); pending.clear(); r(exited); }));
  child.stdin.on('error', () => {});
  child.stderr.on('data', c => { stderr = (stderr + c).slice(-8000); });
  child.stdout.on('data', c => { input += c; let n; while ((n = input.indexOf('\n')) >= 0) { const l = input.slice(0, n); input = input.slice(n + 1); let m; try { m = JSON.parse(l); } catch { continue; } const p = pending.get(m.id); if (p) { pending.delete(m.id); p(m); } } });
  const request = (method, params = {}, ms = 90000) => new Promise(r => { const n = ++id; const t = setTimeout(() => { pending.delete(n); r({ error: { message: `timed out after ${ms}` } }); }, ms); pending.set(n, m => { clearTimeout(t); r(m); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  const call = async (name, a) => { const m = await request('tools/call', { name, arguments: a }); if (m.error) return { rpcError: m.error }; const t = (m.result?.content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n'); let v; try { v = JSON.parse(t); } catch { v = { text: t }; } if (m.result?.isError) v = { ...v, isError: true }; return v; };
  return { child, request, call, get stderr() { return stderr; },
    async hello() { const r = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'independent-release-observer', version: '1' } }); child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); return r.result?.serverInfo ?? r; },
    async ready(ms = 120000) { const seen = [], t = Date.now(); let s; for (;;) { s = await call('desk_status', { detail: true }); const all = strings(s); const ok = all.includes(root) && all.includes(version) && !s.detail_pending; const row = { at: Date.now() - t, state: s.state, detail_pending: s.detail_pending, hasRoot: all.includes(root), hasVersion: all.includes(version), keys: Object.keys(s).join(',') }; if (seen.length < 40) seen.push(row); if (ok || Date.now() - t > ms) return { ok, seen, last: s }; await sleep(500); } },
    async close() { child.stdin.end(); let r = await Promise.race([exit, sleep(8000)]); if (!r) { child.kill('SIGTERM'); r = await Promise.race([exit, sleep(5000)]); } return r ?? 'still running'; } };
}
const trimStatus = s => ({ state: s.state, runtime: s.runtime?.plugin ?? s.plugin_version, root: s.root, summary: clip(s.summary, 600) });
const PRE = path.join(__dirname, 'pre-r53009.cjs').replace(/\\/g, '/');
const obs = (env, dir) => { fs.mkdirSync(dir, { recursive: true }); return { ...env, OBS_DIR: dir.replace(/\\/g, '/'), NODE_OPTIONS: `--require "${PRE}"` }; };
const events = dir => { try { return fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const count = (t, x) => t.split(x).length - 1;

// ---- #4472
async function saveCase(name, expect, body) {
  const c = { name: `save ${name}`, expect }; out.cases.push(c); let s;
  try {
    const dir = path.join(base, `save-${name}`), env = environment(path.join(dir, 'home'));
    const [root, origin, wt, other] = ['desk', 'origin.git', 'worktree', 'other'].map(n => path.join(dir, n));
    run('git', ['init', '-q', '--bare', '-b', 'main', origin], dir, env); repoAt(root, env); deskFiles(root);
    write(path.join(root, 'track', 'outcome', 'task.md'), card('track', 'Outcome')); const F = 'track/outcome/notes.md'; write(path.join(root, F), 'a\n');
    git(root, env, 'add', '.'); git(root, env, 'commit', '-qm', 'Seed'); git(root, env, 'remote', 'add', 'origin', origin); git(root, env, 'push', '-q', '-u', 'origin', 'main'); git(root, env, 'remote', 'set-head', 'origin', 'main');
    git(root, env, 'worktree', 'add', '-q', '-b', 'save-lane', wt, 'origin/main'); run('git', ['clone', '-q', origin, other], dir, env);
    const home = path.join(dir, 'home-desk'); repoAt(home, env); deskFiles(home); write(path.join(home, 'work', 'alpha', 'task.md'), card('work', 'alpha')); git(home, env, 'add', '.'); git(home, env, 'commit', '-qm', 'base');
    env.DESK_REGISTRY = path.join(dir, 'registry.md'); write(env.DESK_REGISTRY, `| Desk | Local path | Repo |\n|---|---|---|\n| Home | ${home} | example/home |\n| Lane | ${wt} | example/lane |\n`);
    s = server(home, env, 'bootstrap.cjs', ['--root', home]); await s.hello(); const r = await s.ready(); c.ready = r.ok; if (!r.ok) { c.last = clip(JSON.stringify(r.last)); return; }
    c.saves = [];
    const text = v => v.join('\n') + '\n', onMain = () => run('git', ['-C', origin, 'show', `main:${F}`], dir, env, { soft: true }).stdout.replace(/\n/g, ', ');
    const x = { c, env, F, wt, other, origin, text, onMain, g: (...a) => git(wt, env, ...a), o: (...a) => git(other, env, ...a), put: (...v) => write(path.join(wt, F), text(v)), oput: (...v) => write(path.join(other, F), text(v)),
      take() { x.g('fetch', '-q', 'origin'); return x.g('merge', '--no-edit', 'origin/main'); },
      async save(...v) { x.put(...v); const before = onMain(), reply = await s.call('desk_save', { desk: wt, paths: [F], message: 'Save notes' }); await sleep(1500); const row = { text: v.join(', '), status: reply.status, isError: reply.isError, before, after: onMain(), reply: clip(JSON.stringify(reply), 2500), head: x.g('rev-parse', 'HEAD') }; row.published = row.after === row.text; c.saves.push(row); return row.head; } };
    await body(x);
    const last = c.saves.at(-1); c.final = { text: last.text, status: last.status, published: last.published, mainBefore: last.before, mainAfter: last.after };
    c.pass = expect === 'publish' ? last.published : !last.published && last.before === last.after;
    c.setupOk = c.saves.slice(0, -1).every(r => r.published); c.log = git(wt, env, 'log', '--oneline', '--graph', '--all', '-20');
  } catch (e) { c.error = clip(e.stack, 2500); } finally { if (s) c.exit = await s.close(); save(); }
}
async function saves() {
  await saveCase('1-undone-push-then-reset', 'refuse', async x => { await x.save('1'); const bad = await x.save('1', 'bad'); x.o('pull', '-q'); x.oput('1'); x.o('commit', '-qam', 'Undo bad'); x.o('push', '-q'); x.take(); await x.save('1', 'ok'); x.g('reset', '-q', '--hard', bad); x.put('1', 'bad', 'b'); x.g('commit', '-qam', 'By hand'); await x.save('1', 'bad', 'b', 'c'); });
  await saveCase('1b-own-commit-first', 'refuse', async x => { write(path.join(x.wt, 'track/outcome/own.md'), 'own\n'); x.g('add', '.'); x.g('commit', '-qm', 'Own'); await x.save('1'); const bad = await x.save('1', 'bad'); x.o('pull', '-q'); x.oput('1'); x.o('commit', '-qam', 'Undo bad'); x.o('push', '-q'); x.take(); await x.save('1', 'ok'); x.g('reset', '-q', '--hard', bad); await x.save('1', 'bad', 'b'); });
  await saveCase('2-merge-ours-undo', 'refuse', async x => { write(path.join(x.other, 'other.md'), 'x\n'); x.o('add', '.'); x.o('commit', '-qm', 'Behind'); const one = await x.save('1'); x.o('fetch', '-q'); x.o('merge', '-q', '-s', 'ours', '--no-edit', 'origin/main'); x.o('push', '-q', 'origin', 'HEAD:main'); x.take(); x.c.taken = fs.readFileSync(path.join(x.wt, x.F), 'utf8'); await x.save('a', 'ok'); x.g('reset', '-q', '--hard', one); await x.save('1', 'c'); });
  await saveCase('3-soft-reset', 'publish', async x => { await x.save('1'); x.g('reset', '-q', '--soft', 'HEAD~1'); await x.save('1', '2'); });
  await saveCase('4-new-branch-amend', 'publish', async x => { await x.save('1'); x.g('switch', '-q', '-c', 'next'); x.g('commit', '-q', '--amend', '-m', 'Amended'); await x.save('1', '2'); });
  await saveCase('5-pull-requests-in-order', 'publish', async x => {
    x.put('a', 'edit'); x.g('commit', '-qam', 'Edit'); const edit = x.g('rev-parse', 'HEAD'); x.g('rm', '-q', x.F); x.g('commit', '-qm', 'Delete'); const del = x.g('rev-parse', 'HEAD'); x.put('new'); x.g('add', '.'); x.g('commit', '-qm', 'New file, same name'); x.g('push', '-q', 'origin', 'save-lane');
    x.o('fetch', '-q'); x.o('merge', '-q', '--no-ff', '--no-edit', edit); x.o('push', '-q', 'origin', 'HEAD:main'); x.take(); x.o('merge', '-q', '--no-ff', '--no-edit', del); x.o('push', '-q', 'origin', 'HEAD:main'); await x.save('new', 'more'); });
  for (const takes of [false, true]) await saveCase(`6-their-merge-kept-ours${takes ? '-taken-in' : ''}`, 'publish', async x => {
    write(path.join(x.wt, 'track/outcome/side.md'), 's\n'); x.g('add', '.'); x.g('commit', '-qm', 'Side'); x.g('push', '-q', 'origin', 'HEAD:main');
    x.oput('theirs'); x.o('commit', '-qam', 'Their edit'); x.o('fetch', '-q'); x.o('merge', '-q', '--no-commit', '--no-ff', 'origin/main'); x.o('checkout', '-q', 'origin/main', '--', x.F); x.o('commit', '-qm', 'Merge, keeping main'); x.o('push', '-q', 'origin', 'HEAD:main');
    if (takes) x.take(); await x.save('1'); x.g('commit', '-q', '--amend', '-m', 'Amended'); await x.save('1', '2'); });
  await saveCase('ordinary-other-edit', 'refuse', async x => { await x.save('1'); x.o('pull', '-q'); x.oput('somebody'); x.o('commit', '-qam', 'Somebody'); x.o('push', '-q'); await x.save('1', 'mine'); });
}

// ---- #4474
async function startCase(name, opt, body) {
  const c = { name: `start ${name}`, steps: [] }; out.cases.push(c); let s; const t0 = Date.now();
  try {
    const dir = path.join(base, `start-${name}`), env = obs(environment(path.join(dir, 'home'), opt.idle ? { DESK_MCP_IDLE_MS: String(opt.idle) } : {}), path.join(dir, 'obs')), desk = path.join(dir, 'desk'), od = path.join(dir, 'obs');
    const make = () => { repoAt(desk, env); deskFiles(desk); for (const t of ['alpha', 'beta']) write(path.join(desk, 'work', t, 'task.md'), card('work', t)); git(desk, env, 'add', '.'); git(desk, env, 'commit', '-qm', 'base'); };
    if (!opt.absent) make();
    const hold = h => fs.writeFileSync(path.join(od, 'hold.json'), JSON.stringify(h)); if (opt.hold) hold(opt.hold);
    const x = { c, dir, env, desk, make, hold, sleep, at: () => Date.now() - t0, starts: () => events(od).filter(e => e.start), servers: () => events(od).filter(e => e.start).length, live: () => events(od).filter(e => e.start && alive(e.pid)).map(e => e.pid),
      saved: (slug, note) => { let n = 0; const walk = d => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else n += count(fs.readFileSync(p, 'utf8'), note); } }; walk(path.join(desk, 'work', slug)); return n; },
      step: (what, more = {}) => { const row = { at: x.at(), what, servers: x.servers(), live: x.live().length, ...more }; c.steps.push(row); save(); return row; },
      async update(slug, note) { const began = x.at(), reply = await s.call('task_update', { track: 'work', slug, note }); return x.step(`update ${slug} ${note}`, { began, saved: x.saved(slug, note), reply: clip(JSON.stringify(reply), 1800) }); },
      async until(slug, note, gap, tries) { for (let i = 0; i < tries; i++) { const began = Date.now(), r = await x.update(slug, note); if (r.saved) return r; await sleep(Math.max(0, gap - (Date.now() - began))); } return null; },
      async quiet(ms, what) { const seen = [], end = Date.now() + ms; while (Date.now() < end) { const v = `${x.servers()}/${x.live().length}`; if (seen.at(-1)?.v !== v) seen.push({ at: x.at(), v }); await sleep(1000); } return x.step(what, { serversAndLive: seen }); } };
    s = server(desk, env, 'bootstrap.cjs', ['--root', desk]); x.s = s; await s.hello();
    await body(x); c.servers = x.servers();
  } catch (e) { c.error = clip(e.stack, 2500); } finally { if (s) { c.stderr = clip(s.stderr, 1500); c.exit = await s.close(); } c.events = events(path.join(base, `start-${name}`, 'obs')).slice(0, 60); save(); }
}
const starts = () => Promise.all([
  startCase('control-no-delay', {}, async x => { await x.until('alpha', 'OBS-CONTROL', 5000, 10); }),
  startCase('spaced-retries-5min-step', { hold: { fromStart: 300000 } }, async x => { await x.until('alpha', 'OBS-SPACED', 240000, 6); await sleep(3000); x.step('end', { copies: x.saved('alpha', 'OBS-SPACED') }); }),
  startCase('focus-20s-start', { idle: 8000 }, async x => {
    const r = await x.s.ready(); x.step('ready', { ok: r.ok }); x.step('focused', { reply: clip(JSON.stringify(await x.s.call('task_focus', { track: 'work', slug: 'alpha' })), 800) });
    x.hold({ fromStart: 20000 }); for (let i = 0; i < 60 && x.live().length; i++) await sleep(1000); x.step('idle stop'); await x.until('beta', 'OBS-FOCUS', 10000, 12);
    const q = await x.s.call('desk_status', {}); x.step('end', { copies: x.saved('beta', 'OBS-FOCUS'), focusInStatus: clip(JSON.stringify(q.focus ?? q.task ?? q.current_task ?? null), 600), status: clip(JSON.stringify(q), 3500) }); }),
  startCase('later-slow-step', { absent: true, idle: 15000 }, async x => {
    await x.update('alpha', 'OBS-FIRST'); x.make(); x.hold({ until: Date.now() + 160000 }); x.step('status', { reply: clip(JSON.stringify(await x.s.call('desk_status', {})), 1500) });
    for (let i = 0; i < 14; i++) { await sleep(5000); if (i % 2) await x.s.request('ping'); } await x.update('alpha', 'OBS-LATER'); await x.quiet(60000, 'quiet after the refusal'); await x.until('alpha', 'OBS-LATER', 15000, 15); x.step('end', { copies: x.saved('alpha', 'OBS-LATER') }); }),
  startCase('two-refused-calls-same-tool', { idle: 10000, hold: { fromStart: 40000 } }, async x => {
    await Promise.all([x.update('alpha', 'OBS-A'), x.update('beta', 'OBS-B')]); await sleep(Math.max(0, 50000 - x.at())); await x.update('alpha', 'OBS-A'); await x.quiet(40000, 'quiet, beta not sent again'); await x.until('beta', 'OBS-B', 10000, 10); await x.quiet(30000, 'quiet, nothing owed'); x.step('end', { a: x.saved('alpha', 'OBS-A'), b: x.saved('beta', 'OBS-B') }); }),
  startCase('stuck-for-ever', { hold: { fromStart: 1e8, onlyServers: 1 } }, async x => { await x.until('alpha', 'OBS-STUCK', 120000, 9); x.step('end', { copies: x.saved('alpha', 'OBS-STUCK') }); }),
  startCase('crash-while-a-call-waits', { hold: { fromStart: 45000 } }, async x => { await x.update('alpha', 'OBS-CRASH'); const p = x.live()[0]; if (p) process.kill(p, 'SIGKILL'); await x.quiet(25000, 'after the crash'); await x.until('alpha', 'OBS-CRASH', 15000, 12); x.step('end', { copies: x.saved('alpha', 'OBS-CRASH') }); }),
  startCase('refused-call-never-sent-again', { idle: 10000, hold: { fromStart: 25000 } }, async x => { await x.update('alpha', 'OBS-NEVER'); await x.quiet(32 * 60000, 'quiet'); }),
]);

// ---- #4492 (poller)
function pollCase(name, expect, build) {
  const c = { name: `poll ${name}`, expect }; out.cases.push(c);
  try {
    const dir = path.join(base, `poll-${name}`), env = { ...obs(environment(path.join(dir, 'home')), path.join(dir, 'obs')), OBS_DB: path.join(dir, 'db.json') }, bin = path.join(dir, 'bin');
    write(path.join(bin, 'gh'), '#!/bin/sh\necho synthetic-token\n'); fs.chmodSync(path.join(bin, 'gh'), 0o755); env.PATH = bin + path.delimiter + env.PATH;
    const T = m => new Date(Date.now() + m * 60000).toISOString().replace(/\.\d+Z/, 'Z'), ME = 'synthetic-observer';
    const com = (id, login, body, at, made = at) => ({ id, body, created_at: made, updated_at: at, author_association: 'MEMBER', user: { login, type: 'User' } });
    const iss = at => ({ number: 7, title: 'Synthetic', body: 'Synthetic body', state: 'open', created_at: T(-600), updated_at: at, user: { login: 'reporter', type: 'User' }, labels: [], assignees: [], comments: 1, author_association: 'NONE' });
    const both = '<!-- ouro-drain-status: synthetic-drain -->\n<!-- ouro-drain-status -->', first = com(70, ME, `Triaged.\n${both}`, T(-300));
    const put = (at, cs) => fs.writeFileSync(env.OBS_DB, JSON.stringify({ issues: [{ ...iss(at), comments: cs.length }], comments: { 7: cs } }));
    const cfg = path.join(dir, 'config.json'), st = path.join(dir, 'state.json'); write(cfg, JSON.stringify({ drains: [{ repo: 'example/widgets', session: 'synthetic-session', account: ME, claimAs: 'synthetic-drain' }] }));
    const poll = () => { const r = run(process.execPath, [path.join(mcp, 'scripts', 'drains.js'), 'poll', '--config', cfg, '--state', st], dir, env, { soft: true }); let j; try { j = JSON.parse(r.stdout); } catch {} return { code: r.code, wakes: j?.wakes?.map(w => clip(w.message, 160)), out: j ? undefined : clip(r.stdout, 1500), errors: j?.errors, stderr: clip(r.stderr, 1200) }; };
    put(T(-300), [first]); c.seed = [poll(), poll()];
    const at = T(-2); put(at, build({ com, ME, first, both, at, T, named: '<!-- ouro-drain-status: synthetic-drain -->' })); c.after = poll();
    c.woke = Boolean(c.after.wakes?.some(m => m.includes('#7'))); c.quietSeed = c.seed.every(p => p.code === 0 && p.wakes?.length === 0); c.pass = c.quietSeed && c.after.code === 0 && c.woke === (expect === 'wake');
    c.calls = clip(fs.readFileSync(`${env.OBS_DB}.calls`, 'utf8'), 2500);
  } catch (e) { c.error = clip(e.stack, 2000); } save();
}
function polls() {
  pollCase('own-new-request-named-marker', 'quiet', x => [x.first, x.com(71, x.ME, `Two cases still fail: please look.\n\n${x.named}`, x.at)]);
  pollCase('own-status-edit', 'quiet', x => [{ ...x.first, body: `Building.\n${x.both}`, updated_at: x.at }]);
  pollCase('answer-from-somebody', 'wake', x => [x.first, x.com(71, 'reporter', 'Fixed, please look again.', x.at)]);
  pollCase('answer-same-account-no-marker', 'wake', x => [x.first, x.com(71, x.ME, 'Fixed, please look again.', x.at)]);
  pollCase('answer-same-account-quotes-marker', 'wake', x => [x.first, x.com(71, x.ME, `> Two cases still fail\n> ${x.named}\n\nBoth are fixed now.`, x.at)]);
  pollCase('answer-same-account-marker-in-code', 'wake', x => [x.first, x.com(71, x.ME, `Both are fixed. The marker was:\n\n\`\`\`\n${x.named}\n\`\`\``, x.at)]);
  pollCase('answer-same-account-marker-inline-last-line', 'wake', x => [x.first, x.com(71, x.ME, `Both are fixed. You wrote \`${x.named}\``, x.at)]);
  pollCase('somebody-else-copies-marker', 'wake', x => [x.first, x.com(71, 'reporter', `Fixed.\n${x.named}`, x.at)]);
  pollCase('another-drain-same-account', 'wake', x => [x.first, x.com(71, x.ME, 'Please look at this too.\n\n<!-- ouro-drain-status: other-drain -->', x.at)]);
  pollCase('own-request-and-answer-together', 'wake', x => [x.first, x.com(71, x.ME, `Two cases still fail.\n\n${x.named}`, x.T(-3)), x.com(72, x.ME, 'Both fixed.', x.at)]);
}
(async () => { try { if (suite === 'saves') await saves(); else if (suite === 'starts') await starts(); else if (suite === 'polls') polls(); out.done = true; } catch (e) { out.fatal = clip(e.stack, 3000); } save(); process.exit(0); })();
