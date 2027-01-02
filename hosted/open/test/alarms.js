import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function retry(service, id, expectedError = null) {
  const response = await fetch(`${service.url}/__retry/${id}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) assert.fail(`Retry failed (${response.status}): ${await response.text()}`);
  assert.equal(await response.json(), expectedError);
}

// A search could do the work itself. Watch the outstanding rows without asking for any notes.
export async function indexed(service, id, timeout) {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    const response = await fetch(`${service.url}/__pending/${id}`, { signal });
    assert.equal(response.status, 200);
    if ((await response.json()) === 0) return;
    await delay(250, undefined, { signal });
  }
}
