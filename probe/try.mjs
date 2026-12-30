// ourostack/desk#4364: is a linked card's change committed with its move? On a Desk, with made-up desks, through its real server.
import * as fs from "node:fs"
import * as path from "node:path"
import { banner, base, cleanEnv, fakeGh, git, makeDesk, say, server, sessionId, sleep, version, write } from "./lib.mjs"

const before = process.argv[3] === "before"
const card = (title, track) => `---\nschema_version: 1\ntitle: ${title}\nstatus: processing\ncreated: 2026-01-01\nupdated: 2026-01-01\ntrack: ${track}\n---\n\n# ${title}\n\n**Next step:** Keep going.\n`
const track = (slug, rows) => `---\nschema_version: 1\ntitle: ${slug}\nslug: ${slug}\nstatus: active\n---\n\n# ${slug}\n\n## Tasks\n\n| Task | Status |\n|---|---|\n${rows.map((r) => `| [${r}](${r}/task.md) | processing |\n`).join("")}`
const files = { "ops/track.md": track("ops", ["lamp", "peer"]), "dock/track.md": track("dock", []), "ops/lamp/task.md": card("Lamp", "ops"), "ops/lamp/log.md": "# Log\n\nseed\n", "ops/peer/task.md": card("Peer", "ops"), "ops/peer/log.md": "# Log\n\nseed\n" }

// Every path in the desk with its kind, its link text or its content, and what Git sees.
const snap = (desk, isGit) => {
  const all = {}
  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name), rel = path.relative(desk, full).split(path.sep).join("/")
    if (rel === ".git" || rel === ".state") continue // Git's own files, and the search index Desk builds in the background
    if (e.isSymbolicLink()) all[rel] = `link:${fs.readlinkSync(full)}`
    else if (e.isDirectory()) { all[rel] = "dir"; walk(full) } else all[rel] = `file:${fs.readFileSync(full, "utf8")}`
  } }
  walk(desk)
  if (isGit) { all["(git status)"] = git(desk, "status", "--short"); all["(git head)"] = git(desk, "rev-parse", "HEAD") }
  return all
}
const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort()
const same = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b) } catch { return false } }

const linkCard = (link, kept, extra = {}) => (d) => { fs.renameSync(path.join(d, "ops/lamp/task.md"), path.join(d, kept)); fs.symlinkSync(link, path.join(d, "ops/lamp/task.md"), "file"); for (const [f, t] of Object.entries(extra)) write(path.join(d, f), t) }
const linkFolder = (link, kept, extra = {}) => (d) => { fs.renameSync(path.join(d, "ops/lamp"), path.join(d, kept)); fs.symlinkSync(link, path.join(d, "ops/lamp"), "dir"); for (const [f, t] of Object.entries(extra)) write(path.join(d, f), t) }
const toDock = ["task_update", { track: "ops", slug: "lamp", to_track: "dock" }]
const toName = ["task_update", { track: "ops", slug: "lamp", to_slug: "lantern" }]
const harbor = ["track_update", { slug: "ops", rename_to: "harbor" }]
const other = card("Somebody else's card", "dock")

const dirty = (d) => fs.appendFileSync(path.join(d, "ops/shared.md"), "\nUnfinished words.\n")
// [name, set up, call, refused with unfinished work in the linked file, kept file]
const cases = [
  ["task rename", toName, false, "ops/shared.md", "ops/lantern/task.md"],
  ["track rename", harbor, false, "harbor/shared.md", "harbor/lamp/task.md"],
  ["task rename, linked file has unfinished work", toName, true],
  ["track rename, linked file has unfinished work", harbor, true],
]
let bad = 0, n = 0
banner(`linked card saved with its move, ${process.argv[3]}`)
for (const [name, [tool, input], refused, kept, at] of cases) {
  say(`\n--- ${name}`)
  try {
    const home = path.join(base, `c${n++}`), gh = fakeGh(home)
    const { desk } = makeDesk(path.join(home, "mine"), files)
    git(desk, "config", "core.symlinks", "true")
    linkCard("../shared.md", "ops/shared.md")(desk)
    git(desk, "add", "-A"); git(desk, "commit", "-qm", "links"); git(desk, "push", "-q")
    const s = server({ env: cleanEnv(home, { DESK: desk, DESK_PUBLICATION: "deferred", GIT_ALLOW_PROTOCOL: "file", COPILOT_AGENT_SESSION_ID: sessionId() }, [gh.bin]), cwd: desk })
    await s.start()
    for (let i = 0; i < 240; i++) { if (/"state":\s*"ready"/.test((await s.call("desk_status")).text)) break; await sleep(500) }
    if (refused) dirty(desk)
    const a = snap(desk, true), r = await s.call(tool, input), b = snap(desk, true), changed = diff(a, b)
    say(`${r.error ? "REFUSED" : "done"}: ${r.text.replace(/\s+/g, " ").slice(0, 700)}`)
    say(`git status after: ${b["(git status)"] || "clean"}`)
    let ok
    if (refused) { say(`changed: ${changed.join(", ") || "nothing"}`); ok = r.error && changed.length === 0 }
    else {
      const onDisk = fs.readFileSync(path.join(desk, kept), "utf8").replaceAll("\r\n", "\n").trimEnd(), saved = git(desk, "show", `HEAD:${kept}`).replaceAll("\r\n", "\n")
      say(`linked file ${kept}: ${onDisk === saved ? "committed" : "NOT committed"}; link ${same(path.join(desk, at), path.join(desk, kept)) ? "works" : "BROKEN"}`)
      ok = !r.error && onDisk === saved && b["(git status)"] === "" && same(path.join(desk, at), path.join(desk, kept))
    }
    say(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) bad += 1
    await s.stop()
  } catch (e) { bad += 1; say(`FAIL ${name}: the check itself stopped: ${e.message.slice(0, 500)}`) }
}
say(`\n${process.argv[3]} on ${process.platform}: ${cases.length - bad} of ${cases.length} as wanted`)
process.exit(bad && !before ? 1 : 0)
