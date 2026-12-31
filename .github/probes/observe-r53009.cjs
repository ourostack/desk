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
  const child = spawn(process.execPath, [path.join(mcp, entry), ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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

async function diag() {
  for (const entry of ['index.js', 'bootstrap.cjs']) {
    const c = { name: `old-preflight-${entry}` }; out.cases.push(c);
    const dir = path.join(base, entry), env = environment(path.join(dir, 'home')), desk = path.join(dir, 'desk');
    repoAt(desk, env); deskFiles(desk); git(desk, env, 'add', '.'); git(desk, env, 'commit', '-qm', 'base');
    const s = server(desk, env, entry);
    c.hello = await s.hello(); await s.request('tools/list');
    c.replies = []; const t = Date.now();
    for (let i = 0; i < 30; i++) { const r = await s.call('desk_status', { detail: true }); const all = strings(r); c.replies.push({ at: Date.now() - t, detail_pending: r.detail_pending ?? 'absent', state: r.state, namesDesk: all.includes(desk), namesVersion: all.includes(version), oldProbeWouldStopPolling: !r.detail_pending, body: i < 2 ? clip(JSON.stringify(r), 3000) : undefined }); if (all.includes(desk) && !r.detail_pending) { c.last = clip(JSON.stringify(r), 6000); break; } await sleep(750); }
    c.stderr = clip(s.stderr, 2000); c.exit = await s.close(); save();
  }
}

async function tidyCase(nested, staged, mode) {
  const name = `tidy ${nested ? 'nested' : 'top'} ${staged ? 'staged' : 'unstaged'} ${mode}`, c = { name }; out.cases.push(c);
  const dir = path.join(base, name.replace(/ /g, '-')), env = environment(path.join(dir, 'home')), repo = path.join(dir, 'larger repo');
  repoAt(repo, env);
  const desk = nested ? path.join(repo, 'work', 'desk') : repo, pre = nested ? 'work/desk/' : '';
  deskFiles(desk);
  const kept = 'kept-track/job/task.md', del = 'deleted-track/job/task.md', old = 'old-track/job/task.md', moved = 'new-track/job/task.md';
  for (const [f, t] of [[kept, 'kept-track'], [del, 'deleted-track'], [old, 'old-track']]) write(path.join(desk, f), card(t, `${t} synthetic task`));
  const other = ['other-project/edit.txt', 'other-project/old.txt', 'other-project/new.txt'];
  write(path.join(repo, other[0]), 'before\n'); write(path.join(repo, other[1]), 'unrelated move\n');
  git(repo, env, 'add', '.'); git(repo, env, 'commit', '-qm', 'Synthetic baseline');
  const s = server(desk, env);
  try {
    c.hello = await s.hello(); const r = await s.ready(); c.ready = r.ok; c.status = trimStatus(r.last); if (!r.ok) { c.error = 'not ready'; c.seen = r.seen; c.last = clip(JSON.stringify(r.last)); c.stderr = clip(s.stderr); return; }
    write(path.join(repo, other[0]), 'after\n'); fs.renameSync(path.join(repo, other[1]), path.join(repo, other[2])); git(repo, env, 'add', '-A', '--', ...other);
    const snap = () => git(repo, env, 'diff', '--cached', '--binary', '--', ...other) + git(repo, env, 'ls-files', '--stage', '--', ...other);
    const snap0 = snap(), h0 = git(repo, env, 'rev-parse', 'HEAD');
    fs.mkdirSync(path.dirname(path.join(desk, moved)), { recursive: true }); fs.renameSync(path.join(desk, old), path.join(desk, moved));
    let sel = [old, moved];
    if (mode === 'full') { fs.appendFileSync(path.join(desk, kept), '\nIndependent edit.\n'); fs.unlinkSync(path.join(desk, del)); sel = [kept, del, old, moved]; }
    if (staged) git(repo, env, 'add', '-A', '--', ...sel.map(x => pre + x));
    const first = mode === 'old-only' ? [old] : mode === 'new-only' ? [moved] : sel;
    c.reply = await s.call('desk_save', { tidy: true, paths: first, message: 'Independent synthetic tidy' });
    const names = () => git(repo, env, 'diff', '--name-only', '--no-renames', h0, 'HEAD').split('\n').filter(Boolean).sort();
    c.committedFirst = names();
    if (mode !== 'full') { const missing = mode === 'old-only' ? moved : old; c.namesMissing = strings(c.reply).some(x => x === missing || x.split(/[\s"'`,()]+/).some(w => w.replace(/[.:;]$/, '') === missing)); if (c.namesMissing && !c.committedFirst.length) { c.retry = await s.call('desk_save', { tidy: true, paths: [...first, missing], message: 'Independent retry' }); } }
    c.committed = names(); c.expected = sel.map(x => pre + x).sort(); c.exact = JSON.stringify(c.committed) === JSON.stringify(c.expected);
    c.unrelatedKept = snap() === snap0; c.gitStatus = git(repo, env, 'status', '--short');
  } catch (e) { c.error = clip(e.stack, 2000); } finally { c.exit = await s.close(); save(); }
}

const hash = f => fs.existsSync(f) ? createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16) : 'absent';
function crewCase(kind) {
  const c = { name: `crew ${kind}`, steps: [] }; out.cases.push(c);
  try {
    const dir = path.join(base, `crew-${kind}`), env = environment(path.join(dir, 'home')), repo = path.join(dir, 'repo');
    repoAt(repo, env); write(path.join(repo, 'README.md'), '# Synthetic\n');
    const agents = path.join(repo, 'AGENTS.md');
    write(path.join(repo, '.gitignore'), kind.startsWith('ignored') && !kind.includes('global') && !kind.includes('exclude') ? '/AGENTS.md\n' : '# none\n');
    if (kind.includes('global')) { write(path.join(dir, 'home', 'ignore'), 'AGENTS.md\n'); fs.appendFileSync(env.GIT_CONFIG_GLOBAL, `[core]\n\texcludesFile = "${path.join(dir, 'home', 'ignore').replace(/\\/g, '/')}"\n`); }
    if (kind.includes('exclude')) write(path.join(repo, '.git', 'info', 'exclude'), 'AGENTS.md\n');
    if (kind === 'tracked') write(agents, '# Repository instructions\n\nTracked.\n');
    git(repo, env, 'add', '.'); git(repo, env, 'commit', '-qm', 'base');
    if (kind.includes('origin')) { const o = path.join(dir, 'origin.git'); run('git', ['clone', '-q', '--bare', repo, o], dir, env); git(repo, env, 'remote', 'add', 'origin', o); git(repo, env, 'fetch', '-q', 'origin'); git(repo, env, 'branch', '-q', '-u', 'origin/main'); }
    if (kind.startsWith('ignored') && !kind.includes('absent')) write(agents, Buffer.from('# Personal\r\n\r\nKeep these bytes: \xe9\r\nno newline at end', 'latin1'));
    c.before = hash(agents); const h0 = git(repo, env, 'rev-parse', 'HEAD');
    for (const step of ['plan', 'apply', 'apply', 'status']) {
      const r = run(process.execPath, [path.join(mcp, 'scripts', 'crew.js'), step === 'status' ? 'status' : 'start', '--repo', repo, ...(step === 'apply' ? ['--apply'] : [])], repo, env, { soft: true });
      c.steps.push({ step, code: r.code, stdout: clip(r.stdout, 2500), stderr: clip(r.stderr, 1500), agents: hash(agents), same: hash(agents) === c.before, sections: fs.existsSync(agents) ? (fs.readFileSync(agents, 'latin1').match(/^## Crew workspace/gm) ?? []).length : 0, commits: Number(git(repo, env, 'rev-list', '--count', `${h0}..HEAD`)), crewFiles: ['_meta/crew.json', '_meta/desks.md', 'desks/_template'].filter(x => fs.existsSync(path.join(repo, x))), git: git(repo, env, 'status', '--short', '--ignored') });
    }
  } catch (e) { c.error = clip(e.stack, 2000); } save();
}

async function transcriptCase(kind, host) {
  const c = { name: `transcript ${host} ${kind}` }; out.cases.push(c);
  const SECRET = 'SYNTHETIC-PRIVATE-WORDS';
  const dir = path.join(base, `${host}-${kind}`), env = environment(path.join(dir, 'home with space')), desk = path.join(dir, 'desk');
  let s;
  try {
    repoAt(desk, env); deskFiles(desk); write(path.join(desk, 'work', 'job', 'task.md'), card('work', 'Synthetic job'));
    git(desk, env, 'add', '.'); git(desk, env, 'commit', '-qm', 'base');
    const id = randomUUID(), T = Date.now() - 60000, at = n => new Date(T + n * 1000).toISOString();
    let log, lines, payload;
    if (host === 'claude') {
      log = path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'synthetic', `${id}.jsonl`);
      const b = { sessionId: id, cwd: desk };
      lines = [
        { ...b, type: 'user', timestamp: at(0), origin: { kind: 'human' }, message: { role: 'user', content: `Please go on. ${SECRET}` } },
        { ...b, type: 'assistant', timestamp: at(1), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'mcp__plugin_desk_desk__task_focus', input: { track: 'work', slug: 'job' } }] } },
        { ...b, type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: JSON.stringify({ status: 'focused', track: 'work', slug: 'job', task_status: 'processing' }) }] }] } },
        { ...b, type: 'assistant', timestamp: at(3), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Some words without an ending.' }] } }];
      payload = { hook_event_name: 'Stop', session_id: id, transcript_path: log, cwd: desk, last_assistant_message: 'Some words without an ending.' };
    } else {
      log = path.join(env.COPILOT_HOME, 'session-state', id, 'events.jsonl');
      const e = (type, n, data) => ({ type, id: randomUUID(), timestamp: at(n), data });
      lines = [
        e('session.start', 0, { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', startTime: at(0), context: { cwd: desk } }),
        e('user.message', 1, { content: `Please go on. ${SECRET}`, interactionId: 'i1' }),
        e('tool.execution_start', 2, { toolCallId: 't1', toolName: 'desk-task_focus', arguments: { track: 'work', slug: 'job' } }),
        e('tool.execution_complete', 3, { toolCallId: 't1', success: true, result: { content: JSON.stringify({ status: 'focused', track: 'work', slug: 'job', task_status: 'processing' }) } }),
        e('assistant.message', 4, { content: 'Some words without an ending.', interactionId: 'i1' })];
      payload = { sessionId: id, timestamp: Date.now(), cwd: desk, transcriptPath: log, stopReason: 'end_turn' };
    }
    let body = Buffer.from(lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    c.byteWhereTheAddedPartStarts = body.length; c.lineWhereItStarts = lines.length + 1; const add = x => { body = Buffer.concat([body, Buffer.isBuffer(x) ? x : Buffer.from(x)]); };
    if (kind === 'null-line') add('null\n');
    if (kind === 'not-utf8') add(Buffer.concat([Buffer.from(`{"timestamp":"${at(4)}","x":"${SECRET} `), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]));
    if (kind === 'cut-off') add(`{"timestamp":"${at(4)}","x":"${SECRET}`);
    if (kind === 'not-json') add(`${SECRET} is not JSON\n{"timestamp":"${at(5)}"}\n`);
    if (kind === 'replaced' || kind === 'shortened') { const filler = JSON.stringify({ type: 'progress', timestamp: at(5), x: 'y'.repeat(4000) }) + '\n'; add(filler.repeat(100000)); }
    write(log, body);
    const rootV = plugin.replace(/\\/g, '/');
    const hook = spawn(WIN ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash', ['-c', `desk_host=${host}; desk_root="${rootV}"; . "$desk_root/hooks/turn-end.sh"`], { cwd: desk, env: { ...env, CLAUDE_PLUGIN_ROOT: rootV }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let ho = '', he = ''; hook.stdout.on('data', x => ho += x); hook.stderr.on('data', x => he += x); hook.stdin.on('error', () => {});
    const ended = new Promise(r => hook.once('exit', r)); hook.stdin.end(JSON.stringify(payload));
    const ledgers = path.join(env.XDG_STATE_HOME, 'ouroboros-skills', 'desk', 'turn-ends');
    const read = () => { try { return fs.readdirSync(ledgers).flatMap(f => fs.readFileSync(path.join(ledgers, f), 'utf8').trim().split('\n').map(x => JSON.parse(x))); } catch { return []; } };
    if (kind === 'replaced' || kind === 'shortened') { let n = 0; for (let i = 0; i < 400 && !read().length; i++) { await sleep(60); try { if (kind === 'replaced') { fs.writeFileSync(log + '.new', body.subarray(0, 5000 + i)); fs.renameSync(log + '.new', log); if (++n > 0 && i > 5) break; } else if (i > 3) { fs.truncateSync(log, 2000); break; } } catch (x) { c.swap = x.code; } if (kind === 'replaced' && i < 4) { /* the hook may not have opened the file yet */ write(log, body); } } }
    c.hookExit = await Promise.race([ended, sleep(15000)]); for (let i = 0; i < 100 && !read().length; i++) await sleep(200);
    await sleep(500); c.hookOut = clip(ho); c.hookErr = clip(he); c.ledger = read();
    const note = run(process.execPath, [path.join(plugin, 'hooks', host === 'claude' ? 'claude-turn-end-note.cjs' : 'copilot-boot-prompt.cjs')], desk, env, { soft: true, input: JSON.stringify(host === 'claude' ? { hook_event_name: 'UserPromptSubmit', session_id: id, transcript_path: log, cwd: desk, prompt: 'next' } : { sessionId: id, timestamp: Date.now(), cwd: desk, prompt: 'next' }) });
    c.note = clip(note.stdout, 2500);
    s = server(desk, env); await s.hello(); const r = await s.ready(); c.ready = r.ok; if (!r.ok) c.seen = r.seen;
    c.report = await s.call('friction_add', { error_code: 'transcript_unreadable' });
    const text = JSON.stringify(c.report); const kept = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== '.git') walk(p); } else if (/friction/i.test(p) && fs.statSync(p).size < 200000) kept.push({ file: path.relative(dir, p), text: clip(fs.readFileSync(p, 'utf8'), 6000) }); } })(dir);
    c.kept = kept; const everything = text + JSON.stringify(kept) + JSON.stringify(c.ledger);
    c.quotesTranscript = everything.includes(SECRET); c.namesInstallPath = everything.includes(release) || everything.includes(release.replace(/\\/g, '/')) || everything.includes(JSON.stringify(release).slice(1, -1));
  } catch (e) { c.error = clip(e.stack, 2000); } finally { if (s) c.exit = await s.close(); save(); }
}

function processes() {
  if (WIN) { const r = spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(git|ssh|git-remote).*' } | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"], { encoding: 'utf8', timeout: 30000 }); try { return [JSON.parse(r.stdout)].flat().map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, cmd: clip(p.CommandLine, 260) })); } catch { return []; } }
  const r = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 << 20 });
  return r.stdout.split('\n').map(l => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map(m => ({ pid: +m[1], ppid: +m[2], cmd: clip(m[3], 260) })).filter(p => /(^|\/)(git|ssh|git-remote-\w+)( |$)/.test(p.cmd));
}
let scan = { at: 0, rows: [] };
const scanned = () => { if (Date.now() - scan.at > (WIN ? 4000 : 700)) { const rows = processes(); scan = { at: Date.now(), rows }; } return scan.rows; };
const BASH = WIN ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
async function fetchCase(proto, where) {
  const c = { name: `fetch ${proto} ${where}` }; out.cases.push(c);
  const T = Date.now(), at = () => Date.now() - T, conns = [], sockets = new Set();
  const silent = net.createServer(k => { sockets.add(k); const x = { opened: at(), closed: null, first: '' }; conns.push(x); k.on('data', d => { if (!x.first) x.first = clip(d.toString('latin1').split('\r\n')[0], 120); }); k.on('error', () => {}); k.on('close', () => { x.closed = at(); sockets.delete(k); }); });
  let s;
  try {
    await new Promise(r => silent.listen(0, '127.0.0.1', r)); const port = silent.address().port; c.port = port;
    const url = proto === 'ssh' ? `ssh://git@127.0.0.1:${port}/synthetic/repo.git` : `http://127.0.0.1:${port}/synthetic/repo.git`;
    const dir = path.join(base, `${proto}-${where}`), env0 = environment(path.join(dir, 'home')), desk = path.join(dir, 'desk'), code = path.join(dir, 'code');
    const env = { ...env0, CLAUDE_PROJECT_DIR: desk, CLAUDE_PLUGIN_ROOT: plugin.replace(/\\/g, '/') };
    for (const r of [desk, code]) { repoAt(r, env); write(path.join(r, 'README.md'), '# x\n'); }
    git(code, env, 'add', '.'); git(code, env, 'commit', '-qm', 'base');
    deskFiles(desk); write(path.join(desk, 'work', 'track.md'), '---\nschema_version: 1\ntitle: "Work"\nstatus: active\ncreated: "2026-12-30T00:00:00Z"\nupdated: "2026-12-30T00:00:00Z"\n---\n');
    write(path.join(desk, 'work', 'job', 'task.md'), card('work', 'Synthetic job', where === 'task-repo' ? `repos:\n  - name: synthetic/repo\n    mode: local\n    local_path: ${JSON.stringify(code)}` : 'repos: []'));
    git(desk, env, 'add', '.'); git(desk, env, 'commit', '-qm', 'base');
    const target = where === 'task-repo' ? code : desk;
    git(target, env, 'remote', 'add', 'origin', url); git(target, env, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); git(target, env, 'config', 'branch.main.remote', 'origin'); git(target, env, 'config', 'branch.main.merge', 'refs/heads/main');
    const rootV = plugin.replace(/\\/g, '/'), id = randomUUID();
    const hook = spawn(BASH, ['-c', `desk_host=claude; desk_root="${rootV}"; . "$desk_root/hooks/session-start.sh"`], { cwd: desk, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let ho = '', he = ''; hook.stdout.on('data', x => ho += x); hook.stderr.on('data', x => he += x); hook.stdin.on('error', () => {}); hook.on('error', e => he += e.stack);
    c.hook = { started: at() }; hook.once('close', code => { c.hook.ended = at(); c.hook.code = code; });
    hook.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: id, transcript_path: path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'x', `${id}.jsonl`), cwd: desk }));
    s = server(desk, env, 'bootstrap.cjs', ['--root', desk]);
    await s.hello(); c.seenProcesses = {};
    const statuses = []; let stop = false;
    const poll = (async () => { while (!stop) { const t = at(); const r = await s.call('desk_status', {}); const all = strings(r); statuses.push({ asked: t, took: at() - t, state: r.state, version: all.includes(version), desk: all.includes(desk) }); await sleep(3000); } })();
    const mine = () => scanned().filter(p => p.cmd.includes(String(port)) || p.cmd.includes(`${proto}-${where}`));
    const watch = Number(process.env.OBS_WATCH_MS ?? 100000);
    while (at() < watch) { for (const p of mine()) { const o = c.seenProcesses[p.pid] ?? { ppid: [p.ppid], cmd: p.cmd, first: at() }; o.last = at(); if (!o.ppid.includes(p.ppid)) o.ppid.push(p.ppid); c.seenProcesses[p.pid] = o; } await sleep(700); }
    stop = true; await poll; c.statuses = { count: statuses.length, first: statuses.slice(0, 5), slowest: Math.max(...statuses.map(x => x.took)), last: statuses.at(-1) };
    c.lastStatus = clip(JSON.stringify(await s.call('desk_status', { detail: true })), 6000);
    c.hook.out = clip(ho, 1800); c.hook.err = clip(he, 800);
    c.atEnd = { at: at(), open: conns.filter(x => x.closed === null).length };
    c.exit = await s.close(); await sleep(75000);
    c.afterDeskClosed = { at: at(), open: conns.filter(x => x.closed === null).length, processes: mine() }; c.connections = conns.slice(0, 40);
  } catch (e) { c.error = clip(e.stack, 2000); c.connections = conns; if (s) await s.close(); } finally { for (const k of sockets) k.destroy(); silent.close(); save(); }
}

(async () => {
  if (version !== out.expected) throw new Error(`release is ${version}, not ${out.expected}`);
  save();
  if (suite === 'diag') await diag();
  if (suite === 'tidy') { for (const n of [false, true]) for (const st of [true, false]) for (const m of ['full', 'old-only', 'new-only']) await tidyCase(n, st, m); for (const k of ['ignored-present', 'ignored-absent', 'ignored-global', 'ignored-exclude', 'ignored-origin', 'tracked', 'normal-new']) crewCase(k); }
  if (suite === 'transcript') for (const h of ['claude', 'copilot']) for (const k of ['healthy', 'null-line', 'not-utf8', 'cut-off', 'not-json', 'replaced', 'shortened']) await transcriptCase(k, h);
  if (suite === 'fetch') await Promise.all(['http', 'ssh'].flatMap(p => ['desk', 'task-repo'].map(w => fetchCase(p, w))));
  out.done = true; save();
})().catch(e => { out.fatal = clip(e.stack, 3000); save(); }).finally(() => process.exit(0));
