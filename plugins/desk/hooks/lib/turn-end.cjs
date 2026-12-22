"use strict";

// The only per-turn hook: it runs the turn-end gate and nothing else. No delivery check, no factory capture, no detached worker and no Desk MCP code,
// so a turn's end costs one bounded read of the session's own transcript. The gate speaks at most once per turn (see turn-end-gate.cjs).
const { spawn } = require("node:child_process");
const DEADLINE_MS = 1500;

// The gate's transcript parse and ledger append are synchronous, so a timer in this process cannot interrupt them, and a worker thread blocked in a
// system call would hold the exit. The gate runs in a child process instead: this process only waits, and at the deadline it kills the child, prints
// the unverified diagnostic and exits, whatever the child is blocked on.
const CHILD = `let raw = "";
process.stdin.on("data", c => { raw += c; }).on("end", () => {
  const w = JSON.parse(raw);
  require(w.gate).checkTurnEnd({ host: w.host, payload: w.payload, env: process.env })
    .then(g => process.stdout.write(JSON.stringify(g)), () => process.stdout.write(JSON.stringify({ diagnostic: "guard_unavailable" })));
});`;

function main(argv = process.argv, stdin = process.stdin, io = { stdout: process.stdout, stderr: process.stderr, env: process.env }, deadlineMs = DEADLINE_MS) {
  const host = argv[2];
  const finish = diagnostic => {
    if (diagnostic) io.stderr.write(`[desk-turn-end] unverified: ${diagnostic}\n`);
    process.exit(0);
  };
  if (!["copilot", "claude"].includes(host)) { io.stderr.write("[desk-turn-end] unverified: unknown_host\n"); finish(); return; }
  let settled = false, stop = () => {};
  const settle = (diagnostic, output) => {
    if (settled) return;
    settled = true;
    stop();
    // Copilot ignores a partial JSON decision. A pipe can still be flushing when write returns.
    if (output) return io.stdout.write(JSON.stringify(output), error => finish(error ? "output_unavailable" : null));
    finish(diagnostic);
  };
  // The deadline counts from process start, so a slow node boot spends it too.
  setTimeout(() => settled ? finish("deadline") : settle("deadline"), Math.max(0, deadlineMs - process.uptime() * 1000));
  require("./factory-end.cjs").readInput(stdin).then(payload => {
    if (payload === null) return settle("input_unavailable");
    const child = spawn(process.execPath, ["-e", CHILD], { stdio: ["pipe", "pipe", "ignore"], env: io.env, windowsHide: true });
    stop = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
    let out = "";
    child.stdout.on("data", c => { out += c; });
    child.on("error", () => settle("guard_unavailable"));
    const onTerm = () => { stop(); process.exit(0); };
    process.once("SIGTERM", onTerm); process.once("SIGINT", onTerm);
    child.on("close", (code, signal) => { if (code !== 0 || signal) return settle("guard_unavailable"); try { const g = JSON.parse(out); settle(g.diagnostic, g.output); } catch { settle("guard_unavailable"); } });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ gate: require.resolve("./turn-end-gate.cjs"), host, payload }));
  }, () => settle("guard_unavailable"));
}

module.exports = { main };
