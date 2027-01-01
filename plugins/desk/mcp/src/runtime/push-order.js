// How push workers take turns, whichever server, session or Desk version started them (#4186). There is no lock or lease file, because the
// holder of one can die and stop every save. A worker reads the list of running processes instead, which a dead one is never on.
//
// A worker starts as a small shell and looks (LOOK_THEN_WAIT) before it touches Git:
//   - Another worker is still waiting for its turn: this one ends. That one reads what is unpushed only once its turn comes, so it
//     pushes this save too. It is never one that is itself still looking, because that one could end as well.
//   - Otherwise it waits (WAIT_THEN_PUSH) for the workers that are pushing now, then becomes the push itself.
// So one worker pushes and one waits, however many saves and servers there are. If either is killed, the other still runs.
// Where the list can never be read (no `ps`, one without these options, or a sandbox that forbids it) a worker waits only for the one its own server started before it.
//
// sync-push.js loads this before the worker, so keep what it imports small.

import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, fstatSync, lstatSync, statSync } from "node:fs"
import * as path from "node:path"
import { gitDirs, readUpstreamRefs } from "./fast-refs.js"
import { lastStartRootKey, resolveDeskStateDir } from "./last-start.js"

/** Where this root's last sync outcome is recorded, for `desk_status` to read (never a network call — see status.js). */
export function syncStatusPath({ root, env }) {
  return path.join(resolveDeskStateDir({ env }), "sync", `${lastStartRootKey(root)}.status.json`)
}

// Sleeps $1 seconds, then waits while any of the processes $2 lives, however slow it is: a second worker beside a slow one is what fills a small machine.
// It waits no longer than $3 seconds for a lone worker that only waits for a pull request's checks (the status file $5 says so), which can take
// hours. Beside two of those it waits, because they look for new saves each time they try again. It never waits longer than $4, in case a process number was reused. Then, while Linux's memory file $6, or the memory limit
// of the container it runs in (cgroup v2, folder $9), says that less than $7 kB can be had, it waits up to $8 seconds more; without those files it doesn't.
// In a container $6 describes the whole host, and one too small ever to have $7 to spare is asked for a quarter of its limit instead. File cache counts as room in both, because Linux gives it up when asked. Then the shell becomes the
// command that follows.
// Workers know a waiting one, from any version since #3804, by this script's first word (PATH=) and the arguments at its end. Keep both.
const WAIT_THEN_PUSH = 'PATH="$PATH:/usr/bin:/bin"; sleep "$1"; n=0; lives() { l=0; for p in $1; do [ "$p" -gt 1 ] && kill -0 "$p" 2>/dev/null && l=$((l+1)); done; [ "$l" -gt 0 ]; }; '
  + 'while lives "$2" && [ "$n" -lt "$4" ] && { [ "$n" -lt "$3" ] || [ "$l" -gt 1 ] || ! grep -q "\\"pending_checks\\": *true" "$5" 2>/dev/null; }; do sleep 1 || break; n=$((n+1)); done; '
  + 'short() { while read -r k v u; do [ "$k" != MemAvailable: ] || { [ "$v" -lt "$2" ]; return; }; done 2>/dev/null < "$1"; return 1; }; '
  + 'full() { [ -r "$1/memory.max" ] && read -r m < "$1/memory.max" && [ "$m" != max ] && [ -r "$1/memory.current" ] && read -r c < "$1/memory.current" && [ -r "$1/memory.stat" ] || return 1; '
  + 'while read -r k v; do case "$k" in active_file|inactive_file|slab_reclaimable) c=$((c-v));; esac; done < "$1/memory.stat"; r=$(($2*1024)); [ $((m/4)) -ge "$r" ] || r=$((m/4)); [ $((m-c)) -lt "$r" ]; }; '
  + 'n=0; while [ "$n" -lt "$8" ] && { { [ -r "$6" ] && short "$6" "$7"; } || full "$9" "$7"; }; do sleep 1 || break; n=$((n+1)); done; shift 9; exec "$@"'

