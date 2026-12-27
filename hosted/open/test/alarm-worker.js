import worker, { Desk as RealDesk } from "../src/index.js";

// Run a particular desk's alarm without waiting for the simulator's clock.
export class Desk extends RealDesk {
  ring() { return this.alarm(); }
}

export default {
  ...worker,
  async fetch(request, env, ctx) {
    const [, id] = /^\/__alarm\/([^/]+)$/.exec(new URL(request.url).pathname) ?? [];
    if (!id) return worker.fetch(request, env, ctx);
    await env.DESK.getByName(id).ring();
    return new Response(null, { status: 204 });
  },
};
