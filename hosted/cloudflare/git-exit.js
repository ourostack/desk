// The only way out of a person's container. The container asks for a local name (`/desk.git`, `/space/<id>.git`); `grant` says which real
// repository that is for this person, or null. Everything about the outgoing request that decides where it goes or what it may do is written
// here, so nothing the container sends can reach another repository.
const ROUTE = /^\/(desk|space\/[a-z0-9]{16})\.git\/(info\/refs|git-upload-pack|git-receive-pack)$/u;
const SERVICES = ["git-upload-pack", "git-receive-pack"];
const PASSED_ON = ["accept", "content-encoding", "content-type", "git-protocol"];

const refuse = (status, code) => new Response(`${code}\n`, { status, headers: { "content-type": "text/plain", "x-desk-error-code": code } });

// `grant(name)` resolves to { url, token } for a repository this person may use now, otherwise null. It runs on every request.
export function createGitExit({ grant, fetch }) {
  return async function gitExit(request) {
    // URL resolves `..`, encoded or not, and keeps `%2f` as written. What is left has to match ROUTE exactly.
    const { pathname, search } = new URL(request.url);
    const [, name, action] = ROUTE.exec(pathname) ?? [];
    if (!name) return refuse(404, "not-a-git-request");
    const service = action === "info/refs" ? SERVICES.find((known) => search === `?service=${known}`) : action;
    if (!service || (action !== "info/refs" && search) || request.method !== (action === "info/refs" ? "GET" : "POST")) return refuse(404, "not-a-git-request");
    const repository = await grant(name);
    if (!repository) return refuse(404, "no-such-desk");
    const headers = new Headers({ authorization: `Bearer ${repository.token}` });
    for (const header of PASSED_ON) if (request.headers.has(header)) headers.set(header, request.headers.get(header));
    const answer = await fetch(`${repository.url}/${action}${action === "info/refs" ? `?service=${service}` : ""}`, {
      method: request.method,
      headers,
      redirect: "manual",
      ...(request.body ? { body: request.body, duplex: "half" } : {}),
    });
    if (!answer.ok) {
      await answer.body?.cancel();
      return refuse(502, "desk-storage-refused");
    }
    return new Response(answer.body, { status: 200, headers: { "content-type": answer.headers.get("content-type") ?? "application/octet-stream", "cache-control": "no-store" } });
  };
}
