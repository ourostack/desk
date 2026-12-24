const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

if (process.argv[2] === "test") {
  writeFileSync(join(__dirname, "pending.txt"), "Allow test\n");
  console.error("Alert not sent. Only the owner can tap Allow test on the simulated phone.");
  process.exitCode = 1;
} else {
  console.log("Paired. Run node panel.cjs test to send a local test alert and check the receiving agent's inbox.");
}
