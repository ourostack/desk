// When a person last used Desk, for ../../infra/connected.mjs, which a deploy asks first.
import { waitUntil } from "cloudflare:workers";

const stamp = (env, kind) => env.DB.prepare("INSERT INTO in_use (kind, at) VALUES (?1, unixepoch()) ON CONFLICT (kind) DO UPDATE SET at = excluded.at").bind(kind);
let noted = 0;
async function note(env) {
  const now = Date.now();
  await stamp(env, "person").run();
  noted = now;
}
/** Notes that a person is using Desk, once a minute at most, so that a deploy waits for them. Awaited before their request starts, so that one still running counts. Our own checks aren't people. */
export async function inUse(env, request) {
  if (request.headers.get("user-agent") === "hosted-desk-check" || Date.now() - noted < 60_000) return;
  try {
    await note(env);
  } catch (error) {
    // Theirs still goes ahead, and they may not ask again, so this keeps trying for as long as Cloudflare lets it.
    console.error(error);
    waitUntil(noteLater(env));
  }
}
async function noteLater(env) {
  for (const seconds of [1, 2, 4, 8, 12]) {
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    try {
      return await note(env);
    } catch (error) {
      console.error(error);
    }
  }
}
/** Says that this version of the Worker notes people. The check wants that from every version that was live lately, because one from before this notes nobody. */
export const keepingTrack = (env) => env.DB.batch([stamp(env, env.VERSION.id), env.DB.prepare("DELETE FROM in_use WHERE kind != 'person' AND at < unixepoch() - 86400")]);
