// ourostack/desk#4178 and #4234 on a released Desk, with made-up desks, through its real server.
import * as fs from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { banner, base, cleanEnv, fakeGh, git, makeDesk, read, say, server, sessionId, sleep, win, write } from "./lib.mjs"

const card = (title, status) => `---\nschema_version: 1\ntitle: ${title}\nstatus: ${status}\ncreated: 2026-01-01\nupdated: 2026-01-01\ntrack: ops\nevidence:\n  kind: pr\n  ref: https://github.com/example-org/example-repo/pull/7\n  recorded_at: 2026-01-01T00:00:00.000Z\n---\n\n# ${title}\n\n**Next step:** Keep going.\n`
const files = (status) => ({
  "ops/track.md": "---\nschema_version: 1\ntitle: Ops\nslug: ops\nstatus: active\n---\n\n# Ops\n\n## Tasks\n\n| Task | Status |\n|---|---|\n| [lamp](lamp/task.md) | done |\n| [peer](peer/task.md) | processing |\n",
  "ops/lamp/task.md": card("Lamp", status), "ops/lamp/log.md": "# Log\n\n[Peer](../peer/task.md)\n",
  "ops/peer/task.md": card("Peer", "processing"), "ops/peer/log.md": "# Log\n\nseed\n",
})
const open = async (name, status, bins = [], extra = {}) => {
  const home = path.join(base, name), gh = fakeGh(home)
  const { desk } = makeDesk(path.join(home, "mine"), files(status))
  const env = cleanEnv(home, { DESK: desk, DESK_PUBLICATION: "deferred", COPILOT_AGENT_SESSION_ID: sessionId(), ...extra }, [...bins, gh.bin])
  const s = server({ env, cwd: desk })
  await s.start()
  for (let i = 0; i < 240; i++) { if (/"state":\s*"ready"/.test((await s.call("desk_status")).text)) break; await sleep(500) }
  return { s, desk }
}
const short = (r) => `${r.error ? "REFUSED " : ""}${r.text.replace(/\s+/g, " ").slice(0, 420)}`
const has = (desk, rel) => fs.existsSync(path.join(desk, rel))
let bad = 0
const verdict = (ok, text) => { if (!ok) bad += 1; say(`${ok ? "ok  " : "FAIL"} ${text}`) }
banner("moves")

for (const own of [false, true]) {
  say(`\n--- #4178: archive stops before its commit${own ? ", then somebody stages a line in the log" : ""}, then the track is renamed`)
  const { s, desk } = await open(own ? "stopped-own" : "stopped", "done")
  const lock = path.join(desk, ".git/refs/heads/main.lock")
  write(lock, "")
  say(`archive: ${short(await s.call("task_archive", { track: "ops", slug: "lamp" }))}`)
  fs.rmSync(lock)
  say(`status:\n${git(desk, "status", "--short")}`)
  const log = "ops/_archive/lamp/log.md"
  verdict(/\.\.\/\.\.\/peer/.test(git(desk, "show", `:${log}`)), "setup: the archive's own link change is staged in the log, uncommitted")
  if (own) { fs.appendFileSync(path.join(desk, log), "\nSomebody's own line.\n"); git(desk, "add", log) }
  const r = await s.call("track_update", { slug: "ops", rename_to: "harbor" })
  say(`rename: ${short(r)}`)
  if (own) verdict(r.error && has(desk, log) && !has(desk, "harbor"), "a log with somebody's own staged line is still refused, and nothing moved")
  else verdict(!r.error && has(desk, "harbor/_archive/lamp/log.md") && git(desk, "status", "--short") === "", "the rename goes ahead and leaves nothing uncommitted")
  await s.stop()
}

// A stand-in git that, once, writes in the folder just before Desk's first `mv` or `add -A`: after Desk's check, before its move.
const racing = (name, mode) => {
  const bin = path.join(base, `${name}-bin`), real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim(), flag = path.join(bin, "armed")
  // The commit is made as from elsewhere: this checkout's own index and files don't have it.
  const act = mode === "draft" ? "printf 'Late draft.\\n' >> \"$F\"" : `( cd "$PROBE_DESK" && export GIT_INDEX_FILE='${bin}/other-index' && '${real}' read-tree HEAD && B=$( { cat ops/lamp/log.md; echo 'Late commit.'; } | '${real}' hash-object -w --stdin ) && '${real}' update-index --cacheinfo "100644,$B,ops/lamp/log.md" && '${real}' update-ref HEAD "$('${real}' commit-tree "$('${real}' write-tree)" -p HEAD -m 'Somebody else')" )`
  write(path.join(bin, "git"), `#!/bin/sh\nif [ -f '${flag}' ]; then case " $* " in *" mv "*|*" add --sparse -A "*) rm '${flag}'; F="$PROBE_DESK/ops/lamp/log.md"; { ${act}; } >&2; echo "raced: $*" >> '${bin}/raced' ;; esac; fi\nexec '${real}' "$@"\n`)
  fs.chmodSync(path.join(bin, "git"), 0o755)
  return { bin, arm: () => write(flag, ""), raced: () => fs.existsSync(path.join(bin, "raced")) }
}
if (win) say("\n#4234 through the server is skipped on Windows; the race tests cover it there")
else for (const [what, tool, input, to] of [["track rename", "track_update", { slug: "ops", rename_to: "harbor" }, "harbor/lamp"], ["task move", "task_update", { track: "ops", slug: "lamp", to_slug: "lantern" }, "ops/lantern"]]) for (const mode of ["draft", "commit"]) {
  const name = `${what.replace(" ", "-")}-${mode}`, race = racing(name, mode)
  say(`\n--- #4234: ${what}, a late ${mode}`)
  const { s, desk } = await open(name, "processing", [race.bin], { PROBE_DESK: path.join(base, name, "mine") })
  race.arm()
  const r = await s.call(tool, input)
  say(`${tool}: ${short(r)}`)
  verdict(race.raced(), "setup: the other session wrote after the check")
  const at = [to, "ops/lamp"].map((dir) => `${dir}/log.md`).find((rel) => has(desk, rel))
  const committed = spawnSync("git", ["-C", desk, "show", `HEAD:${at}`], { encoding: "utf8" }).stdout
  say(`log at ${at}; committed: ${JSON.stringify(committed)}; on disk: ${JSON.stringify(read(path.join(desk, at)))}\nstatus: ${git(desk, "status", "--short") || "clean"}`)
  if (mode === "draft") verdict(!/Late draft/.test(git(desk, "log", "-p")) && /Late draft/.test(read(path.join(desk, at))), "the late draft is in the file and in no commit")
  else verdict(/Late commit/.test(committed) && (!r.error || (at.startsWith("ops/lamp") && !has(desk, to))), "the late commit's line is still in the log; if refused, nothing moved")
  await s.stop()
}
say(`\n${bad} failed`)
process.exitCode = bad ? 1 : 0
