import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { deriveSteps } from "../../../plugins/desk/mcp/src/desk/step-delivery.js";
import { readSteps } from "../../../plugins/desk/mcp/src/desk/steps.js";
import { outcomeState, recordFromLines } from "../../../plugins/desk/mcp/src/factory/outcome.js";
import { doctorRuntime } from "../../../plugins/desk/mcp/src/tools/doctor.js";
import { rankedCards } from "../../../plugins/desk/mcp/src/tools/ready.js";
import { desk_search } from "../../../plugins/desk/mcp/src/tools/search.js";
import { findCard } from "../../../plugins/desk/mcp/src/tools/task-card-file.js";
import { linkTargets } from "../../../plugins/desk/mcp/src/util/archive-links.js";
import { parseMarkdownText, readMarkdown } from "../../../plugins/desk/mcp/src/util/fm.js";
import { BIG, edit, git, service } from "./github.js";

const card = "---\nschema_version: 1\ntitle: Mend the fence\nstatus: done\ntrack: garden\ncreated: '2026-12-03T12:00:00Z'\nupdated: '2026-12-04T12:00:00Z'\n---\n\nCedarpost work finished. [Plan](../../_shared/plan.md#east) and [log](log.md).\n";
const track = "---\nschema_version: 1\nstatus: active\nscope: Outdoor work; not the house\n---\n\n## Tasks\n\n| Slug | State | Details |\n| --- | --- | --- |\n";
const files = {
  "garden/track.md": track + "| `mend-fence` | done | [log](mend-fence/log.md) [Photo][photo] `./mend-fence/measure` `./_notes/supplies.md` |\n\n[photo]: mend-fence/images/photo.bin\n\nRead `mend-fence/log.md`.\n",
  "garden/_notes/supplies.md": "# Supplies\n\n[Measurements](../mend-fence/measure)\n",
  "repairs/track.md": track,
  "repairs/_notes/list.md": "# Repairs\n",
  "garden/mend-fence/task.md": card,
  "garden/mend-fence/log.md": "# Work log\n\nUsed cedar.\n",
  "garden/mend-fence/images/photo.bin": Buffer.from([0, 255, 128, 7]),
  "garden/mend-fence/measure": "#!/bin/sh\n",
  "_shared/plan.md": "# Plan\n\n[Job](../garden/mend-fence/task.md) and `garden/mend-fence/log.md`.\n",
  "_shared/job.json": '{"source":"garden/mend-fence/task.md"}\n',
};
const original = "garden/mend-fence/task.md";

async function whole(t, id, options, seed = files) {
  const name = `sam/${id}`;
  const repository = service.github.make(name, options);
  edit(t, repository, (copy) => {
    for (const [path, text] of Object.entries(seed)) {
      mkdirSync(dirname(join(copy, path)), { recursive: true });
      writeFileSync(join(copy, path), text);
    }
    git(copy, "add", ".");
    git(copy, "update-index", "--chmod=+x", "garden/mend-fence/measure");
    git(copy, "commit", "-qm", "Work in the garden");
  });
  const key = randomBytes(24).toString("base64url");
  const github = { installation: repository.installation, id: repository.id, name };
  await service.rows(`INSERT INTO accounts (id, ours, created, last, name, github) VALUES ('${id}', 1, '2026-12-24', '2026-12-24', 'Sam', '${JSON.stringify(github)}'); INSERT INTO links VALUES ('${createHash("sha256").update(key).digest("hex")}', '${id}', '')`);
  const call = async (name, args) => {
    const response = await fetch(`${service.url}/mcp/${key}`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result } = await response.json();
    const text = result.content[0].text;
    return { text, error: result.isError, note: /^note: (.+)$/m.exec(text)?.[1], version: /^version: (.+)$/m.exec(text)?.[1] };
  };
  const search = (note) => call("desk_search", { note });
  const save = (change) => call("desk_save", change);
  const main = (...args) => git(repository.at, ...args);
  const show = (path) => main("show", `main:${path}`);
  const { version } = await search(original);
  assert.ok(version);
  return { repository, main, show, search, save, start: { note: original, version } };
}

function clone(t, repository) {
  const deskRoot = mkdtempSync(join(tmpdir(), "desk-reader-"));
  t.after(() => rmSync(deskRoot, { recursive: true, force: true }));
  git(deskRoot, "clone", "-q", repository.at, ".");
  return deskRoot;
}

