'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');

const [release, base] = process.argv.slice(2);
const expectedVersion = process.env.OBSERVER_VERSION;
const expectedRevision = process.env.OBSERVER_REVISION;
const started = Date.now();
const results = [];
const resources = [];
const processes = [];
const mcp = path.join(release, 'plugins', 'desk', 'mcp');
const version = JSON.parse(fs.readFileSync(path.join(release, 'plugins', 'desk', '.claude-plugin', 'plugin.json'))).version;
assert.equal(version, expectedVersion);

function emit(type, value) {
  const row = { type, version, elapsedMs: Date.now() - started, ...value };
  console.log(JSON.stringify(row));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\`\`\`json\n${JSON.stringify(row, null, 2)}\n\`\`\`\n`);
}

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  resources.push(dir);
  return dir;
}

function write(file, content) {
  mkdir(path.dirname(file));
  fs.writeFileSync(file, content);
  resources.push(file);
}

function environment(home) {
  mkdir(home);
  return {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: mkdir(path.join(home, 'config')),
    XDG_STATE_HOME: mkdir(path.join(home, 'state')),
    XDG_CACHE_HOME: mkdir(path.join(home, 'cache')),
    XDG_DATA_HOME: mkdir(path.join(home, 'data')),
    TMPDIR: mkdir(path.join(home, 'tmp')),
    CLAUDE_CONFIG_DIR: mkdir(path.join(home, 'claude')),
    CLAUDE_PLUGIN_DATA: mkdir(path.join(home, 'plugin-data')),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Synthetic Observer',
    GIT_AUTHOR_EMAIL: 'observer@example.invalid',
    GIT_COMMITTER_NAME: 'Synthetic Observer',
    GIT_COMMITTER_EMAIL: 'observer@example.invalid',
  };
}

function command(file, args, cwd, env, allowFailure = false) {
  const t = Date.now();
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024 });
  processes.push({ pid: result.pid, executable: file, args, cwd, deadlineMs: 60000, code: result.status, signal: result.signal });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) throw new Error(`${file} ${args.join(' ')}: ${result.status}: ${result.stderr.slice(0, 2000)}`);
  return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim().slice(0, 3000), elapsedMs: Date.now() - t };
}

function git(repo, env, ...args) {
  return command('git', ['-C', repo, ...args], repo, env).stdout;
}

function initializeRepo(repo, env) {
  mkdir(repo);
  git(repo, env, 'init', '-q', '-b', 'main');
  git(repo, env, 'config', 'user.name', 'Synthetic Observer');
  git(repo, env, 'config', 'user.email', 'observer@example.invalid');
}

function card(track, title) {
  return `---\nschema_version: 1\ntitle: "${title}"\nstatus: drafting\ncreated: "2026-12-30T00:00:00Z"\nupdated: "2026-12-30T00:00:00Z"\ntrack: ${track}\nrepos: []\n---\n\n## Next\n\nSynthetic observation only.\n`;
}

function parseTool(reply) {
  if (reply.error) return { rpcError: reply.error };
  const content = reply.result?.content;
  if (!Array.isArray(content)) return reply.result;
  const text = content.filter(x => x.type === 'text').map(x => x.text).join('\n');
  try { return JSON.parse(text); } catch { return { text, isError: reply.result?.isError }; }
}

