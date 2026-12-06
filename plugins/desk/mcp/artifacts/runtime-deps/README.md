# Runtime dependency packs

Runtime dependency packs are release/CI artifacts for the Desk MCP server. They contain the production `node_modules` runtime closure, root `package.json`, root `package-lock.json`, and embedded manifest metadata needed to restore dependencies into a writable runtime cache without running `npm install` inside an installed plugin.

All production dependencies of `@ourostack/desk-mcp` are pure JavaScript (SQLite uses Node's built-in `node:sqlite`), so Desk ships a single universal runtime pack (`any-any-node-any`) that works across operating systems, CPU architectures (including Intel and Apple Silicon Macs, Linux x64/arm64, and Windows x64/arm64), and Node releases `>=22.18.0`.

Canonical packs are written under:

```text
plugins/desk/mcp/artifacts/runtime-deps/<plugin-version>/<platform>-<arch>-node-<abi>/<prod-dependency-lock-hash>/
```

For the universal pure-JS pack, `<platform>-<arch>-node-<abi>` is `any-any-node-any`. Each pack directory contains:

- `runtime-deps.tgz`
- `runtime-deps.manifest.json`
- `runtime-deps.sha256`

The `desk-runtime-packs` CI lane builds, verifies, and smoke-loads the universal pack (alongside built-in `node:sqlite`) on every change.

Runtime restoration uses the installed MCP version and production lock hash, then mirrors that installation's current source. Missing or unsupported packs are reported explicitly through the diagnostic tool catalogue; they do not authorize loading an older cached source mirror. Adding or updating a pack does not upgrade a server already running from an older mirror: installed-plugin refresh and a new session must be qualified separately, preserving any cards that were written before the failure.

Use `npm run runtime:deps-pack:build` and `npm run runtime:deps-pack:verify` from `plugins/desk/mcp` for release maintenance and CI verification.

The build CLI uses generic provenance. For a curated release pack, call `buildRuntimeDependencyPack` from `src/runtime/runtime-deps.js` with an explicit `provenanceSource` describing the actual build host and installed production closure. Preserve the resulting archive, sidecar, checksum and support-matrix identities together.
