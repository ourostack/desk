// A gzip body that ends, then more bytes: body-parser before 2.4.0 threw it as an uncaught exception, which ends the
// process (GHSA-27r3-jxmh-p828). The zero bytes end the body early, so the answer comes before the late bytes, except from
// a route that takes no gzip: that one answers only once the body ends. node:test fails the test that is running when one is thrown.
import { once } from "node:events";
import { Agent, request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { gzipSync } from "node:zlib";

export async function sendTrailingBytes(url, type = "application/json") {
  const agent = new Agent({ keepAlive: true }); // Without it the server closes the connection before the late bytes.
  const req = request(url, { method: "POST", agent, headers: { "content-type": type, "content-encoding": "gzip" } });
  req.on("error", () => {});
  const answered = once(req, "response").then(([res]) => res.resume());
  req.write(Buffer.concat([gzipSync("{}"), Buffer.alloc(8)]));
  await Promise.race([answered, wait(500)]);
  req.end("more");
  await answered;
  await wait(100);
  agent.destroy();
}