function openServer(root, env, label) {
  const child = spawn(process.execPath, [path.join(mcp, 'index.js'), '--root', root, '--publication', 'deferred'], {
    cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let input = '';
  let stderr = '';
  let nextId = 0;
  let exited = false;
  const pending = new Map();
  const exit = new Promise(resolve => child.once('exit', (code, signal) => {
    exited = true;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}/${signal}: ${stderr.slice(-1800)}`));
    }
    pending.clear();
    resolve({ code, signal });
  }));
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-6000); });
  child.stdout.on('data', chunk => {
    input += chunk;
    let newline;
    while ((newline = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(message.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  });
  const deadline = setTimeout(() => {
    if (!exited) {
      emit('process-deadline', { label, pid: child.pid, deadlineMs: 120000 });
      child.kill('SIGTERM');
    }
  }, 120000);
  emit('process-start', { label, pid: child.pid, executable: process.execPath, entry: path.join(mcp, 'index.js'), deadlineMs: 120000 });
  function request(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} timed out: ${stderr.slice(-1800)}`));
      }, 45000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  return {
    request,
    notify: (method, params = {}) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`),
    call: async (name, args) => parseTool(await request('tools/call', { name, arguments: args })),
    async close() {
      child.stdin.end();
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      let result = await Promise.race([exit, delay(4000).then(() => null)]);
      if (!result && !exited) {
        child.kill('SIGTERM');
        result = await Promise.race([exit, delay(4000).then(() => null)]);
      }
      clearTimeout(deadline);
      emit('process-exit', { label, pid: child.pid, result, cleanup_pending: !exited });
      assert(exited, 'owned server did not exit');
    },
  };
}

function diffNames(repo, env, before) {
  return git(repo, env, 'diff', '--name-only', '--no-renames', before, 'HEAD').split('\n').filter(Boolean).sort();
}

function stagedSnapshot(repo, env, names) {
  return git(repo, env, 'diff', '--cached', '--binary', '--', ...names);
}

function indexSnapshot(repo, env, names) {
  return git(repo, env, 'ls-files', '--stage', '--', ...names);
}

function stringValues(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringValues);
  return [];
}

async function tidy(nested, staged, mode) {
  const label = `${nested ? 'nested' : 'root'}-${staged ? 'staged' : 'unstaged'}-${mode}`;
  const t = Date.now();
  const caseRoot = mkdir(path.join(base, label));
  const env = environment(path.join(caseRoot, 'home'));
  const repo = path.join(caseRoot, 'larger repo');
  initializeRepo(repo, env);
  const desk = nested ? mkdir(path.join(repo, 'work', 'desk')) : repo;
  const prefix = nested ? 'work/desk/' : '';
  write(path.join(desk, '.gitignore'), '.state/\n');
  write(path.join(desk, '_meta', 'desk.json'), '{}\n');
  write(path.join(desk, '_archive', '.gitkeep'), '');
  const kept = 'kept-track/job/task.md';
  const deleted = 'deleted-track/job/task.md';
  const old = 'old-track/job/task.md';
  const moved = 'new-track/job/task.md';
  for (const [file, track] of [[kept, 'kept-track'], [deleted, 'deleted-track'], [old, 'old-track']]) {
    write(path.join(desk, file), card(track, `${track} synthetic task`));
  }
  const unrelated = nested ? ['other-project/edit.txt', 'other-project/old.txt', 'other-project/new.txt'] : ['unrelated/edit.txt', 'unrelated/old.txt', 'unrelated/new.txt'];
  write(path.join(repo, unrelated[0]), 'before unrelated edit\n');
  write(path.join(repo, unrelated[1]), 'unrelated move\n');
  git(repo, env, 'add', '.');
  git(repo, env, 'commit', '-qm', 'Synthetic baseline');
  const server = openServer(desk, env, label);
  try {
    const hello = await server.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'independent-release-observer', version: '1' } });
    server.notify('notifications/initialized');
    const tools = await server.request('tools/list');
    if (label === 'root-staged-full') emit('public-tool-contract', { tools: tools.result?.tools?.filter(x => ['desk_save', 'desk_status'].includes(x.name)) });
    let status;
    for (let attempt = 0; attempt < 8; attempt++) {
      status = await server.call('desk_status', { detail: true });
      if (!status.detail_pending) break;
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    emit('runtime-preflight', { label, hello: hello.result, status });
    assert(stringValues(status).includes(desk), 'desk_status did not name the synthetic desk');
    assert.equal(status.runtime?.plugin?.version, version, 'serving plugin version mismatch');
    write(path.join(repo, unrelated[0]), 'after unrelated edit\n');
    fs.renameSync(path.join(repo, unrelated[1]), path.join(repo, unrelated[2]));
    git(repo, env, 'add', '-A', '--', ...unrelated);
    const unrelatedBefore = stagedSnapshot(repo, env, unrelated);
    const unrelatedIndex = indexSnapshot(repo, env, unrelated);
    const before = git(repo, env, 'rev-parse', 'HEAD');
    mkdir(path.dirname(path.join(desk, moved)));
    resources.push(path.join(desk, moved));
    fs.renameSync(path.join(desk, old), path.join(desk, moved));
    let selected = [old, moved];
    if (mode === 'full') {
      fs.appendFileSync(path.join(desk, kept), '\nIndependent synthetic edit.\n');
      fs.unlinkSync(path.join(desk, deleted));
      selected = [kept, deleted, old, moved];
    }
    if (staged) git(repo, env, 'add', '-A', '--', ...selected.map(x => prefix + x));
    const firstPaths = mode === 'old-only' ? [old] : mode === 'new-only' ? [moved] : selected;
    const response = await server.call('desk_save', { tidy: true, paths: firstPaths, message: 'Independent synthetic tidy observation' });
    const afterFirst = git(repo, env, 'rev-parse', 'HEAD');
    const firstChanged = diffNames(repo, env, before);
    let retry;
    let missingPath;
    if (mode !== 'full') {
      const expectedMissing = mode === 'old-only' ? moved : old;
      missingPath = stringValues(response).find(x => x === expectedMissing);
      if (missingPath && afterFirst === before) {
        retry = await server.call('desk_save', { tidy: true, paths: [...firstPaths, missingPath], message: 'Independent synthetic tidy using returned missing path' });
      }
    }
    const actualPaths = diffNames(repo, env, before);
    const expectedPaths = selected.map(x => prefix + x).sort();
    const unrelatedPreserved = unrelatedBefore === stagedSnapshot(repo, env, unrelated) && unrelatedIndex === indexSnapshot(repo, env, unrelated);
    const savedCards = (response?.cards || response?.saved_cards || null);
    const row = {
      label, nested, staged, mode, elapsedMs: Date.now() - t,
      response, firstChanged, firstHeadUnchanged: afterFirst === before, missingPath, retry,
      expectedPaths, actualPaths, unrelatedPreserved, savedCards,
      statusAfter: git(repo, env, 'status', '--short'),
      headBefore: before, headAfter: git(repo, env, 'rev-parse', 'HEAD'),
    };
    row.expectedCommitObserved = JSON.stringify(actualPaths) === JSON.stringify(expectedPaths);
    row.halfMoveRefusedWithReusableName = mode === 'full' ? null : afterFirst === before && Boolean(missingPath) && row.expectedCommitObserved;
    results.push(row);
    emit('tidy-result', row);
  } finally {
    await server.close();
  }
}

function hash(file) {
  return fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
}

function crew(kind) {
  const t = Date.now();
  const caseRoot = mkdir(path.join(base, `crew-${kind}`));
  const env = environment(path.join(caseRoot, 'home'));
  const repo = path.join(caseRoot, 'repo');
  initializeRepo(repo, env);
  write(path.join(repo, 'README.md'), '# Synthetic Crew observation\n');
  const ignored = kind.startsWith('ignored');
  write(path.join(repo, '.gitignore'), ignored ? '/AGENTS.md\n' : '# No ignored instructions\n');
  const agents = path.join(repo, 'AGENTS.md');
  if (kind === 'tracked') write(agents, '# Repository instructions\n\nSynthetic tracked content.\n');
  git(repo, env, 'add', '.');
  git(repo, env, 'commit', '-qm', 'Synthetic Crew baseline');
  if (kind === 'ignored-present') write(agents, Buffer.from('# Synthetic personal instructions\r\n\r\nKeep these bytes: \xc3\xa9\r\n', 'binary'));
  const initialHash = hash(agents);
  const before = git(repo, env, 'rev-parse', 'HEAD');
  const entry = path.join(mcp, 'scripts', 'crew.js');
  const stages = [];
  function invoke(stage, apply) {
    const call = command(process.execPath, [entry, 'start', '--repo', repo, ...(apply ? ['--apply'] : [])], repo, env, true);
    let response;
    try { response = JSON.parse(call.stdout); } catch { response = { stdout: call.stdout.slice(0, 6000) }; }
    const state = {
      stage, ...call, stdout: undefined, response,
      hash: hash(agents), bytePreserved: hash(agents) === initialHash,
      crewSections: fs.existsSync(agents) ? (fs.readFileSync(agents, 'utf8').match(/^## Crew workspace/gm) || []).length : 0,
      crewFiles: ['_meta/crew.json', '_meta/desks.md', 'desks/_template'].filter(x => fs.existsSync(path.join(repo, x))),
      head: git(repo, env, 'rev-parse', 'HEAD'),
      gitStatus: git(repo, env, 'status', '--short', '--ignored'),
    };
    stages.push(state);
  }
  emit('crew-process-contract', { kind, entry, deadlineMs: 60000, origin: 'none', accounts: 'none; fresh HOME and no credentials' });
  invoke('plan', false);
  invoke('apply-1', true);
  invoke('apply-2', true);
  const statusCall = command(process.execPath, [entry, 'status', '--repo', repo], repo, env, true);
  let finalStatus;
  try { finalStatus = JSON.parse(statusCall.stdout); } catch { finalStatus = { stdout: statusCall.stdout.slice(0, 3000) }; }
  const row = { kind, elapsedMs: Date.now() - t, initialHash, headBefore: before, stages, finalStatus };
  results.push(row);
  emit('crew-result', row);
}

async function main() {
  emit('release-identity', { expectedRevision, actualRevision: command('git', ['-C', release, 'rev-parse', 'HEAD'], release, process.env).stdout, node: process.version, entryPoints: [path.join(mcp, 'index.js'), path.join(mcp, 'scripts', 'crew.js')], releaseSource: 'Public release-channel commit; unmodified released entry points, no handler imports or implementation reads' });
  for (const nested of [false, true]) {
    for (const staged of [true, false]) {
      for (const mode of ['full', 'old-only', 'new-only']) {
        try { await tidy(nested, staged, mode); } catch (error) {
          emit('case-error', { suite: 'tidy', nested, staged, mode, error: error.stack });
          results.push({ suite: 'tidy', nested, staged, mode, error: error.message });
        }
      }
    }
  }
  for (const kind of ['ignored-present', 'ignored-absent', 'tracked', 'normal-new']) {
    try { crew(kind); } catch (error) {
      emit('case-error', { suite: 'crew', kind, error: error.stack });
      results.push({ suite: 'crew', kind, error: error.message });
    }
  }
  emit('inventory', { resources: [...new Set(resources)], processes, retained: 'Runner job lifetime only; no local cleanup or shared resources', screenshots: 'Not available: headless structured stdio/CLI run, no visible desktop or browser capture tool. These are actual runtime transcripts, not rendered mock screenshots.' });
  emit('observation-complete', { cases: results.length, errors: results.filter(x => x.error).length, totalMs: Date.now() - started });
  assert(!results.some(x => x.error), 'some runtime observations could not complete');
}

main().catch(error => {
  emit('fatal', { error: error.stack });
  process.exitCode = 1;
});
