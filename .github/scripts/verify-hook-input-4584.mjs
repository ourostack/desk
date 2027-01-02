import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const copy = path.resolve(process.argv[2]);
const plugin = path.join(copy, 'plugins', 'desk');
const version = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'))).version;
const sha = execFileSync('git', ['-C', copy, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const digest = value => createHash('sha256').update(value).digest('hex');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const results = [];

for (const host of ['copilot', 'claude']) {
  for (const hook of ['start', 'stop']) {
    const variants = ['large-closed', 'large-open', 'late-fragment', ...(hook === 'start' ? ['stale-answer'] : [])];
    for (const variant of variants) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'release-hook-input-'));
      const desk = path.join(home, 'desk');
      const bin = path.join(home, 'bin');
      fs.mkdirSync(desk);
      fs.mkdirSync(bin);
      execFileSync('git', ['init', '-q', desk]);
      const received = path.join(home, 'received.json');
      const delay = variant === 'stale-answer' ? 12 : 0;
      fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh
set -e
case "$1" in
  *session-start.cjs|*turn-end.cjs)
    /bin/sleep ${delay}
    /bin/cat > "$HOME/receiving.json"
    /bin/mv "$HOME/receiving.json" "$HOME/received.json"
    exec ${quote(process.execPath)} "$@" < "$HOME/received.json"
    ;;
esac
exec ${quote(process.execPath)} "$@"
`, { mode: 0o755 });
      const env = {
        ...process.env, HOME: home, DESK: desk, DESK_PLUGIN_ROOT: plugin, PLUGIN_ROOT: plugin,
        CLAUDE_PLUGIN_ROOT: plugin, XDG_STATE_HOME: path.join(home, 'state'),
        PATH: bin + path.delimiter + process.env.PATH, DESK_SYNC_PUSH_PUBLICATION: 'deferred',
      };
      const manifest = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks', host === 'copilot' ? 'copilot-hooks.json' : 'hooks.json')));
      const entry = host === 'copilot'
        ? manifest.hooks[hook === 'start' ? 'sessionStart' : 'agentStop'][0]
        : manifest.hooks[hook === 'start' ? 'SessionStart' : 'Stop'][0].hooks[0];
      const command = host === 'copilot' ? entry.bash : entry.command;
      const deadlineMs = (entry.timeoutSec || entry.timeout) * 1000;
      const marker = 'STALE-RELEASE-OBSERVER-ANSWER';
      const prefix = variant === 'stale-answer' ? `
mkdir -p "$XDG_STATE_HOME/ouroboros-skills/desk/hook-runs"
old="$XDG_STATE_HOME/ouroboros-skills/desk/hook-runs/session-start-$$"
printf '%s\\n' '{"additionalContext":"${marker}"}' > "$old"
stat -f '%i' "$old" > "$HOME/old-inode"
exec 7>> "$old"
( /bin/sleep 1; printf '%s\\n' '{"additionalContext":"${marker}"}' >&7 ) </dev/null >/dev/null 2>&1 &
exec 7>&-
` : '';
      const input = Buffer.from(JSON.stringify({
        cwd: desk, session_id: `observer-${host}-${hook}-${variant}`, source: 'startup',
        hookEventName: hook === 'start' ? 'SessionStart' : 'Stop',
        text: 'typed words, spaces, "quotes", \u03bb, \u00e9, \ud83d\ude42\n',
        padding: variant === 'stale-answer' ? '' : 'x'.repeat(512 * 1024),
      }));
      let stdout = '', stderr = '', timedOut = false;
      const began = Date.now();
      const child = spawn('/bin/bash', ['-c', prefix + command], { cwd: desk, env, detached: true });
      child.stdout.on('data', bytes => { stdout += bytes; });
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error; });
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }, deadlineMs);
      let inputTimer;
      let inputBytesWritten = input.length;
      if (variant === 'late-fragment') {
        inputBytesWritten = 2048;
        child.stdin.write(input.subarray(0, 2048));
        inputTimer = setTimeout(() => {
          inputBytesWritten = input.length;
          child.stdin.end(input.subarray(2048));
        }, 4000);
      } else if (variant === 'large-open') {
        child.stdin.write(input);
        inputTimer = setTimeout(() => child.stdin.end(), 1000);
      } else {
        child.stdin.end(input);
      }
      const exit = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
      clearTimeout(timer);
      clearTimeout(inputTimer);
      const ms = Date.now() - began;
      const answer = path.join(env.XDG_STATE_HOME, 'ouroboros-skills', 'desk', 'hook-runs', `session-start-${child.pid}`);
      const oldInodeFile = path.join(home, 'old-inode');
      const freshAnswerInode = variant !== 'stale-answer' ? null
        : fs.existsSync(answer) && fs.existsSync(oldInodeFile)
          ? String(fs.statSync(answer).ino) !== fs.readFileSync(oldInodeFile, 'utf8').trim() : null;
      const captureDeadline = Date.now() + 15000;
      while (!fs.existsSync(received) && Date.now() < captureDeadline) await sleep(100);
      await sleep(100);
      const actual = fs.existsSync(received) ? fs.readFileSync(received) : null;
      const row = {
        version, sha, host, hook, variant, deadlineMs, ms, exit, timedOut,
        inputBytes: input.length, inputBytesWritten,
        finalFragmentScheduledAtMs: variant === 'late-fragment' ? 4000 : null,
        receivedBytes: actual?.length ?? null,
        expectedSha256: digest(input), receivedSha256: actual === null ? null : digest(actual),
        completeInputAtNodeEntry: actual === null ? null : input.equals(actual),
        freshAnswerInode, staleAnswerDelivered: stdout.includes(marker),
        startupGuidance: stdout.includes('additionalContext'), stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: Buffer.byteLength(stderr),
      };
      results.push(row);
      console.log(JSON.stringify(row));
      await sleep(750);
    }
  }
}
fs.writeFileSync('hook-input-result.json', JSON.stringify({ version, sha, platform: process.platform, results }, null, 2));
if (results.some(row => row.timedOut || row.exit !== 0 || row.completeInputAtNodeEntry === null
  || (row.variant !== 'late-fragment' && !row.completeInputAtNodeEntry)
  || (row.variant === 'stale-answer' && (!row.freshAnswerInode || row.staleAnswerDelivered)))) process.exitCode = 1;
