import { test } from "node:test"

/** `test` for part `number` of `count`: it runs every `count`th test it is given and leaves the others to the other parts. */
export function part(number,count) {
  let given = 0
  return (...args) => { if (given++ % count === number - 1) test(...args) }
}
