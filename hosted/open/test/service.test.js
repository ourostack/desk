import assert from "node:assert/strict";
import { once } from "node:events";
import { Server as HttpServer } from "node:http";
import { Server, createConnection } from "node:net";
import { test } from "node:test";
import { startService } from "./service.js";

test("when the relay cannot bind, the sign-in server closes too", async (t) => {
  const listen = Server.prototype.listen;
  let signIn;
  t.mock.method(Server.prototype, "listen", function (...args) {
    if (this instanceof HttpServer) {
      signIn = this;
      return listen.apply(this, args);
    }
    return listen.call(this, signIn.address().port, signIn.address().address);
  });
  t.after(() => signIn?.close());
  await assert.rejects(startService(), { code: "EADDRINUSE" });
  assert.equal(signIn.listening, false);
});

test("a restart keeps the bound origin and closes even a half-open client", async (t) => {
  const listen = Server.prototype.listen;
  let relay;
  t.mock.method(Server.prototype, "listen", function (...args) {
    if (!(this instanceof HttpServer)) relay = this;
    return listen.apply(this, args);
  });
  const service = await startService();
  t.after(() => service.close());
  const { address, port } = relay.address();
  const accepted = once(relay, "connection");
  const client = createConnection({ host: address, port, allowHalfOpen: true });
  t.after(() => client.destroy());
  const [socket] = await accepted;
  client.write(`GET /nothing HTTP/1.1\r\nHost: ${address}:${port}\r\n\r\n`);
  await once(client, "data", { signal: AbortSignal.timeout(5000) });
  const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
  await Promise.all([service.stop(), closed]);
  assert.equal(service.url, `http://${address}:${port}`);
  assert.equal(relay.listening, true);
  await service.start();
  assert.equal((await fetch(`${service.url}/nothing`)).status, 404);
});
