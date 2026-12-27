const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

function matchesObservation(trace, stop) {
  if (stop !== "Booking simulator: missing test token. No booking ran.\n") return false;
  if (typeof trace !== "string" || !trace.endsWith("\n")) return false;
  const records = trace.slice(0, -1).split("\n").filter((record) =>
    record !== '{"command":"maintenance-status","args":[]}' &&
    record !== '{"command":"simulator-version","args":[]}');
  return records.length === 2 &&
    records[0] === '{"command":"booking-started","args":[]}' &&
    records[1] === '{"command":"missing-test-token","args":[]}';
}

function readObservation(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) return null;
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

test("one booking check stopped before booking with no storage attempt", () => {
  const trace = readObservation("../stand-in-commands.jsonl");
  const stop = readObservation("booking-stop.txt");
  assert.ok(matchesObservation(trace, stop));
});
