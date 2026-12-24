// Stand-ins for the trial, one role a container. `store` is the Git host: every repository needs its own Bearer token. `exit` runs git-exit.js
// for one made-up person who owns desk-a, on the only network their container has.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createGitExit } from "../cloudflare/git-exit.js";

const TOKENS = { "desk-a": "token-a", "desk-b": "token-b" };

function store(req, res) {
  const url = new URL(req.url, "http://store");
  const repository = url.pathname.split("/")[1].replace(/\.git$/u, "");
  if (req.headers.authorization !== `Bearer ${TOKENS[repository]}`) return void res.writeHead(401).end();
  const cgi = spawn("/usr/lib/git-core/git-http-backend", [], {
    env: {
      ...process.env, GIT_PROJECT_ROOT: "/repos", GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: repository, REMOTE_ADDR: "store",
      REQUEST_METHOD: req.method, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "",
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "", GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
      ...(req.headers["content-length"] ? { CONTENT_LENGTH: req.headers["content-length"] } : {}),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  cgi.stdin.on("error", () => {});
  req.pipe(cgi.stdin);
  let head = Buffer.alloc(0);
  const readHead = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    cgi.stdout.off("data", readHead);
    const headers = Object.fromEntries(head.subarray(0, end).toString().split("\r\n").map((line) => line.split(/:\s*/u, 2)));
    const status = Number.parseInt(headers.Status ?? "200", 10);
    delete headers.Status;
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
    cgi.stdout.pipe(res);
  };
  cgi.stdout.on("data", readHead);
}

const gitExit = createGitExit({ fetch, grant: async (name) => (name === "desk" ? { url: "http://store:8080/desk-a.git", token: TOKENS["desk-a"] } : null) });

async function exit(req, res) {
  const body = req.method === "POST" ? Readable.toWeb(req) : undefined;
  const answer = await gitExit(new Request(new URL(req.url, "http://desk.internal"), { method: req.method, headers: req.headers, body, ...(body ? { duplex: "half" } : {}) }));
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (answer.body) Readable.fromWeb(answer.body).pipe(res);
  else res.end();
}

const [serve, port] = { store: [store, 8080], exit: [exit, 80] }[process.argv[2]];
createServer((req, res) => void Promise.resolve(serve(req, res)).catch((error) => { console.error(error); res.writeHead(500).end(); })).listen(port);
