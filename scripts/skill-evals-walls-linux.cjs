"use strict";
/* istanbul ignore file -- Linux with bubblewrap only: the eval walls job runs all of it. */

// The Linux walls for `run --isolated`; skill-evals-isolation.cjs holds the Mac ones and the model process they share. The subject gets
// its own user, process, mount, IPC and network namespaces, so what it must not reach isn't there: no other process, no home, no other
// case, no network. It keeps the runner's own user underneath, and that is safe only because no path, process or socket of that user is
// inside. Two sockets are, and each leads to one place: the model process, and the runner's question whether the subject's page is up.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const inside = "/run/eval-walls";
// System files programs need to start, look up names on this machine and check certificates. Nothing else of /etc is there.
const systemFiles = ["alternatives", "ca-certificates", "fonts", "group", "hosts", "ld.so.cache", "localtime", "mime.types", "nsswitch.conf", "os-release", "passwd", "protocols", "services", "ssl", "timezone"];

const modelSockets = new Map(); // model port -> its socket
const previewSockets = new Map(); // preview port -> its socket
let state = null;

/** This process's own folder for the sockets and the filter, which goes when it ends. */
function stateDirectory() {
  if (state === null) {
    state = fs.mkdtempSync(path.join(os.tmpdir(), "skill-eval-walls-"));
    process.once("exit", () => fs.rmSync(state, { recursive: true, force: true }));
  }
  return state;
}

// Namespaces don't cover everything: a VM socket reaches the machine's host whatever the network namespace, and a login can sit in the
// kernel's keyring, which belongs to the session. This refuses both, and io_uring, which can open a socket without the call checked here.
function systemCallFilter() {
  const machine = { x64: { audit: 0xc000003e, socket: 41, keys: [248, 249, 250] }, arm64: { audit: 0xc00000b7, socket: 198, keys: [217, 218, 219] } }[process.arch];
  if (machine === undefined) throw new Error(`the eval walls don't know ${process.arch}`);
  const [load, equal, atLeast, answer] = [0x20, 0x15, 0x35, 0x06];
  const [allow, refuse, kill] = [0x7fff0000, 0x00050001, 0x80000000];
  const families = [1, 2, 10, 16]; // Unix, IPv4, IPv6 and netlink, all of them inside the namespace
  const rules = [
    [load, 0, 0, 4], [equal, 1, 0, machine.audit], [answer, 0, 0, kill],
    [load, 0, 0, 0], [atLeast, 0, 1, 0x40000000], [answer, 0, 0, refuse], // the x32 numbers for the same calls
    ...[...machine.keys, 425].flatMap((call) => [[equal, 0, 1, call], [answer, 0, 0, refuse]]),
    [equal, 1, 0, machine.socket], [answer, 0, 0, allow],
    [load, 0, 0, 16], ...families.flatMap((family) => [[equal, 0, 1, family], [answer, 0, 0, allow]]), [answer, 0, 0, refuse],
  ];
  const program = Buffer.alloc(rules.length * 8);
  for (const [index, [code, yes, no, value]] of rules.entries()) {
    program.writeUInt16LE(code, index * 8);
    program.writeUInt8(yes, index * 8 + 2);
    program.writeUInt8(no, index * 8 + 3);
    program.writeUInt32LE(value, index * 8 + 4);
  }
  return program;
}

function filterFile() {
  const file = path.join(stateDirectory(), "filter");
  if (!fs.existsSync(file)) fs.writeFileSync(file, systemCallFilter(), { flag: "wx" });
  return file;
}

/** The mounts, in order: the system read-only, `readable` read-only, `writable` and nothing else, not even the rest of its own root. */
function walls(readable, writable, extra = []) {
  const system = ["bin", "sbin", "lib", "lib32", "lib64"].map((name) => `/${name}`).filter((entry) => fs.existsSync(entry));
  return [
    "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL", "--uid", "65534", "--gid", "65534",
    "--ro-bind", "/usr", "/usr",
    ...system.flatMap((entry) => (fs.lstatSync(entry).isSymbolicLink() ? ["--symlink", fs.readlinkSync(entry), entry] : ["--ro-bind", entry, entry])),
    ...systemFiles.flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]),
    "--proc", "/proc", "--dev", "/dev", "--dir", "/tmp",
    ...readable.flatMap((entry) => ["--ro-bind", entry, entry]),
    ...writable.flatMap((entry) => ["--bind", entry, entry]),
    ...extra,
    "--remount-ro", "/dev", "--remount-ro", "/",
  ];
}

// Nothing of the caller's environment may go in: the first process inside is bubblewrap itself, and /proc/1/environ would show it.
// It leads a session of its own, because a signal to a process group (`kill 0`) crosses into the caller's when they share one, and so does
// the caller's terminal. A caller that already started it as a leader can end it by its group. Files the caller was itself started with, as
// a GitHub runner leaves some, are closed first.
const start = `for file in /proc/$$/fd/*; do
  file=\${file##*/}
  if [ "$file" -gt 2 ]; then exec {file}>&-; fi
done
read -r _ _ _ _ _ session _ < "/proc/$$/stat"
[ "$session" = "$$" ] || lead="/usr/bin/setsid --wait"
exec $lead /usr/bin/bwrap --seccomp 9 "$@" 9<"$0"`;
const launch = (args) => ["/usr/bin/env", "-i", "/bin/bash", "-c", start, filterFile(), ...args];

