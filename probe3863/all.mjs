import { spawnSync } from "node:child_process"
import fs from "node:fs"
fs.mkdirSync("out", { recursive: true })
for (const f of ["crew_sync_checkout","crew_sync_recovery","crew_sync_settlement","crew_direct_retry","crew_protected","crew_publication","crew_refusals","crew_replay_proof"]) {
  const t = Date.now()
  const r = spawnSync(process.execPath, ["--import","./tests/desk/mcp/__tests__/_isolated_env.mjs","--import","./probe3863/prof.mjs","--test-reporter=tap",`tests/desk/mcp/__tests__/runtime/${f}.test.js`], { encoding: "utf8", maxBuffer: 1e9, env: { ...process.env, PROF_OUT: `${process.cwd()}/out/${f}.json` } })
  fs.writeFileSync(`out/${f}.tap`, r.stdout + r.stderr)
  console.log(f, r.status, (Date.now() - t) / 1000, (r.stdout.match(/^# (tests|pass|fail|skipped) .*/gm) ?? []).join(" "))
}
