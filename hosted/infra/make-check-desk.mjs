#!/usr/bin/env node
// Prints a made-up desk, as big and as busy as a real one, for `git fast-import`: the desk save-check.mjs saves to. Hosted Desk's slow and
// failed starts and saves came from a desk's size, so a small one would have passed.
//
//   git init --bare -b main desk.git && node hosted/infra/make-check-desk.mjs | git -C desk.git fast-import && git -C desk.git push <url> main
//
// Arimendelow/desk on 2026-12-24, counted: 60,800 files, 4,900 of them Markdown (57 MB), 45 tracks, 192 live tasks, 457 archived ones, 28,800
// commits. Most evidence files are a few bytes each here. The films weigh 3.9 GB together, of the 8 GB hosted Desk leaves out of its clone:
// a save that downloads what was left out is one that never finishes. GitHub refuses 2 GB in one push, so push the last commits a few at a time.
//
// ax: read-only; it only prints.
import { randomBytes } from "node:crypto";

if (process.stdout.isTTY) {
  const code = "needs-a-pipe";
  console.error(`${code}: this prints some 4 GB for git fast-import; pipe it there`);
  process.exit(1);
}

const TRACKS = 45;
const LIVE = 192;
const ARCHIVED = 457;
const NOTES = 4_200;
const EVIDENCE = 55_900;
const COMMITS = 28_800;
const FILMS = 390;
const WORDS = "amber birch cedar delta ember fable garnet harbor island juniper kettle lantern meadow nectar orchard pebble quartz river saffron timber umber violet willow yarrow zephyr".split(" ");

let seed = 1;
const random = (below) => (seed = (seed * 48271) % 2147483647) % below;
const words = (bytes) => {
  let text = "";
  while (text.length < bytes) text += `${WORDS[random(WORDS.length)]}${random(9999)} `;
  return text.trim();
};
const paragraphs = (bytes) => Array.from({ length: Math.ceil(bytes / 600) }, () => words(600)).join("\n\n");
const write = (text) => new Promise((resolve) => (process.stdout.write(text) ? resolve() : process.stdout.once("drain", resolve)));

const at = (n) => 1_760_000_000 + n * 900;
const day = (n) => new Date(at(n) * 1000).toISOString();
const commit = (n, message) => `commit refs/heads/main\ncommitter Hosted Desk check <hosted-desk-check@users.noreply.github.com> ${at(n)} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`;
const file = (path, text) => `M 100644 inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`;
const front = (title, status, extra = "") => `---\nschema_version: 1\ntitle: ${title}\nstatus: ${status}\ncreated: '${day(0)}'\nupdated: '${day(1)}'\n${extra}---\n\n`;
const card = (track, task, status) => `${front(`Made-up ${task}`, status, `track: ${track}\n`)}**Next step:** ${words(80)}\n\n## Progress log\n\n${paragraphs(11_000)}\n`;

const track = (n) => `track-${n % TRACKS}`;
const live = Array.from({ length: LIVE }, (_, n) => ({ track: track(n), task: `task-${n}`, dir: `${track(n)}/task-${n}` }));
const archived = Array.from({ length: ARCHIVED }, (_, n) => ({ track: track(n), task: `old-task-${n}`, dir: `${track(n)}/_archive/old-task-${n}` }));
const all = [...live, ...archived];

await write(commit(0, "A made-up desk"));
await write(file("AGENTS.md", `# Desk Instructions\n\nThis desk is made up. Hosted Desk's own check (hosted/infra/save-check.mjs in ourostack/desk) saves to it. Nobody works here.\n\n${paragraphs(5_000)}\n`));
await write(file("LESSONS.md", `# Lessons\n\n${paragraphs(40_000)}\n`));
await write(file("_meta/desk.json", "{}\n"));
await write(file("checks/track.md", `${front("checks", "active", "scope: Where Hosted Desk's own check saves.\n")}## Tasks\n\n| Slug | State |\n|------|-------|\n| \`save-check\` | processing |\n`));
await write(file("checks/save-check/task.md", `${front("Hosted Desk's own check saves here", "processing", "track: checks\n")}**Next step:** None. The check rewrites the sections below.\n`));
for (let n = 0; n < TRACKS; n++) {
  const rows = all.filter((item) => item.track === `track-${n}`).map((item) => `| \`${item.task}\` | ${item.dir.includes("_archive") ? "archived" : "processing"} |`);
  await write(file(`track-${n}/track.md`, `${front(`track-${n}`, "active", `scope: ${words(60)}\n`)}## Tasks\n\n| Slug | State |\n|------|-------|\n${rows.join("\n")}\n`));
}
for (const { track: name, task, dir } of all) await write(file(`${dir}/task.md`, card(name, task, dir.includes("_archive") ? "done" : "processing")));
for (let n = 0; n < NOTES; n++) await write(file(`${all[n % all.length].dir}/_iterations/pass-${n}/notes-${n}.md`, `# Notes ${n}\n\n${paragraphs(11_000)}\n`));
const kinds = ["png", "json", "txt", "log", "jpg", "html"];
for (let n = 0; n < EVIDENCE; n++) await write(file(`${all[n % all.length].dir}/_iterations/pass-${n % NOTES}/evidence/run-${n % 40}/shot-${n}.${kinds[n % kinds.length]}`, `made up ${n}\n`));
for (let n = 1; n < COMMITS; n++) await write(commit(n, `task_update: ${live[n % LIVE].dir}`) + file(`${live[n % LIVE].dir}/log.md`, `# Log\n\n- ${day(n)}: ${words(300)}\n`));
for (let n = 0; n < FILMS; n++) {
  if (n % 30 === 0) await write(commit(COMMITS + n / 30, `Made-up films ${n / 30}`));
  await write(`M 100644 inline track-${n % TRACKS}/films/film-${n}.mp4\ndata 10000000\n`);
  await write(randomBytes(10_000_000));
  await write("\n");
}