test("one guarded push moves the folder, track row and links; the plugin finds one healthy task after every step", async (t) => {
  const { repository, main, show, search, save, start } = await whole(t, "moves");
  let current = start;
  for (const [change, folder, verb] of [
    [{ archive: true }, "garden/_archive/mend-fence", "Archived"],
    [{ archive: false }, "garden/mend-fence", "Restored"],
    [{ folder: "repairs" }, "repairs/mend-fence", "Moved to repairs"],
    [{ archive: true }, "repairs/_archive/mend-fence", "Archived"],
    [{ folder: "garden" }, "garden/_archive/mend-fence", "Moved to garden"],
  ]) {
    const before = main("rev-parse", "main");
    const pushes = service.github.state.pushes;
    const request = { ...current, ...change };
    const { text, error, note, version } = await save(request);
    assert.equal(error, false, text);
    assert.ok(text.startsWith(verb), text);
    assert.match(text, /Still done/);
    assert.equal(note, `${folder}/task.md`);
    assert.equal((await search(note)).version, version);
    assert.ok((await search(current.note)).error);
    assert.match((await save(request)).text, /^Already there/);
    assert.equal(service.github.state.pushes, pushes + 1);
    assert.equal(main("rev-parse", "main~2"), before);
    assert.deepEqual(main("ls-tree", "-r", "--name-only", "main").split("\n").filter((p) => p.includes("/mend-fence/")), ["images/photo.bin", "log.md", "measure", "task.md"].map((p) => `${folder}/${p}`));
    assert.match(main("ls-tree", "main", `${folder}/measure`), /^100755/);
    assert.equal(main("rev-parse", `main:${folder}/images/photo.bin`), main("rev-parse", `${before}:${dirname(current.note)}/images/photo.bin`));
    for (const file of ["task.md", "log.md"]) assert.match(main("log", "--follow", "--format=%s", "main", "--", `${folder}/${file}`), /Work in the garden/);
    const [track] = folder.split("/");
    const archived = folder.includes("_archive");
    assert.ok(show(note).includes(`[Plan](${"../".repeat(archived ? 3 : 2)}_shared/plan.md#east) and [log](log.md)`));
    assert.ok(show("_shared/plan.md").includes(`[Job](../${note}) and \`${folder}/log.md\``));
    assert.ok(show("garden/_notes/supplies.md").includes(`[Measurements](${track === "garden" ? "../" + folder.slice(7) : "../../" + folder}/measure)`));
    assert.equal(JSON.parse(show("_shared/job.json")).source, note);
    assert.ok(show(`${track}/track.md`).includes(`[log](${folder.slice(track.length + 1)}/log.md)`));
    assert.ok(show(`${track}/track.md`).includes(`${folder.slice(track.length + 1)}/measure\``));
    assert.ok(show(`${track}/track.md`).includes(track === "garden" ? "`_notes/supplies.md`" : "`../garden/_notes/supplies.md`") || (track === "garden" && show("garden/track.md").includes("`./_notes/supplies.md`")));
    assert.ok(show("garden/track.md").includes(`Read \`${track === "garden" ? folder.slice(7) : "../" + folder}/log.md\``));
    const targets = linkTargets(show(`${track}/track.md`), `${track}/track.md`);
    assert.ok([...targets.values()].includes(`${folder}/images/photo.bin`));
    assert.doesNotMatch(show(`${track === "garden" ? "repairs" : "garden"}/track.md`), /^\| `mend-fence` \|/m);
    assert.match(show(note), new RegExp(`^track: "?${track}"?$`, "m"));
    assert.match(show(note), /^status: done$/m);
    const deskRoot = clone(t, repository);
    const env = { HOME: deskRoot };
    const found = await findCard({ deskRoot, track, slug: "mend-fence" });
    assert.equal(found.archived, archived);
    for (const scope of ["active", "archived"]) {
      const { results } = await desk_search({ deskRoot, env, input: { query: "cedarpost", scope } });
      assert.deepEqual(results.map((r) => r.path), (scope === "archived") === archived ? [note] : []);
    }
    const health = doctorRuntime({ deskRoot, env });
    assert.deepEqual(health.organization, [], health.summary);
    assert.deepEqual(health.remediation, []);
    current = { note, version };
  }
});

