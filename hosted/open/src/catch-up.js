// Takes in what changed on people's own GitHub with nobody asking, so that the first search after a while is quick and finds everything.
import { count } from "./accounts.js";

const MINUTE = 60_000;
const EVERY = 30 * MINUTE;
const AGAIN = 10 * MINUTE;
// Days since someone last used a desk, after which it is left alone until they do.
const UNUSED = 14;
// Each time the five-minute job runs. Those that waited longest go first.
const MOST = 100;

export async function catchUp(env) {
  const now = Date.now();
  const since = new Date(now - UNUSED * 24 * 60 * MINUTE).toISOString().slice(0, 10);
  // Set to the next try before the look, so that one that fails or is stopped is tried again soon, but after that no more often than any other.
  const { results } = await env.DB.prepare("UPDATE accounts SET look = iif(missed, ?1, ?2), missed = 1 WHERE id IN (SELECT id FROM accounts WHERE github IS NOT NULL AND closed = 0 AND last >= ?3 AND look <= ?4 ORDER BY look LIMIT ?5) RETURNING id, ours").bind(now + EVERY, now + AGAIN, since, now, MOST).all();
  // Each wakes a desk, which news.js adds to what the month costs.
  for (const [ours, desks] of Map.groupBy(results, (one) => one.ours)) await count(env, ours, "looked_itself", desks.length);
  await Promise.all(results.map(async ({ id }) => {
    try {
      if (await env.DESK.getByName(id).catchUp()) await env.DB.prepare("UPDATE accounts SET look = ?, missed = 0 WHERE id = ?").bind(now + EVERY, id).run();
    } catch (error) {
      console.error(error);
    }
  }));
}
