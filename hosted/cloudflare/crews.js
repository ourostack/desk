// Who a private link (https://<CREW_HOST>/mcp/<key>, hosted/src/links.js) belongs to. Each Crew has its own container
// and one repository, so nothing it runs can reach another desk. The CREWS secret holds them, which keeps people's names out of
// this public repository: {"<crew>": {"repo": "<owner>/<repo>", "members": {"<alias>": "<key>"}}}.
// The Crews named in the MOVED secret, with spaces between, are answered by the Worker without containers (hosted/open), which knows the same
// keys by their codes. "desk" there is the desk at desk.ouro.bot itself (sign-in.js). A setting of its own, because CREWS can't be read back: moving a Crew, or bringing it back, never handles anyone's key.
// A key has at least 32 letters, digits, dashes or underscores, and stops here: the container is told only the alias.
const PREFIX = "crew:";
// What every Crew's container shares: the GitHub App, which mints a token for its one repository, the signing key the gateway needs to
// start, and the code to run with its version.
const SHARED = ["ASSETS", "DESK_SIGNING_KEY", "DESK_APP_ID", "DESK_APP_KEY_PEM", "DESK_APP_CLIENT_ID", "DESK_APP_CLIENT_SECRET", "DESK_VERSION"];

const crewsOf = (env) => JSON.parse(env.CREWS || "{}");

/** Whether the Worker without containers answers a Crew, or "desk", the one at desk.ouro.bot itself. */
export const hasMoved = (env, name) => (env.MOVED ?? "").split(/\s+/).includes(name);

/** The names of the Durable Objects that serve Crews. */
export const crewNames = (env) => Object.keys(crewsOf(env)).map((crew) => PREFIX + crew);

/** Who a private link's path belongs to, `{ object, alias, moved }` with the Durable Object that serves them and whether their Crew has moved, or null when its key is no member's. An unknown key wakes nothing, and a new or removed key counts at once. */
export function memberAt(pathname, env) {
  const key = /^\/mcp\/([\w-]{32,})$/.exec(pathname)?.[1];
  if (!key) return null;
  for (const [crew, { members }] of Object.entries(crewsOf(env))) {
    const alias = Object.keys(members).find((name) => members[name] === key);
    if (alias) return { object: PREFIX + crew, alias, moved: hasMoved(env, crew) };
  }
  return null;
}

/** The settings for the Durable Object called `name`: its Crew's own, the made-up desk's for Hosted Desk's own check (infra/save-check.mjs), or `env` for any other. */
export function settingsFor(name, env) {
  if (name === "check") return { ...env, DESK_REPO: env.DESK_CHECK_REPO };
  if (!name?.startsWith(PREFIX)) return env;
  const { repo } = crewsOf(env)[name.slice(PREFIX.length)];
  return {
    ...Object.fromEntries(SHARED.map((key) => [key, env[key]])),
    DESK_PUBLIC_URL: `https://${env.CREW_HOST}`,
    DESK_REPO: repo,
    DESK_CREW: "on",
  };
}
