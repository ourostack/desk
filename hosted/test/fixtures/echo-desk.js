// A fake Desk child for relay tests. It speaks MCP over stdio the way Desk's front door does: one JSON-RPC object per line on stdout.
// Tools: "echo" answers with its text argument; "hang" never answers. With ECHO_IGNORE_SIGTERM set it ignores SIGTERM, like a stuck Desk.
import { createInterface } from "node:readline";

if (process.env.ECHO_IGNORE_SIGTERM) process.on("SIGTERM", () => {});

process.stdout.write("not JSON\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, params } = JSON.parse(line);
  if (params.name === "echo") process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${process.env.ECHO_LOGIN}:${params.arguments.text}` }] } })}\n`);
  if (params.name === "refuse") process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "no such call" } })}\n`);
});