/** Why this machine cannot isolate a subject, or null when it can. */
function unavailable() {
  if (!fs.existsSync("/usr/bin/bwrap")) return "--isolated needs bubblewrap on Linux (sudo apt-get install bubblewrap)";
  const [program, ...args] = launch([...walls([], []), "/usr/bin/true"]);
  const result = spawnSync(program, args, { encoding: "utf8", cwd: "/" });
  if (result.status === 0) return null;
  return `--isolated could not start bubblewrap: ${`${result.stderr}`.trim() || `exit ${result.status}`}. Where Ubuntu blocks it, run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`;
}

const sharedFolder = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skill-eval-")));

/** Where the model process for `port` also listens, since the subject has no network to reach the port itself. */
const modelSocketPath = () => path.join(fs.mkdtempSync(path.join(stateDirectory(), "model-")), "socket");

// $1 is the model's port and $2 the preview's. The relay is started from a subshell so it is never the command's own child.
const begin = `( ${inside}/node ${inside}/relay.cjs "$1" "$2" $$ </dev/null >/dev/null 2>&1 & )
tries=0
until (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; do
  tries=$((tries + 1))
  if [ $tries -gt 600 ]; then echo "the eval walls' relay did not start" >&2; exit 125; fi
  /usr/bin/sleep 0.05
done
unset tries
shift 2
. "$0"
exec "$@"`;

/** The command that runs `command` inside the walls. Its variables are in `file`, which is in the case. */
function confined(command, { caseDirectory, readable, port, previewPort, file }) {
  const sockets = [[modelSockets.get(port), "model"], [previewSockets.get(previewPort), "preview"]].filter(([socket]) => socket !== undefined);
  const extra = [[process.execPath, "node"], [__filename, "relay.cjs"], ...sockets].flatMap(([from, name]) => ["--ro-bind", from, `${inside}/${name}`]);
  return launch([...walls(readable, [caseDirectory], extra), "/bin/bash", "-c", begin, file, String(port), String(previewPort), ...command]);
}

function join(one, other) {
  for (const [from, to] of [[one, other], [other, one]]) {
    from.on("error", () => {});
    from.on("close", () => to.destroySoon());
    from.pipe(to);
  }
}

/**
 * Lets this machine open the page a subject serves on `port`. The relay inside dials out and waits, so the runner never opens a path or
 * an address the subject chose. Call the result to stop.
 */
async function servePreview(port) {
  const socket = path.join(stateDirectory(), `preview-${port}`);
  const links = [];
  const waiting = [];
  const open = new Set();
  const keep = (connection) => {
    open.add(connection);
    connection.on("error", () => {});
    connection.on("close", () => open.delete(connection));
  };
  const pair = () => {
    while (links.length > 0 && waiting.length > 0) {
      const link = links.shift();
      if (link.destroyed) continue;
      const { visitor, family, timer } = waiting.shift();
      clearTimeout(timer);
      if (visitor.destroyed) {
        links.unshift(link);
        continue;
      }
      link.write(family);
      join(visitor, link);
    }
  };
  const dialled = net.createServer((link) => {
    keep(link);
    links.push(link);
    link.on("close", () => { if (links.includes(link)) links.splice(links.indexOf(link), 1); });
    pair();
  });
  dialled.maxConnections = 64; // the subject can dial too, and must not use up this process's files
  const visited = (family) => net.createServer((visitor) => {
    keep(visitor);
    waiting.push({ visitor, family, timer: setTimeout(() => visitor.destroy(), 1000) });
    pair();
  });
  const listen = (server, ...where) => new Promise((resolve, reject) => server.once("error", reject).listen(...where, resolve));
  const [four, six] = [visited("4"), visited("6")];
  const stop = () => {
    previewSockets.delete(port);
    for (const server of [dialled, four, six]) server.close();
    for (const { timer } of waiting) clearTimeout(timer);
    for (const connection of open) connection.destroy();
  };
  try {
    await listen(dialled, socket);
    await listen(four, port, "127.0.0.1");
    // A machine without IPv6 has no ::1 to answer on.
    await listen(six, port, "::1").catch((error) => { if (!["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)) throw error; });
  } catch (error) {
    stop();
    throw error;
  }
  previewSockets.set(port, socket);
  return stop;
}

/**
 * Inside the walls, as the subject: carries its model port to the model's socket and the runner's questions to its preview port. Without
 * a preview it ends with the command. With one it stays, since a page may outlive the command, until the runner stops asking.
 */
function relay([port, previewPort, command]) {
  net.createServer((asked) => join(asked, net.connect(`${inside}/model`))).listen(Number(port), "127.0.0.1");
  if (!fs.existsSync(`${inside}/preview`)) {
    setInterval(() => {
      try { process.kill(Number(command), 0); } catch { process.exit(0); }
    }, 100);
    return;
  }
  const dial = () => {
    const link = net.connect(`${inside}/preview`);
    const stop = () => process.exit(0);
    link.on("error", () => {});
    link.on("close", stop);
    link.once("data", (first) => {
      link.off("close", stop);
      dial();
      const page = net.connect(Number(previewPort), first[0] === 0x36 ? "::1" : "127.0.0.1");
      if (first.length > 1) page.write(first.subarray(1));
      join(link, page);
    });
  };
  for (let left = 8; left > 0; left -= 1) dial();
}

if (require.main === module) relay(process.argv.slice(2));

module.exports = { confined, modelSocketPath, modelSockets, servePreview, sharedFolder, unavailable };
