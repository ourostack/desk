import { Desk as RealDesk } from "../src/desk.js";
export { default } from "../src/index.js";

// Looks at GitHub every few seconds instead of every half hour, and for two minutes instead of two weeks.
export class Desk extends RealDesk {
  static LOOK = 10_000;
  static UNUSED = 120_000;
}
