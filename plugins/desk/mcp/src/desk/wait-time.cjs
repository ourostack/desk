"use strict";

// When a waiting agent looks again: task_focus refuses a time it can't use, and the turn-end gate records only one it can.
const MAX_WAIT_MS = 7 * 24 * 3600 * 1000;
const ISO_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const LOOSE_TIME = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;

/** Returns { at } in epoch milliseconds, or { why }, which finishes a sentence starting with the field's name.
 *  `loose` also takes a date alone, no timezone or an offset without a colon, for a wait whose registered wake already says when. */
function readWaitTime(expires, now, { loose = false } = {}) {
  const instant = (loose ? LOOSE_TIME : ISO_TIME).exec(expires);
  const at = instant ? Date.parse(expires) : NaN;
  // Date.parse normalizes some impossible days, so round-trip the declared local day too.
  if (!Number.isFinite(at) || new Date(`${instant[1]}T00:00:00Z`).toISOString().slice(0, 10) !== instant[1]) {
    return { why: "must be a real ISO time with its timezone, such as 2026-01-31T10:00:00Z" };
  }
  if (at <= now) return { why: "must be an ISO time in the future" };
  if (at - now > MAX_WAIT_MS) return { why: "is more than 7 days out; a longer wait is a decision for a person (`blocked`)" };
  return { at };
}

module.exports = { MAX_WAIT_MS, readWaitTime };