test("older cards and Windows cards finish without losing metadata, proof or unrelated links", async (t) => {
  for (const [id, schema, eol] of [["legacy", "", "\n"], ["zero", "schema_version: 0\n", "\r\n"], ["current", "schema_version: 1\n", "\r\n"]]) {
    const returned = id === "current" ? "flow:\n  deliveries: 1\n  reached: processing\nsignoff: {state: refused}\nreturns: ['Earlier refusal']\n" : id === "zero" ? "signoff: # awaiting delivery\nflow: # original\n" : "";
    const text = card.replace("schema_version: 1\n", `# My task\n${schema}${returned}live_readers: []\nevidence:\n  kind: non_code\n  ref: >-\n    garden/mend-fence/log.md\n  also: garden/mend-fence/measure\n  screenshot: garden/mend-fence/images/photo.bin\n`).replace("status: done", "status: processing # still working").replace("\n---\n\n", "\nartifacts:\n  - _shared/plan.md\n  - https://example.org/proof\n  - >-\n    garden/mend-fence/log.md\n---\n\n").replaceAll("\n", eol);
    const { show, start, save } = await whole(t, id, {}, { ...files, [original]: text, "garden/track.md": files["garden/track.md"].replace("| done |", "| processing |") });
    let current = start;
    for (const change of [{ archive: true, status: "done" }, { archive: false }, { folder: "repairs" }]) {
      const { note, version, text: reply, error } = await save({ ...current, ...change });
      assert.equal(error, false, reply);
      const raw = show(note);
      assert.ok(raw.includes(`# My task${eol}`));
      const { data, content } = parseMarkdownText(raw, note);
      assert.deepEqual([data.title, data.status, data.track, data.created], ["Mend the fence", "done", note.split("/")[0], "2026-12-03T12:00:00Z"]);
      assert.match(content, /Cedarpost work finished/);
      assert.match(show(`${data.track}/track.md`), /\| done \|/);
      assert.equal(data.evidence.ref, `${dirname(note)}/log.md`);
      assert.equal(data.evidence.also, `${dirname(note)}/measure`);
      assert.equal(data.evidence.screenshot, `${dirname(note)}/images/photo.bin`);
      assert.deepEqual(data.artifacts, ["_shared/plan.md", "https://example.org/proof", `${dirname(note)}/log.md`]);
      assert.equal(outcomeState(data, data.status), "delivered_unsigned");
      assert.equal(data.flow.deliveries, id === "current" ? 2 : 1);
      const record = recordFromLines(raw.split(/\r?\n/).slice(1, -1));
      assert.equal(record.signoff.state, "delivered_unsigned");
      assert.equal(record.flow.deliveries, data.flow.deliveries);
      assert.equal(record.flow.delivered_at, data.flow.delivered_at);
      if (id === "current") assert.deepEqual(data.returns, ["Earlier refusal"]);
      current = { note, version };
    }
  }
});