// $1 is the desk, $2 its branch and $3 WAIT_THEN_PUSH; that script's own arguments follow. `others` prints a word for each other worker of this desk:
// `waits` for one that waits its turn, `first` for one that is still looking and has a lower process number, and the process number of one that pushes.
// - Only this account's processes count, and a waiting one must lead its own process group, as a detached worker does. The copies a shell makes of
//   itself for `$(...)` have the same command line but don't lead a group.
// - A suspended waiter (state T) or a dead process still listed (state Z) is nobody to wait for, even when this server started it: `not` and its number.
// - A pushing one is Node and then the path of sync-push.js, with nothing between, so an agent whose prompt quotes that command isn't waited for.
// When several look at once, the one with the lowest number goes on and the rest look again a second later, up to 30 times in case it was suspended.
// - Linux `ps` can stop early and still report success (#4347). Seeing the copy of this shell that asked for the list (`whole`) rules out a
//   cutoff before us, but not a missing command in the middle. During exec a live group leader can briefly read just [sh] or [node]. We can't
//   tell whose desk it belongs to yet. In either case look again, up to 5 times in a row. A cutoff mustn't erase pushes we already saw.
// `grep` comes first because a shell reads a pipe one byte at a time, which took seconds for the 2,000 processes of a busy Mac.
const LOOK_THEN_WAIT = ': desk-push-look; PATH="$PATH:/usr/bin:/bin"; root=$1; branch=$2; wait=$3; shift 3; sleep "$1"; tail=" --root $root --branch $branch --debounce-ms 0"; me=$(id -u); n=0; short=0; ids=$2; '
  + 'others() { LC_ALL=C.UTF-8 ps -axww -o uid= -o pid= -o pgid= -o stat= -o command= 2>/dev/null | LC_ALL=C grep -aF -e "/sync-push.js --root $root" -e " [" | while read -r u p g t c; do [ "$u" = "$me" ] || continue; '
  + 'case "$t" in Z*) echo "not$p"; continue;; esac; [ "$g" != $$ ] || [ "$p" = $$ ] || echo whole; case "$c" in '
  + '"[sh]"|"["*node*"]") [ "$p" != "$g" ] || echo changing;; '
  + '"/bin/sh -c PATH="*"/sync-push.js$tail") case "$t" in T*) echo "not$p";; *) [ "$p" != "$g" ] || echo waits;; esac;; '
  + '"/bin/sh -c : desk-push-look;"*"/sync-push.js$tail") [ "$p" != "$g" ] || [ "$p" -ge $$ ] || echo first;; '
  + '"/bin/sh -c "*) ;; '
  + '*"/sync-push.js --root $root"|*"/sync-push.js --root $root --"*) before=${c%%"/sync-push.js --root $root"*}; node=${before%%" /"*}; node=${node##*/}; case "$before" in *" /"*" /"*) ;; *" /"*/scripts) case "$node" in *" "*) ;; *node*) echo "$p";; esac;; esac;; '
  + 'esac; done; }; '
  + 'while :; do found=$(others); case "$found" in *waits*) exit 0;; *whole*) ids=$2;; esac; '
  + 'for p in $found; do case "$p" in not*) kept=; for i in $ids; do [ "$i" = "${p#not}" ] || kept="${kept:+$kept }$i"; done; ids=$kept;; '
  + '*[!0-9]*) ;; *) case " $ids " in *" $p "*) ;; *) ids="${ids:+$ids }$p";; esac;; esac; done; '
  + 'case "$found" in *first*) if [ "$n" -lt 30 ]; then n=$((n+1)); short=0; sleep 1; continue; fi;; esac; '
  + 'case "$found" in *changing*) ;; *whole*) break;; esac; [ "$short" -lt 5 ] || break; short=$((short+1)); sleep 1; done; '
  + 'shift 2; exec /bin/sh -c "$wait" desk-push 0 "$ids" "$@"'

export const TURN_WAIT_S = 30
export const LONGEST_WAIT_S = 3600
// What a worker, its Git commands and a little room need.
const ROOM_KB = 192 * 1024
const ROOM_WAIT_S = 120

/** The shell and its arguments for a push of `root` that takes its turn. `before` is a process it waits for in any case (0 for none). */
export function pushInTurn({ root, env, branch, debounceMs, before = 0, script, meminfo = "/proc/meminfo", cgroup = "/sys/fs/cgroup" }) {
  return ["/bin/sh", ["-c", LOOK_THEN_WAIT, "desk-push-look", root, branch, WAIT_THEN_PUSH,
    String(debounceMs / 1000), String(before), String(TURN_WAIT_S), String(LONGEST_WAIT_S), syncStatusPath({ root, env }), meminfo, String(ROOM_KB), String(ROOM_WAIT_S), cgroup,
    process.execPath, script, "--root", root, "--branch", branch, "--debounce-ms", "0"]]
}

