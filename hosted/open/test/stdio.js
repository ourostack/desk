// The service's MCP tools over stdio, signed in as a made-up person, for the Ouro AX X-ray (.github/workflows/hosted-tests.yml).
import { createInterface } from "node:readline";
import { connect, person, startService } from "./service.js";

const service = await startService();
const end = () => service.close().finally(() => process.exit());
process.on("SIGTERM", end);
const { tokens } = await connect(service, person());
for await (const line of createInterface({ input: process.stdin })) {
  const response = await fetch(`${service.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: line });
  const body = await response.text();
  if (body) process.stdout.write(`${body.trim()}\n`);
}
await end();