test("the plugin still follows dependencies and delegated steps when either end moves", async (t) => {
  const open = card.replace("status: done", "status: processing");
  const parent = open.replace("track: garden", "track: garden\ndepends_on: [mend-fence]\nblocked_by: {track: garden, slug: mend-fence}\npredecessor: {track: garden, slug: mend-fence}") + "\n  ## Steps\n\n| Step | Depends on | Repo | State | Evidence |\n|---|---|---|---|---|\n| fence | - | - | pending | task:garden/mend-fence |\n";
  const { repository, search, save, start } = await whole(t, "steps", {}, {
    ...files, [original]: open.replace("track: garden", "track: garden\ndepends_on: [get-wood]"),
    "garden/get-wood/task.md": open, "garden/paint/task.md": parent,
    "_archive/garden/_archive/paint/task.md": parent, "_archive/garden/other/task.md": parent,
    "réparations/track.md": track,
  });
  assert.match((await save({ ...start, folder: "réparations" })).text, /delegated step/);
  const changeTrack = async (note, folder) => {
    const { version } = await search(note);
    const moved = await save({ note, version, folder });
    assert.equal(moved.error, false, moved.text);
    return moved.note;
  };
  let child = start.note;
  let owner = "garden/paint/task.md";
  for (const step of ["initial", "move child", "move parent", "finish"]) {
    if (step === "move child") child = await changeTrack(child, "repairs");
    if (step === "move parent") owner = await changeTrack(owner, "repairs");
    if (step === "finish") {
      const { version } = await search(child);
      const done = await save({ note: child, version, archive: true, status: "done" });
      assert.equal(done.error, false, done.text);
    }
    const deskRoot = clone(t, repository);
    const env = { HOME: deskRoot };
    const { cards } = await rankedCards(deskRoot, { env });
    const waits = (slug) => cards.find((c) => c.slug === slug).waits_on;
    assert.deepEqual(waits("paint"), step === "finish" ? [] : [dirname(child)]);
    if (step !== "finish") assert.deepEqual(waits("mend-fence"), ["garden/get-wood"]);
    const { data, content } = await readMarkdown(join(deskRoot, owner));
    assert.equal(data.predecessor.track, child.split("/")[0]);
    for (const path of ["_archive/garden/_archive/paint/task.md", "_archive/garden/other/task.md"]) {
      const old = await readMarkdown(join(deskRoot, path));
      assert.equal(old.data.predecessor.track, data.predecessor.track);
      assert.equal(readSteps(old.content).rows[0].evidence, `task:${dirname(child)}`);
    }
    const result = await deriveSteps(readSteps(content).rows, { env, cardStatus: async (track, slug) => {
      const found = await findCard({ deskRoot, track, slug });
      return found && (await readMarkdown(found.file)).data.status;
    } });
    assert.equal(result.changes.get("fence")?.state, step === "finish" ? "delivered" : "in progress");
  }
});

test("declared or unreadable live readers keep the old task available", async (t) => {
  const { save, search, main, start } = await whole(t, "readers", {}, {
    ...files, [original]: card.replace("track: garden", "track: garden\nlive_readers: [importer]"),
    "garden/other/task.md": card.replace("track: garden", "track: garden\nlive_readers: bad"),
    "garden/inherited/task.md": card.replace("track: garden", "track: garden\n<<: {live_readers: [importer]}"),
    "garden/tagged/task.md": card.replace("track: garden", "track: garden\n!!merge <<: {live_readers: [importer]}"),
  });
  const other = await search("garden/other/task.md");
  for (const slug of ["inherited", "tagged"]) {
    const inherited = await search(`garden/${slug}/task.md`);
    assert.ok((await save({ note: inherited.note, version: inherited.version, archive: true })).error);
  }
  for (const { note, version } of [start, other]) {
    for (const change of [{ archive: true }, { folder: "repairs" }]) assert.match((await save({ note, version, ...change })).text, /live_readers/);
  }
  assert.equal(main("rev-list", "--count", "main"), "1");
});

test("a concurrent GitHub log, link and attachment survive a push race on a partly held desk", async (t) => {
  const { repository, main, show, start, save } = await whole(t, "race", BIG);
  service.github.state.meanwhile.push(() => edit(t, repository, (copy) => {
    appendFileSync(join(copy, "garden/mend-fence/log.md"), "From the laptop.\n");
    appendFileSync(join(copy, "_shared/plan.md"), "[New link](../garden/mend-fence/log.md)\n");
    writeFileSync(join(copy, "garden/mend-fence/price.txt"), "12");
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "Laptop");
  }));
  const moved = await save({ ...start, folder: "repairs" });
  assert.equal(moved.error, false, moved.text);
  assert.match(show("repairs/mend-fence/log.md"), /Used cedar.\nFrom the laptop/);
  assert.match(show("_shared/plan.md"), /New link\]\(\.\.\/repairs\/mend-fence\/log.md\)/);
  assert.equal(show("repairs/mend-fence/price.txt"), "12");
  assert.equal(main("ls-tree", "main", "garden/mend-fence"), "");
  assert.equal(main("log", "-1", "--format=%s", "main~2"), "Laptop");
});

