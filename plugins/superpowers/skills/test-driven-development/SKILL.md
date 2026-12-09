---
name: test-driven-development
description: Use when implementing a feature, bugfix, or behavior change, before writing implementation code
---

# Test-Driven Development (TDD)

Write the failing test first, verify it fails for the expected reason, write minimal code to make it pass, then refactor while green. Watching the test fail proves it actually catches the missing behavior or bug.

Apply TDD to new features, bug fixes, behavior changes, and refactors. Exceptions (throwaway spikes, generated code, pure configuration) require explicit opt-out from your human partner. If you wrote production code before its test, discard that draft and drive the implementation fresh from the test—testing after the fact biases tests toward what you happened to write.

## Red–Green–Refactor

### 1. RED — Write one minimal failing test

Test one real behavior with a clear name and real code (avoid mocks unless unavoidable).

<Good>
```typescript
test('retries failed operations 3 times', async () => {
  let attempts = 0;
  const operation = () => {
    attempts++;
    if (attempts < 3) throw new Error('fail');
    return 'success';
  };

  const result = await retryOperation(operation);

  expect(result).toBe('success');
  expect(attempts).toBe(3);
});
```
</Good>

<Bad>
```typescript
test('retry works', async () => {
  const mock = jest.fn()
    .mockRejectedValueOnce(new Error())
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce('success');
  await retryOperation(mock);
  expect(mock).toHaveBeenCalledTimes(3);
});
```
</Bad>

Run the test and confirm it **fails** (not syntax/setup errors) because the behavior is missing. If it passes immediately, you are testing existing behavior—fix the test first.

### 2. GREEN — Write minimal code to pass

Implement the simplest code that satisfies the test. Avoid speculative options or unrelated refactoring.

<Good>
```typescript
async function retryOperation<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 3; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === 2) throw e;
    }
  }
  throw new Error('unreachable');
}
```
</Good>

Run the test and confirm it passes with clean output.

**Run the project's full test suite before calling the change done.** A green single test file does not prove the suite is green. Run the repo's test command (`npm test`, `pytest`, `cargo test`, etc.) even when your task named only one test file—scope bounds the deliverable, not verification. Report every failure by name, including any you did not cause; omitting a red test falsifies the report.

### 3. REFACTOR — Clean up while green

Remove duplication, improve names, and extract helpers without changing behavior. Re-run tests to stay green, then move to the next failing test.

## Writing Good Tests

Read [writing-good-tests.md](writing-good-tests.md) when writing or changing tests:
- Name the production change that would break the test before writing it
- Assert on real behavior, not mock interactions
- Keep test-only helpers out of production classes
- Understand a dependency's side effects before mocking it

## When Stuck

| Problem | Fix |
|---------|-----|
| Hard to test or huge setup | Interface is too coupled—simplify the design or extract test helpers |
| Must mock everything | Introduce dependency injection |
| Unclear what to assert | Write the desired caller API and assertion first |

## Debugging Integration

When fixing a bug, write a failing test reproducing the exact bug first, verify it fails, then implement the minimal fix.
