// The "Desk by Ouro" GitHub App: which repositories someone chose for their desk, and a key to the one they moved it to.
import { appJwt } from "../../src/github-app.js";
import { FULL } from "./repo.js";

async function api(env, path, authorization, body) {
  const response = await fetch(`${env.GITHUB_API}${path}`, {
    method: body ? "POST" : "GET",
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${authorization}`, "user-agent": "desk-by-ouro", "x-github-api-version": "2022-11-28", ...(body && { "content-type": "application/json" }) },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
  return response.json();
}

/** Where someone says on GitHub who they are. */
export const askGithub = (env, state) => `${env.GITHUB_URL}/login/oauth/authorize?${new URLSearchParams({ client_id: env.GITHUB_CLIENT, redirect_uri: `${env.PUBLIC_URL}/github`, state })}`;

/** The private repositories that the person GitHub sent back with `code` can write to and chose for Desk, each `{ installation, id, name }`, the smallest first and then the newest. Their own key is used for this alone, and kept nowhere. */
export async function chosen(env, code) {
  const response = await fetch(`${env.GITHUB_URL}/login/oauth/access_token`, { method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams({ client_id: env.GITHUB_CLIENT, client_secret: env.GITHUB_SECRET, code }), signal: AbortSignal.timeout(10_000) });
  const { access_token: key } = await response.json();
  if (!key) throw new Error("GitHub gave no key");
  const { installations } = await api(env, "/user/installations?per_page=100", key);
  const found = await Promise.all(installations.map(async ({ id: installation }) => {
    const { repositories } = await api(env, `/user/installations/${installation}/repositories?per_page=100`, key);
    return repositories.filter((one) => one.private && one.permissions.push).map(({ id, full_name: name, size }) => ({ size, one: { installation, id, name } }));
  }));
  return found.flat().sort((a, b) => a.size - b.size || b.one.id - a.one.id).map(({ one }) => one);
}

/** The repository's address and a key to it alone. It is asked for again after ten minutes, so that a repository made public gets no notes for longer than that. Fails when Desk was taken off it, or when it is public. `part` says it is too big to hold whole. */
export async function githubRemote(env, { installation, id }, { readOnly = false } = {}) {
  const app = appJwt({ appId: env.GITHUB_CLIENT, privateKeyPem: env.GITHUB_KEY });
  const { token, repositories } = await api(env, `/app/installations/${installation}/access_tokens`, app, { repository_ids: [id], permissions: { contents: readOnly ? "read" : "write" } });
  const [repo] = repositories;
  if (!repo.private) throw new Error("That repository is public");
  return { url: `${env.GITHUB_URL}/${repo.full_name}.git`, authorization: `Basic ${btoa(`x-access-token:${token}`)}`, until: Date.now() + 600_000, part: repo.size * 1000 > FULL };
}