// Git settings from the environment that change neither where a push goes nor whether it can. Hosts give them to every server they start.
const HARMLESS_SETTINGS = new Set(["safe.barerepository", "core.fsmonitor", "credential.interactive", "gc.auto", "maintenance.auto"])

// Whether the environment may send this process's pushes somewhere else than the checkout's own settings do, or let it push where others can't.
function redirected(env) {
  if (env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR || env.GIT_CONFIG_PARAMETERS) return true
  const count = env.GIT_CONFIG_COUNT || "0"
  if (!/^\d{1,3}$/u.test(count)) return true
  return Array.from({ length: Number(count) }, (_, i) => env[`GIT_CONFIG_KEY_${i}`]).some((key) => !HARMLESS_SETTINGS.has(key?.toLowerCase()))
}

// What a waiting worker will push, or null when that is not certain. A changed or uncertain checkout needs a worker of its own, which checks before it waits.
// Git replaces HEAD when detaching and reattaching, even to the same branch. A commit moves the branch tip instead.
export function debounceTarget(root, env) {
  try {
    if (redirected(env)) return null
    // A desk can be a folder inside its repository.
    const dir = gitDirs(root)?.gitDir
    if (dir === undefined || path.basename(dir) !== ".git" || !lstatSync(dir).isDirectory()) return null
    const head = lstatSync(path.join(dir, "HEAD"), { bigint: true })
    if (!head.isFile() || head.nlink !== 1n) return null
    const refs = readUpstreamRefs(root, { forDelivery: true })
    if (!refs) return null
    const config = lstatSync(path.join(dir, "config"), { bigint: true })
    if (!config.isFile()) return null
    return { branch: refs.branch, refs: handoffTarget(refs), key: [refs.branch, refs.remote, refs.merge, refs.tracking,
      head.dev, head.ino, head.mtimeNs, head.ctimeNs, config.dev, config.ino, config.ctimeNs].join("\0") }
  } catch { return null }
}

// Whether nobody waits for this process, as Desk starts its background workers: its input and both outputs are the null device, and it leads its own
// process group. An agent that hides the output still waits for the push, and its command runs in the group of the shell that started it.
export function inBackground({ devNull = "/dev/null", run = spawnSync } = {}) {
  try {
    const { rdev } = statSync(devNull)
    if (![0, 1, 2].every((fd) => { const stats = fstatSync(fd); return stats.isCharacterDevice() && stats.rdev === rdev })) return false
    return Number(run("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 5000, windowsHide: true }).stdout) === process.pid
  } catch { return false }
}

// Names the refs a worker that hands off was delivering to. The replacement must verify the same refs, not take branch names or Git arguments from its environment.
export function handoffTarget({ branch, remote, merge, tracking }) {
  return createHash("sha256").update(JSON.stringify([branch, remote, merge, tracking])).digest("hex")
}

/**
 * Whether this sync-push.js, started straight away by a server or session from another Desk version, by a session's sync or by a worker
 * handing off, has instead started one that takes its turn. False means that it must push itself: a person or agent waits for its answer, it
 * already had its turn, or the checkout is one only the worker itself can judge. An older version that finds a newer one installed starts the newer script, so this reaches it too.
 */
export function leaveToTurn({ argv, env, script, background = inBackground, platform = process.platform, spawnImpl = spawn }) {
  const [rootFlag, root, debounceFlag, debounce] = argv
  if (platform === "win32" || argv.length !== 4 || rootFlag !== "--root" || debounceFlag !== "--debounce-ms" || !/^\d+$/u.test(debounce) || !background()) return false
  const target = debounceTarget(root, env)
  if (target === null || !existsSync(process.execPath)) return false
  // Checked here, before the wait. A save left to this one must not be lost if the upstream changes meanwhile.
  const { DESK_SYNC_HANDOFF_TARGET: handedOff, ...rest } = env
  if (handedOff !== undefined && handedOff !== target.refs) return false
  try {
    const [command, args] = pushInTurn({ root, env, branch: target.branch, debounceMs: Number(debounce), script })
    const child = spawnImpl(command, args, { detached: true, stdio: "ignore", windowsHide: true, env: rest })
    child.on("error", () => {})
    child.unref()
    return Number.isInteger(child.pid) && child.pid > 0
  } catch { return false }
}
