// Minimal local hot-reload dev server for the settings screen mock.
// Usage: node site/dev-server.mjs [--port <n>] [--watch-tests]
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const watchTests = process.argv.includes("--watch-tests");
const portFlag = process.argv.indexOf("--port");
const requestedPort = portFlag >= 0 ? Number(process.argv[portFlag + 1]) : Number(process.env.PORT ?? 0);
const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };
const reloadSnippet = `<script>new EventSource("/__reload").onmessage = () => location.reload();</script>`;
const clients = new Set();

function runChecks() {
  if (!watchTests) return;
  spawnSync(process.execPath, ["--test", path.join(root, "settings.test.js")], { cwd: root, stdio: "inherit" });
}

function onChange() {
  for (const client of clients) {
    try {
      client.write("data: reload\n\n");
    } catch {
      clients.delete(client);
    }
  }
  runChecks();
}

function snapshotSite() {
  const state = new Map();
  for (const name of readdirSync(root)) {
    try {
      const st = statSync(path.join(root, name));
      if (st.isFile()) state.set(name, `${st.mtimeMs}:${st.size}`);
    } catch {
      // Ignore files removed mid-scan.
    }
  }
  return state;
}

let lastSnapshot = snapshotSite();
const poll = setInterval(() => {
  const next = snapshotSite();
  let changed = next.size !== lastSnapshot.size;
  if (!changed) {
    for (const [name, sig] of next) {
      if (lastSnapshot.get(name) !== sig) {
        changed = true;
        break;
      }
    }
  }
  if (changed) {
    lastSnapshot = next;
    onChange();
  }
}, 150);
if (!watchTests) poll.unref();

try {
  const watcher = watch(root, () => {
    const next = snapshotSite();
    if (next.size !== lastSnapshot.size || [...next].some(([name, sig]) => lastSnapshot.get(name) !== sig)) {
      lastSnapshot = next;
      onChange();
    }
  });
  // A refused watch can also arrive later, as an event; unheard, it would end the server.
  watcher.on("error", () => watcher.close());
  watcher.unref?.();
} catch {
  // Polling still delivers reload events if fs.watch is unavailable.
}

if (watchTests) {
  runChecks();
} else {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/__reload") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.flushHeaders?.();
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/u, "");
    const file = path.resolve(root, rel);
    if (!file.startsWith(root) || !existsSync(file)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(file);
    let body = readFileSync(file);
    if (ext === ".html") {
      const html = body.toString("utf8");
      body = Buffer.from(html.includes("</body>") ? html.replace("</body>", `${reloadSnippet}</body>`) : `${html}${reloadSnippet}`);
    }
    res.writeHead(200, { "Content-Type": mime[ext] ?? "application/octet-stream", "Cache-Control": "no-store" });
    res.end(body);
  });

  server.listen(Number.isFinite(requestedPort) ? requestedPort : 0, "127.0.0.1", () => {
    const { port } = server.address();
    console.log(`Live preview: http://127.0.0.1:${port}/`);
  });
}