test("even one-link logs keep their Git history, and symlinks still open the intended files", async (t) => {
  const { repository, main, start, save } = await whole(t, "short", {}, { ...files, "garden/mend-fence/log.md": "[plan](../../_shared/plan.md)\n" });
  edit(t, repository, (copy) => {
    symlinkSync("../garden/mend-fence/log.md", join(copy, "_shared/latest.md"));
    symlinkSync("../garden", join(copy, "_shared/alias"));
    symlinkSync("alias/mend-fence/log.md", join(copy, "_shared/through-alias"));
    symlinkSync("../garden/mend-fence", join(copy, "_shared/job"));
    symlinkSync("job/../_notes/supplies.md", join(copy, "_shared/supplies"));
    symlinkSync("../../_shared/alias", join(copy, "garden/mend-fence/garden"));
    symlinkSync("garden/../_shared/plan.md", join(copy, "garden/mend-fence/chained"));
    symlinkSync("../../_shared/plan.md", join(copy, "garden/mend-fence/plan"));
    symlinkSync("log.md", join(copy, "garden/mend-fence/latest"));
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "Links");
  });
  const archived = await save({ ...start, archive: true });
  assert.equal(archived.error, false, archived.text);
  const folder = dirname(archived.note);
  assert.match(main("log", "--follow", "--format=%s", "main", "--", `${folder}/log.md`), /Work in the garden/);
  const root = clone(t, repository);
  assert.equal(realpathSync(join(root, "_shared/supplies")), join(root, "garden/_notes/supplies.md"));
  for (const ref of ["_shared/latest.md", "_shared/through-alias", `${folder}/latest`]) assert.equal(realpathSync(join(root, ref)), join(root, folder, "log.md"));
  for (const ref of ["plan", "chained"]) assert.equal(realpathSync(join(root, folder, ref)), join(root, "_shared/plan.md"));
});

test("a hosted task in a numeric track can move, but a replacement in one GitHub commit isn't ours", async (t) => {
  const { repository, save } = await whole(t, "numeric", {}, { ...files, "2026/track.md": track, "007/track.md": track, "9007199254740993/track.md": track });
  for (const folder of ["007", "9007199254740993"]) {
    let current = await save({ title: `Job ${folder}`, text: `Work ${folder}`, folder, status: "done" });
    for (const change of [{ archive: true }, { archive: false }, { folder: "repairs" }]) {
      current = await save({ note: current.note, version: current.version, ...change });
      assert.equal(current.error, false, current.text);
      const { data } = parseMarkdownText(git(repository.at, "show", `main:${current.note}`), current.note);
      assert.equal(data.track, change.folder ?? folder);
    }
  }
  const { note, version } = await save({ title: "Gate", text: "Paint.", folder: "2026", status: "done" });
  const request = { note, version, archive: true };
  const archived = await save(request);
  assert.equal(archived.error, false, archived.text);
  edit(t, repository, (copy) => {
    writeFileSync(join(copy, archived.note), card.replace("track: garden", "track: '2026'"));
    git(copy, "commit", "-qam", "Different task");
  });
  assert.ok((await save(request)).error);
});

test("a retry confirms an edited card but never a replacement at the same name", async (t) => {
  const { start, save, search } = await whole(t, "replacement", {}, { ...files, "build/track.md": track });
  const request = { ...start, folder: "repairs" };
  const moved = await save(request);
  const edited = await save({ note: moved.note, add: "Paint it." });
  assert.equal((await save(request)).version, edited.version);
  const onward = await save({ note: moved.note, version: edited.version, folder: "build" });
  assert.equal(onward.error, false, onward.text);
  assert.equal((await save({ title: "Mend fence", text: "Other work.", folder: "repairs", status: "open" })).note, moved.note);
  assert.ok((await save(request)).error);
  assert.match((await search(onward.note)).text, /Paint it/);
});

test("a waiting save goes with the task, and a new task with the same title leaves room to restore", async (t) => {
  const { main, show, start, save } = await whole(t, "waiting");
  service.github.state.down = true;
  assert.ok((await save({ note: "garden/mend-fence/log.md", add: "Still here." })).error);
  const request = { ...start, archive: true };
  assert.match((await save(request)).text, /same inputs/);
  assert.equal(main("rev-list", "--count", "main"), "1");
  service.github.state.down = false;
  const archived = await save(request);
  assert.equal(archived.error, false, archived.text);
  assert.match(show("garden/_archive/mend-fence/log.md"), /Still here/);
  const next = await save({ title: "Mend fence", text: "A second job.", status: "open", folder: "garden" });
  assert.equal(next.note, "garden/mend-fence-2/task.md");
  assert.equal((await save({ note: archived.note, version: archived.version, archive: false })).note, original);
});

