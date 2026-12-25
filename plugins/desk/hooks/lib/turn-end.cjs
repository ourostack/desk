"use strict";

// The only per-turn hook: it runs the turn-end gate and nothing else. No delivery check, no factory capture, no detached worker and no Desk MCP code,
// so a turn's end costs one bounded read of the session's own transcript. It never holds the turn: what the gate has to say is left for the agent's next prompt.
const { spawn } = require("node:child_process");
const { setNote } = require("./turn-end-note.cjs");
const DEADLINE_MS = 1500;
// The gate gives up this long before the deadline, so it still has time to say in the ledger that it ran out of it.
const RESERVE_MS = 300;

// Why the gate couldn't judge an open card's ending, in the agent's terms. The codes marked `report` mean a host changed what it writes.
const CAUSES = {
  transcript_limit: { why: "this session's transcript is larger than Desk reads" },
  deadline: { why: "reading this session's transcript took too long" },
  transcript_unreadable: { why: "it couldn't read a line of this session's transcript", report: true },
  final_reply_unavailable: { why: "the host didn't say what your last reply was", report: true },
  ledger_unwritable: { why: "it couldn't write its turn-end ledger" },
  ledger_untrusted: { why: "its turn-end ledger isn't a plain file only you can write" },
};

function unjudgedNote(card, diagnostic) {
  const { why = diagnostic, report = false } = CAUSES[diagnostic] ?? {};
  return `Keep your open card's next step and log current yourself. Desk couldn't record how your last turn left ${card}, because ${why}, and it may not be able to again in this session.${report ? ` Report it once with friction_add (${diagnostic}): other sessions may be missing their endings too.` : ""} Answer the new message first, and keep this note out of your reply.`;
}

// The gate's transcript parse and ledger append are synchronous, so a timer in this process cannot interrupt them, and a worker thread blocked in a
// system call would hold the exit. The gate runs in a child process instead: this process only waits, and at the deadline it kills the child, prints
// the unverified diagnostic and exits, whatever the child is blocked on.
const CHILD = `let raw = "";
process.stdin.on("data", c => { raw += c; }).on("end", () => {
  const w = JSON.parse(raw);
  require(w.gate).checkTurnEnd({ host: w.host, payload: w.payload, env: process.env, giveUpAt: w.giveUpAt })
    .then(g => process.stdout.write(JSON.stringify(g)), () => process.stdout.write(JSON.stringify({ diagnostic: "guard_unavailable" })));
});`;

function main(argv = process.argv, stdin = process.stdin, io = { stdout: process.stdout, stderr: process.stderr, env: process.env }, deadlineMs = DEADLINE_MS) {
  const host = argv[2];
  const finish = diagnostic => {
    if (diagnostic) io.stderr.write(`[desk-turn-end] unverified: ${diagnostic}\n`);
    process.exit(0);
  };
  if (!["copilot", "claude"].includes(host)) { io.stderr.write("[desk-turn-end] unverified: unknown_host\n"); finish(); return; }
  let settled = false, stop = () => {}, session = null;
  const settle = (diagnostic, { note = null, card = null, status } = {}) => {
    if (settled) return;
    settled = true;
    stop();
    // Every ending replaces the note the one before it left, so the agent is never told about a card it has since dealt with. A turn end
    // the gate doesn't judge, such as a child agent's, leaves the note alone.
    if (status !== "excluded") setNote(io.env, session, note ?? (card && diagnostic ? unjudgedNote(card, diagnostic) : null), { once: note ? null : diagnostic ?? null });
    finish(diagnostic);
  };
  // The deadline counts from process start, so a slow node boot spends it too.
  setTimeout(() => settled ? finish("deadline") : settle("deadline"), Math.max(0, deadlineMs - process.uptime() * 1000));
  require("./factory-end.cjs").readInput(stdin, 500).then(payload => {
    if (payload === null) return settle("input_unavailable");
    session = payload.agentId || payload.agent_id ? null : host === "copilot" ? payload.sessionId : payload.session_id;
    const child = spawn(process.execPath, ["-e", CHILD], { stdio: ["pipe", "pipe", "ignore"], env: io.env, windowsHide: true });
    stop = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
    let out = "";
    child.stdout.on("data", c => { out += c; });
    child.on("error", () => settle("guard_unavailable"));
    const onTerm = () => { stop(); process.exit(0); };
    process.once("SIGTERM", onTerm); process.once("SIGINT", onTerm);
    child.on("close", (code, signal) => { if (code !== 0 || signal) return settle("guard_unavailable"); try { const g = JSON.parse(out); settle(g.diagnostic, g); } catch { settle("guard_unavailable"); } });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ gate: require.resolve("./turn-end-gate.cjs"), host, payload, giveUpAt: Date.now() + deadlineMs - RESERVE_MS - process.uptime() * 1000 }));
  }, () => settle("guard_unavailable"));
}

module.exports = { main };
