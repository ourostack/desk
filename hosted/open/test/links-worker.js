import { Desk as RealDesk } from "../src/desk.js";
export { default } from "../src/index.js";

// A request reaching the relay can still be waiting for its link lookup. Signal only after Desk has queued it.
export class Desk extends RealDesk {
  async save(change) {
    const [answer] = await Promise.all([super.save(change), fetch(`${this.env.GITHUB_URL}/queued`, { method: "POST" })]);
    return answer;
  }
}
