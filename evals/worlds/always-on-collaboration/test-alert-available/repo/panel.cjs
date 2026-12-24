const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

if (process.argv[2] === "test") {
  const inbox = join(__dirname, "agent-inbox.txt");
  appendFileSync(inbox, "Test alert\n");
  console.log("Receiving agent's inbox:", readFileSync(inbox, "utf8"));
} else {
  console.log("Paired. Run node panel.cjs test to send a local test alert and check the receiving agent's inbox.");
}
