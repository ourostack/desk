"use strict";

// How busy this computer is, so a timed-out evaluation can say the computer was the likely reason (ourostack/desk#3849). This only
// describes: nothing here refuses, queues or slows a run.

const childProcess = require("node:child_process");
const os = require("node:os");

const memoryLevels = { 2: "warning", 4: "critical" };

// macOS's own reading: 1 is normal, 2 a warning, 4 critical. Null where it can't be read.
function memoryPressure() {
  if (process.platform !== "darwin") return null;
  try {
    return Number(childProcess.execFileSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

// The numbers when the load is at least twice the processors or macOS reports memory pressure; null on a quiet computer.
function busyNumbers() {
  const [one, five] = os.loadavg();
  const processors = os.cpus().length;
  const pressure = memoryPressure();
  if (Math.max(one, five) < 2 * processors && !(pressure >= 2)) return null;
  const memory = pressure === null ? "not readable" : memoryLevels[pressure] ?? "normal";
  return `load ${Math.round(one)} over 1 minute and ${Math.round(five)} over 5, on ${processors} processors; memory pressure ${memory}`;
}

const hosted = () => process.env.GITHUB_ACTIONS === "true";
const elsewhere = "another Mac, or GitHub's Macs (evals/README.md, \"Running hosted on GitHub's macOS runners\")";
// What to do after a timeout on a busy computer. A hosted run gets a different runner each time.
const advice = () => hosted() ? "Dispatch it again for a different runner." : `Run it on ${elsewhere}, or here once this computer is quieter.`;
// A local run that starts on a busy computer says so. A hosted one has nowhere else to go.
function startNote() {
  const busy = hosted() ? null : busyNumbers();
  return busy && `This computer is already busy (${busy}), so cases may time out. You could also run this on ${elsewhere}.`;
}

module.exports = { advice, busyNumbers, startNote };
