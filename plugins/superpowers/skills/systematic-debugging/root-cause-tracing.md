# Root Cause Tracing

When a bug manifests deep in a call stack (for example, `git init` running in the wrong directory or a file written to an unexpected path), trace backward through the call chain to find where the bad value originated and fix it at the source rather than patching the symptom.

## Tracing Process

1. **Observe the immediate failure** (e.g. `execFileAsync('git', ['init'], { cwd: projectDir })` failing in the source root).
2. **Walk up the call chain** to see what passed the bad value (`projectDir === ''` resolves to `process.cwd()`).
3. **Locate the origin** (e.g. a test helper accessed before `beforeEach` initialized `tempDir`).
4. **Fix at the source** (make the uninitialized property throw if read early) and add validation at intermediate boundaries (`defense-in-depth.md`) so the same bad value cannot slip through another path.

## Instrumenting Stack Traces

When manual tracing isn't enough, log the arguments, `cwd`, relevant env vars, and `new Error().stack` right before the failing operation using `console.error()` (so test runners don't suppress it):

```typescript
async function gitInit(directory: string) {
  console.error('DEBUG git init:', { directory, cwd: process.cwd(), stack: new Error().stack });
  await execFileAsync('git', ['init'], { cwd: directory });
}
```

## Bisecting Test Pollution

If an unknown test leaves unwanted files behind, bisect with `find-polluter.sh` in this directory:

```bash
bash ./find-polluter.sh '.git' 'src/**/*.test.ts'
```
