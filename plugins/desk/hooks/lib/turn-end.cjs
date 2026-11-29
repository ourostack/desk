"use strict";

// The only per-turn hook: it runs the turn-end gate and nothing else. No delivery check, no factory capture, no detached worker and no Desk MCP code,
// so a turn's end costs one bounded read of the session's own transcript. The gate speaks at most once per turn (see turn-end-gate.cjs).
const DEADLINE_MS = 1500;

async function run(host, stdin, { stdout, stderr, env }) {
  const payload = await require("./factory-end.cjs").readInput(stdin);
  if (payload === null) { stderr.write("[desk-turn-end] unverified: input_unavailable\n"); return; }
  const gate = await require("./turn-end-gate.cjs").checkTurnEnd({ host, payload, env }).catch(() => ({ diagnostic: "guard_unavailable" }));
  if (gate.diagnostic) stderr.write(`[desk-turn-end] unverified: ${gate.diagnostic}\n`);
  if (gate.output) stdout.write(JSON.stringify(gate.output));
}

// Resolves once the gate has answered or the deadline passed, whichever is first; a late answer is dropped, never written after the deadline.
function main(argv = process.argv, stdin = process.stdin, io = { stdout: process.stdout, stderr: process.stderr, env: process.env }, deadlineMs = DEADLINE_MS) {
  const host = argv[2];
  const finish = () => process.exit(0);
  if (!["copilot", "claude"].includes(host)) { io.stderr.write("[desk-turn-end] unverified: unknown_host\n"); finish(); return; }
  let late = false;
  const timer = setTimeout(() => { late = true; io.stderr.write("[desk-turn-end] unverified: deadline\n"); finish(); }, deadlineMs);
  const out = { stdout: { write: x => { if (!late) io.stdout.write(x); } }, stderr: { write: x => { if (!late) io.stderr.write(x); } }, env: io.env };
  run(host, stdin, out).then(() => { clearTimeout(timer); finish(); }, () => { clearTimeout(timer); io.stderr.write("[desk-turn-end] unverified: guard_unavailable\n"); finish(); });
}

module.exports = { main, run };
