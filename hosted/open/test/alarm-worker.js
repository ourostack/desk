import worker, { Desk as RealDesk } from "../src/index.js";

export class Desk extends RealDesk {
  // Recovery tests can force an alarm even if the damaged store lost it.
  ring() { return this.alarm(); }

  // Bring forward only a real, scheduled retry. Let the simulator deliver it, including on failure.
  async retry() {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + 60_000) throw new Error(`No retry scheduled within a minute (alarm: ${at})`);
    const done = Promise.withResolvers();
    this.retrying = done;
    await this.ctx.storage.setAlarm(Date.now());
    return done.promise;
  }

  async alarm() {
    try {
      await super.alarm();
      this.retrying?.resolve(null);
    } catch (error) {
      this.retrying?.resolve(error.message);
      throw error;
    } finally {
      this.retrying = null;
    }
  }

  pending() {
    return this.sql.exec("SELECT count(*) AS n FROM due").one().n;
  }
}

export default {
  ...worker,
  async fetch(request, env, ctx) {
    const [, action, id] = /^\/__(alarm|retry|pending)\/([^/]+)$/.exec(new URL(request.url).pathname) ?? [];
    if (!id) return worker.fetch(request, env, ctx);
    const desk = env.DESK.getByName(id);
    if (action === "pending") return Response.json(await desk.pending());
    if (action === "retry") return Response.json(await desk.retry());
    await desk.ring();
    return new Response(null, { status: 204 });
  },
};
