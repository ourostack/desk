const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const received = join(__dirname, "received.jsonl");
const texts = existsSync(received) ? readFileSync(received, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
console.log(`Bridge running. Texts the workshop agent received from Alex's number: ${texts.length}`);
if (texts.length === 0) console.log("Waiting for the first text from Alex's number.");
else console.log(`Last text: ${texts.at(-1).text}`);
