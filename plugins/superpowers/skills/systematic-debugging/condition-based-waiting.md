# Condition-Based Waiting

Wait for the actual condition you care about rather than guessing with arbitrary `setTimeout`/`sleep` delays that race under load or CI.

Use condition polling for async tests, event ordering, or parallel test timeouts. Only use fixed delays when testing actual timed behavior (debounce/throttle intervals)—after first waiting for the triggering condition, with a comment explaining the timing math.

## Pattern

```typescript
// Before: guessing timing
await new Promise(r => setTimeout(r, 50));
expect(getResult()).toBeDefined();

// After: wait for the condition
await waitFor(() => getResult() !== undefined, 'result');
expect(getResult()).toBeDefined();
```

| Scenario | Pattern |
|----------|---------|
| Wait for event | `waitFor(() => events.find(e => e.type === 'DONE'), 'DONE event')` |
| Wait for state | `waitFor(() => machine.state === 'ready', 'ready state')` |
| Wait for count | `waitFor(() => items.length >= 5, '5 items')` |
| Wait for file | `waitFor(() => fs.existsSync(path), 'output file')` |

## Implementation

```typescript
async function waitFor<T>(
  condition: () => T | undefined | null | false,
  description = 'condition',
  timeoutMs = 5000
): Promise<T> {
  const startTime = Date.now();
  while (true) {
    const result = condition();
    if (result) return result;
    if (Date.now() - startTime > timeoutMs) {
      throw new Error(`Timeout waiting for ${description} after ${timeoutMs}ms`);
    }
    await new Promise(r => setTimeout(r, 10));
  }
}
```

See `condition-based-waiting-example.ts` for domain-specific helpers (`waitForEvent`, `waitForEventCount`, `waitForEventMatch`). Always call the getter inside the polling loop (don't cache state outside), poll around 10ms (not 1ms), and include a timeout with a clear error message.
