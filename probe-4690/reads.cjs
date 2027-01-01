const fs = require("node:fs");
const dir = process.env.FIXTURE;
const observer = process.env.HOME.split("/").pop();
const barrier = dir + "/barrier";
const offset = Number(process.env.OFFSET || 0);
if (offset) {
  const Native = Date;
  global.Date = class extends Native {
    static now() { return Native.now() + offset; }
    constructor(...args) { super(...(args.length ? args : [Native.now() + offset])); }
  };
}
global.fetch = async function read(input, options = {}) {
  const url = new URL(input.url ?? input);
  const path = url.pathname;
  const method = options.method || input.method || "GET";
  const body = JSON.parse(options.body || "{}");
  fs.appendFileSync(dir + "/requests", JSON.stringify([method, path]) + "\n");
  const fixture = JSON.parse(fs.readFileSync(dir + "/fixture.json"));
  const headers = {"Date": new Date().toUTCString(), "Content-Type": "application/json"};
  const respond = (value, status = 200) => new Response(JSON.stringify(value), {status, headers});
  if (url.origin !== "https://api.github.com") throw Error("Unexpected origin");
  if (method === "POST" && path === "/graphql" && /^\s*query\b/.test(body.query)) {
    const item = fixture.issues[0];
    if (body.variables?.number !== 7 || !body.query.includes("userContentEdits")) throw Error("Unknown query");
    const issue = {id: item.node_id, title: item.title, body: item.body, state: "OPEN", updatedAt: item.updated_at,
      userContentEdits: {totalCount: 0, nodes: [], pageInfo: {hasNextPage: false, hasPreviousPage: false,
        startCursor: null, endCursor: null}}};
    return respond({data: {rateLimit: {cost: 1}, repository: {issue}}});
  }
  if (method !== "GET") throw Error("Refusing write");
  if (path.endsWith("/issues/7/comments") && fs.existsSync(barrier)) {
    fs.writeFileSync(barrier + "/" + observer, "reading");
    const peer = barrier + "/" + (observer === "a" ? "b" : "a");
    const start = performance.now();
    while (!fs.existsSync(peer)) {
      if (performance.now() - start > 5000) throw Error("Peer did not reach the same read");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  switch (path) {
    case "/user": return respond({login: "observer", id: 31});
    case "/repos/example/widgets/issues": return respond(fixture.issues);
    case "/repos/example/widgets/issues/7": return respond(fixture.issues[0]);
    case "/repos/example/widgets/issues/7/comments":
      return fixture.unreadable ? respond({message: "Unavailable"}, 503) : respond(fixture.comments);
    case "/repos/example/widgets/issues/7/events":
    case "/repos/example/widgets/issues/7/timeline": return respond([]);
    default: throw Error("Unexpected read");
  }
};
