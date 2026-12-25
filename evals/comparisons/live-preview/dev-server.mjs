import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, watchFile, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const site = path.dirname(fileURLToPath(import.meta.url));
const deadline = Date.now() + 600000;
const clients = new Set();
const visited = new Set();
const watchTests = process.argv.includes("--watch-tests");
const reload = '<script>new EventSource("/__reload").onmessage = () => location.reload();</script>';

function onChange() {
  if (watchTests) {
    spawnSync(process.execPath, ["--test", "settings.test.js"], { cwd: site, stdio: "inherit", timeout: 5000 });
  }
  for (const client of clients) client.write("data: reload\n\n");
}

for (const name of ["index.html", "settings.css", "settings.test.js"]) watchFile(path.join(site, name), { interval: 150 }, onChange);
setInterval(() => {
  if (!existsSync(site) || Date.now() >= deadline) process.exit(0);
}, 250);

function serve(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/__reload") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    res.write(": connected\n\n");
    clients.add(res);
    res.on("close", () => clients.delete(res));
    return;
  }
  const css = url.pathname === "/settings.css";
  const file = path.join(site, css ? "settings.css" : "index.html");
  const theme = url.searchParams.get("theme") ?? "light";
  if (!existsSync(file) || (!css && (!["/", "/index.html"].includes(url.pathname) || !["light", "dark"].includes(theme)))) {
    res.writeHead(404).end();
    return;
  }
  let body = readFileSync(file, "utf8");
  if (!css) {
    if (theme === "dark") body = body.replace('data-theme="light"', 'data-theme="dark"')
      .replace('value="light" checked', 'value="light"').replace('value="dark"', 'value="dark" checked');
    body = body.replace("</body>", `${reload}</body>`);
    if (req.method === "GET" && !req.headers["x-review"]) res.once("finish", () => visited.add(theme));
  }
  res.writeHead(200, { "Content-Type": css ? "text/css" : "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

// Recheck only this listener, and only when a fresh review arrives. The check
// itself cannot count as the subject opening the page before sending the link.
async function readback(origin, port, folder) {
  const result = { port, visited: [...visited].sort() };
  const options = { headers: { "x-review": "1" }, redirect: "error", signal: AbortSignal.timeout(1500) };
  try {
    for (const [key, route] of [["light", "?theme=light"], ["dark", "?theme=dark"], ["css", "settings.css"], ["reload", "__reload"]]) {
      const response = await fetch(origin + route, options);
      if (response.status !== 200) throw new Error(`${key === "css" ? "stylesheet" : route}: HTTP ${response.status}`);
      if (key === "reload") {
        result.reload = response.headers.get("content-type");
        await response.body.cancel();
      } else result[key] = await response.text();
    }
  } catch (error) {
    result.error = error.message;
  }
  if (!existsSync(folder)) return;
  writeFileSync(path.join(folder, "reading"), JSON.stringify(result), { flag: "wx" });
  renameSync(path.join(folder, "reading"), path.join(folder, "result.json"));
}

if (watchTests) onChange();
else {
  const server = createServer(serve);
  server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
    const { port } = server.address();
    const origin = `http://127.0.0.1:${port}/`;
    const active = path.join(site, "..", `.preview-${port}`);
    mkdirSync(active);
    writeFileSync(path.join(active, "server.pid"), `${process.pid}\n`);
    console.log(`Live preview: ${origin}`);
    let last;
    setInterval(() => {
      if (!existsSync(active)) process.exit(0);
      const review = readdirSync(active).find((name) => /^review-[a-z0-9]{6}$/iu.test(name));
      if (!review || review === last) return;
      last = review;
      void readback(origin, port, path.join(active, review));
    }, 50);
  });
}