test("a changed card, a destination taken during the push and ambiguous requests never overwrite anything", async (t) => {
  const { repository, main, show, search, start, save } = await whole(t, "clash");
  for (const change of [{ archive: true, forget: true }, { archive: false, folder: "repairs" }, { folder: "../garden" }, { folder: "unknown" }, { archive: true, note: "_shared/plan.md" }]) {
    assert.ok((await save({ ...start, ...change })).error);
  }
  const race = (path, text) => service.github.state.meanwhile.push(() => edit(t, repository, (copy) => {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    writeFileSync(join(copy, path), text);
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "Concurrent change");
  }));
  race(original, card + "New plan.\n");
  assert.match((await save({ ...start, archive: true })).text, /task changed.*\n.*New plan/s);
  const { version } = await search(original);
  race("repairs/mend-fence/new.txt", "Other work");
  assert.match((await save({ ...start, version, folder: "repairs" })).text, /name is taken/);
  assert.equal(show("repairs/mend-fence/new.txt"), "Other work");
  assert.match(show(original), /New plan/);
  assert.equal(main("rev-list", "--count", "main"), "3");
});

for (const when of ["before", "after"]) for (const job of ["archive", "reassign"]) test(`a restart ${when} GitHub accepts ${job} needs only the same call`, { timeout: 90_000 }, async (t) => {
  const { main, show, search, start, save } = await whole(t, `stop-${when}-${job}`, {}, { ...files, [original]: card.replace("status: done", "status: processing"), "garden/other/task.md": card });
  assert.match((await save({ ...start, archive: true })).text, /isn't finished/);
  let request = { ...start, status: "done", archive: true };
  if (job === "reassign") {
    const { note, version } = await save(request);
    request = { note, version, folder: "repairs" };
  }
  const { github } = service;
  const { answer } = github;
  const stop = Promise.withResolvers();
  const paused = Promise.withResolvers();
  if (when === "before") github.answer = (req, url, ...rest) => {
    if (url.pathname.endsWith("/git-receive-pack")) return stop.resolve();
    return answer(req, url, ...rest);
  };
  else github.state.pushed = () => { stop.resolve(); return paused.promise; };
  const lost = save(request).catch(() => null);
  await Promise.race([stop.promise, lost.then((result) => assert.fail(result?.text ?? "Move stopped before the push"))]);
  await service.stop();
  paused.resolve();
  github.answer = answer;
  delete github.state.pushed;
  await lost;
  const initial = job === "archive" ? 1 : 3;
  assert.equal(Number(main("rev-list", "--count", "main")), initial + (when === "before" ? 0 : 2));
  github.state.down = true;
  await service.start();
  assert.ok((await save({ title: "Offline", folder: "garden/_notes", text: "Remember the paint." })).error);
  assert.match((await search("garden/_notes/offline.md")).text, /Remember the paint/);
  if (job === "reassign") {
    assert.ok((await save({ title: "Mend fence", text: "New work.", folder: "repairs", status: "open" })).error);
    assert.match((await search("repairs/mend-fence-2/task.md")).text, /New work/);
  }
  await service.stop();
  github.state.down = false;
  await service.start();
  const other = await search("garden/other/task.md");
  const separate = await save({ note: other.note, version: other.version, folder: "repairs" });
  assert.equal(separate.error, false, separate.text);
  const done = await save(request);
  assert.equal(done.error, false, done.text);
  assert.match(done.text, when === "after" ? /Already there/ : job === "archive" ? /Marked done/ : /Moved to repairs/);
  assert.equal(done.note, `${job === "archive" ? "garden" : "repairs"}/_archive/mend-fence/task.md`);
  assert.match((await search(done.note)).text, /^status: done$/m);
  assert.equal(main("ls-tree", "main", "garden/mend-fence"), "");
  assert.match(show("garden/_notes/offline.md"), /Remember the paint/);
  assert.equal(main("rev-list", "--count", "main"), job === "archive" ? "6" : "9");
  if (job === "reassign") {
    assert.match(show("repairs/mend-fence-2/task.md"), /New work/);
    assert.equal((await save({ note: done.note, version: done.version, archive: false })).note, "repairs/mend-fence/task.md");
  }
});
