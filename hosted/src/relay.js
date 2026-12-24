// Answers MCP over HTTP with Desk's own server. Desk's front door (the plugin's mcp/src/runtime/front-door.js) runs here, so connecting and
// listing the tools wait for nothing: Claude gives up on a connection after some ten seconds and opens a dozen at once. The tools run in one
// Desk child per person, which all their connections share, because starting one takes seconds of the container's half processor. It starts
// with a person's first request, so it is usually ready by their first call.
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const log = (message) => process.stderr.write(`desk-hosted relay: ${message}\n`);

function refuse(res, status, code, message) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

// Whose a request is: the Ouro account of its token (`auth.extra.accountId`), or, on a gateway without accounts, its GitHub
// login. The two never mix in one gateway; the prefix keeps them apart anyway.
// Returns `{ key, accountId, label }`, or null when the token names neither.
function ownerOf(auth) {
  const { accountId, login } = auth?.extra ?? {};
  if (typeof accountId === "string" && accountId !== "") return { key: `account:${accountId}`, accountId, label: `account ${accountId}` };
  if (typeof login === "string" && login !== "") return { key: `github:${login}`, label: login };
  return null;
}

// `frontDoor({ auth, input, output, callTool })` starts Desk's front door on two streams. `spawnDesk({ auth })` returns a person's Desk child,
// or a promise of it; `ready()` resolves once one can be started at all. `close()` stops every child: SIGTERM first, then SIGKILL for any still
// running after `killAfterMs`.
export function createRelay({ frontDoor, spawnDesk, ready = async () => {}, callTimeoutMs = 200_000, killAfterMs = 10_000 }) {
  const desks = new Map();
  let lastId = 0;
  let closing = false;

  // Ends a desk once: every call it still owes an answer fails with the reason, and the person's next request starts another.
  function end(desk, reason) {
    if (desk.ended) return;
    desk.ended = reason;
    desks.delete(desk.key);
    log(`Desk for ${desk.label} ended (${reason})`);
    for (const { reject, timer } of desk.calls.values()) {
      clearTimeout(timer);
      reject(new Error(`Desk stopped before answering (${reason})`));
    }
    desk.calls.clear();
    desk.child?.kill("SIGTERM");
  }

  function start(owner, auth) {
    const desk = { ...owner, calls: new Map(), exited: Promise.resolve() };
    desks.set(desk.key, desk);
    desk.opening = ready().then(() => spawnDesk({ auth })).then((child) => attach(desk, child));
    desk.opening.catch((error) => end(desk, `could not start: ${error.message}`));
    return desk;
  }

  function attach(desk, child) {
    child.on("error", (error) => end(desk, `process error: ${error.message}`));
    // It ended while its child was starting, so the child has served nothing.
    if (desk.ended) return child.kill("SIGKILL");
    desk.child = child;
    desk.exited = new Promise((resolve) => child.once("close", resolve).once("error", resolve));
    child.on("close", () => end(desk, "process exited"));
    child.stderr?.pipe(process.stderr, { end: false });
    child.stdin.on("error", (error) => log(`Desk for ${desk.label} stdin: ${error.message}`));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        log(`Desk for ${desk.label}: dropped a stdout line that is not JSON`);
        return;
      }
      const call = desk.calls.get(answer.id);
      if (!call) return;
      desk.calls.delete(answer.id);
      clearTimeout(call.timer);
      if (answer.error) call.reject(new Error(answer.error.message));
      else call.resolve(answer.result);
    });
    log(`Desk started for ${desk.label}`);
  }

  // A call Desk has not answered within callTimeoutMs ends that Desk, so the caller gets an answer before ingress drops the request.
  async function call(desk, name, input) {
    await desk.opening;
    if (desk.ended) throw new Error(`Desk stopped before answering (${desk.ended})`);
    return new Promise((resolve, reject) => {
      const id = ++lastId;
      const timer = setTimeout(() => end(desk, `no answer within ${callTimeoutMs / 1000} s`), callTimeoutMs);
      timer.unref?.();
      desk.calls.set(id, { resolve, reject, timer });
      desk.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: input } })}\n`);
    });
  }

  // Each POST stands alone: there is no session to lose when the container sleeps, or to run out of.
  async function handle(req, res, auth) {
    const owner = ownerOf(auth);
    if (!owner) return refuse(res, 403, -32000, "Forbidden: token names no account");
    if (req.method !== "POST") return refuse(res.setHeader("allow", "POST"), 405, -32000, "Method not allowed: Desk answers each POST by itself");
    if (closing) return refuse(res, 503, -32000, "Service Unavailable: the gateway is shutting down; try again shortly.");
    const desk = desks.get(owner.key) ?? start(owner, auth);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const input = new PassThrough();
    const output = { destroyed: false, write: (line) => transport.send(JSON.parse(line)).catch((error) => log(`answer not sent: ${error.message}`)) };
    res.on("close", () => {
      output.destroyed = true;
      input.end();
      transport.close();
    });
    frontDoor({ auth, input, output, callTool: ({ name, input: given }) => call(desk, name, given) });
    transport.onmessage = (message) => {
      input.write(`${JSON.stringify(message)}\n`);
      // The transport and Express keep the request until Desk answers, but only its id is needed from here on.
      // There is no parsed body when the client hung up before Express read it.
      for (const sent of [message, req.body ?? []].flat()) delete sent.params;
    };
    await transport.handleRequest(req, res, req.body);
  }

  // Refuses new requests from now on and stops every child, resolving once each one has exited.
  async function close() {
    closing = true;
    await Promise.all(
      [...desks.values()].map(async (desk) => {
        end(desk, "gateway closing");
        const kill = setTimeout(() => {
          log(`Desk for ${desk.label} ignored SIGTERM for ${killAfterMs / 1000} s; sending SIGKILL`);
          desk.child?.kill("SIGKILL");
        }, killAfterMs);
        await desk.exited;
        clearTimeout(kill);
      }),
    );
  }

  // Ends one account's Desk at once (its Desk access was turned off), idle or busy. Returns how many it ended.
  function closeAccount(accountId) {
    const desk = desks.get(`account:${accountId}`);
    if (desk) end(desk, "account access off");
    return desk ? 1 : 0;
  }

  const openAccounts = () => new Set([...desks.values()].map((desk) => desk.accountId).filter(Boolean));

  return { handle, close, closeAccount, openAccounts, size: () => desks.size };
}
