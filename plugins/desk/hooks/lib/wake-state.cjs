"use strict";

// Shared session-automation wake state tracker used by both the turn-end gate (#2226) and the safety-net hook (#2375).
// Tracks save_session_automation (create/clear) and get_session_automation (live readback/cancellation) with:
//   - strict session ownership (both top-level and automation sessionId must match),
//   - one-shot expiry vs recurring liveness across subsequent wake turns (bounded by MAX_WAIT_MS),
//   - registration card provenance (get_session_automation never launders another card's or unfocused wake),
//   - monotonic call-start sequencing (a late stale get result never resurrects a newer save or clear).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_WAIT_MS = 7 * 24 * 3600 * 1000;
const RECURRING = new Set(["minutes", "daily", "weekly", "cron"]);
const INACTIVE = new Set(["cancelled", "canceled", "disabled", "paused", "stopped", "inactive", "deleted"]);
const text = value => typeof value === "string";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);

function createWakeTracker(sessionId) {
  return { session: sessionId, wakes: new Map(), owners: new Map(), seq: 0, lastMutationSeq: 0 };
}

function nextWakeSeq(tracker) {
  tracker.seq += 1;
  return tracker.seq;
}

function isInactive(automation) {
  if (!plain(automation)) return true;
  if (automation.enabled === false || automation.active === false) return true;
  return text(automation.status) && INACTIVE.has(automation.status.toLowerCase());
}

function recordWakeTool(tracker, { name, clear = false, card = null, seq = 0, eventTime, value }) {
  if (!plain(value) || value.sessionId !== tracker.session) return { kind: "ignored" };
  if (name === "save_session_automation") {
    if (seq > tracker.lastMutationSeq) tracker.lastMutationSeq = seq;
    if (clear) {
      if (!value.automation) {
        tracker.wakes.clear();
        return { kind: "cleared" };
      }
      return { kind: "ignored" };
    }
    const a = value.automation;
    if (isInactive(a) || !text(a.id) || !UUID.test(a.id) || a.sessionId !== tracker.session) return { kind: "ignored" };
    const at = Date.parse(a.nextRunAt);
    if (!Number.isFinite(at)) return { kind: "ignored" };
    const id = a.id.toLowerCase();
    const recurring = text(a.interval) && RECURRING.has(a.interval.toLowerCase());
    const savedAt = Number.isFinite(eventTime) ? eventTime : at;
    tracker.wakes.clear();
    tracker.owners.set(id, card);
    tracker.wakes.set(id, { at, card, recurring, savedAt, source: "save" });
    return { kind: "saved", id };
  }
  if (name === "get_session_automation") {
    if (seq < tracker.lastMutationSeq) return { kind: "ignored" };
    const a = value.automation;
    if (!a || isInactive(a)) {
      tracker.wakes.clear();
      return { kind: "inactive" };
    }
    if (!text(a.id) || !UUID.test(a.id) || a.sessionId !== tracker.session) return { kind: "ignored" };
    const at = Date.parse(a.nextRunAt);
    if (!Number.isFinite(at)) return { kind: "ignored" };
    const id = a.id.toLowerCase();
    const recurring = text(a.interval) && RECURRING.has(a.interval.toLowerCase());
    const confirmedAt = Number.isFinite(eventTime) ? eventTime : at;
    // Preserve registration provenance if this session already saved this id (even unfocused or on another card).
    const owner = tracker.owners.has(id) ? tracker.owners.get(id) : card;
    tracker.wakes.clear();
    tracker.wakes.set(id, { at, card: owner, recurring, savedAt: confirmedAt, source: "get" });
    return { kind: "confirmed", id };
  }
  return { kind: "ignored" };
}

function isWakeLive(entry, now) {
  if (entry.at > now) return true;
  return entry.source === "save" && entry.recurring === true && entry.at > entry.savedAt && now - entry.savedAt <= MAX_WAIT_MS;
}

function activeWakesForCard(tracker, card, now) {
  const out = [];
  for (const [id, entry] of tracker.wakes) {
    if (entry.card === card && isWakeLive(entry, now)) out.push(id);
  }
  return out;
}

function activeSessionWake(tracker, now) {
  for (const [id, entry] of tracker.wakes) {
    if (isWakeLive(entry, now)) return { id, ...entry };
  }
  return null;
}

function renameWakeCard(tracker, fromCard, toCard) {
  for (const entry of tracker.wakes.values()) {
    if (entry.card === fromCard) entry.card = toCard;
  }
  for (const [id, owner] of tracker.owners) {
    if (owner === fromCard) tracker.owners.set(id, toCard);
  }
}

module.exports = {
  MAX_WAIT_MS,
  UUID,
  createWakeTracker,
  nextWakeSeq,
  recordWakeTool,
  activeWakesForCard,
  activeSessionWake,
  renameWakeCard,
};
