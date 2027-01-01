import { posix } from "node:path";
import { setTaskState } from "../../../plugins/desk/mcp/src/tools/track-row.js";
import { rewriteForMove } from "../../../plugins/desk/mcp/src/util/archive-links.js";
import { rewriteCitations } from "../../../plugins/desk/mcp/src/util/citations.js";
import { extractMarkdownLinks } from "../../../plugins/desk/mcp/src/util/markdown-links.cjs";
import { cardLinks } from "./task-links.js";

const regular = (entry) => /^100(644|755)$/.test(entry?.mode);
const blocked = (why) => ({ state: "blocked", why });
const check = (path) => blocked(`Desk couldn't safely update ${path}. Check it with the Desk plugin on a computer, then call desk_save again.`);

// Unlike Markdown destinations, Git symlinks and track-relative file names use literal path segments.
function relative(ref, path, next, from, to, aliases) {
  if (posix.isAbsolute(ref)) return ref;
  let target = posix.dirname(path);
  const parts = ref.split("/");
  // Resolve a directory link before interpreting a following "..", as a checkout does.
  let hops = 0;
  while (parts.length) {
    const part = parts.shift();
    target = posix.join(target, part);
    if (parts.length && aliases?.has(target)) {
      const link = aliases.get(target);
      if (++hops > 40 || posix.isAbsolute(link)) return null;
      target = posix.dirname(target);
      parts.unshift(...link.split("/"));
    }
  }
  const moved = target === from || target.startsWith(`${from}/`) ? to + target.slice(from.length) : target;
  if (!hops && target === moved && path === next) return ref;
  if (moved === ".." || moved.startsWith("../")) return null;
  const dest = posix.relative(posix.dirname(next), moved) || ".";
  return ref.startsWith("./") && !dest.startsWith(".") ? `./${dest}` : dest;
}

// A track's optional Tasks table. Keep the whole row, including any extra columns.
function table(text, slug) {
  const lines = text.split(/(?<=\n)/);
  let fenced = false;
  for (const [i, line] of lines.entries()) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !/^\s*\|\s*Slug\s*\|\s*State\s*\|/i.test(line) || !/^\s*\|[-:| \t]+\|\s*$/.test(lines[i + 1])) continue;
    let end = i + 2;
    let row;
    while (lines[end]?.trimStart().startsWith("|")) {
      if (lines[end].split("|")[1].trim().replace(/^`|`$/g, "") === slug) row = end;
      end++;
    }
    return { lines, row, end, header: lines.slice(i, i + 2).join("") };
  }
}

function transferRow(texts, source, target, slug) {
  const before = table(texts.get(source), slug);
  if (before?.row === undefined) return true;
  const after = table(texts.get(target), slug);
  if (after?.row !== undefined) return false;
  const start = before.lines.slice(0, before.row).join("").length;
  let [line] = before.lines.splice(before.row, 1);
  const end = start + line.length;
  // A reference definition belongs to its original file, not the new dashboard.
  const links = extractMarkdownLinks(texts.get(source)).links;
  const uses = links.filter((link) => link.form === "definition").flatMap((link) => link.uses.map((use) => ({ ...use, link })));
  for (const use of uses.sort((a, b) => b.start - a.start)) {
    if (use.start < start || use.end > end) continue;
    const label = line.slice(use.start - start, use.end - start).replace(/\]\[[^\]]*\]$/, "]");
    const href = use.link.angle ? `<${use.link.raw}>` : use.link.raw;
    line = line.slice(0, use.start - start) + `${label}(${href})` + line.slice(use.end - start);
  }
  // Its links already point at the new task, but are still relative to the old track.
  const row = rewriteForMove({ text: line, filePath: target, sourcePrefix: source, destinationPrefix: target, mentions: false });
  if (row.unresolved.length) return false;
  row.text = row.text.replace(/`(\.{1,2}\/[^`\s]+)`/g, (span, ref) => `\`${relative(ref, source, target, source, target) ?? ref}\``);
  texts.set(source, before.lines.join(""));
  const text = texts.get(target);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const above = after ? after.lines.slice(0, after.end).join("") : `${text}${eol}${eol}## Tasks${eol}${eol}${before.header}`;
  texts.set(target, above + (above.endsWith("\n") ? "" : eol) + row.text.trimEnd() + eol + (after?.lines.slice(after.end).join("") ?? ""));
  return true;
}

/** Plan against just one revision. Only edited texts are copied; everything else moves with the Git tree. */
export async function taskMove({ note, archive, folder, status, version }, { entries, tracks, read, records, last }) {
  const match = /^([^_./][^/]*)\/(_archive\/)?([^_./][^/]*)\/task\.md$/.exec(note);
  if (!match || match[1] === "notes") return blocked("Only a task card can move. Call desk_search and use its task.md name and version.");
  const [, track, archived, slug] = match;
  const dest = folder ?? track;
  const putAway = archive ?? Boolean(archived);
  const from = note.slice(0, -"/task.md".length);
  const to = `${dest}/${putAway ? "_archive/" : ""}${slug}`;
  const name = `${to}/task.md`;
  if (!entries.has(note)) {
    if (!entries.has(from) && regular(entries.get(name)) && await last(name)) return { state: "there", name };
    return blocked("The task isn't there now. Call desk_search to find its current name and version before trying again.");
  }
  if (!regular(entries.get(note))) return check(note);
  if (entries.get(note).oid.slice(0, 12) !== version) return { state: "stale" };
  if (folder && !tracks.includes(folder)) return { state: "trackless", tracks };
  if (name.length > 250) return blocked("The new card name would be too long for desk_search. Shorten the task name with the Desk plugin first.");
  const move = { from, to, track, dest, slug, archive, status };
  const card = cardLinks(read(note) ?? "", { ...move, own: track, moving: true });
  if (!card) return check(note);
  if (from === to) return { state: "there", name };
  if (card.why) return blocked(card.why);
  const other = `${dest}/${putAway ? "" : "_archive/"}${slug}`;
  const parent = entries.get(`${dest}/_archive`);
  if (entries.has(to) || (other !== from && entries.has(other)) || (putAway && parent && parent.type !== "tree")) {
    return blocked("That name is taken in the track or its archive. Call desk_search to check both tasks. Rename one with the Desk plugin before trying again.");
  }

  const source = `${track}/track.md`;
  const target = `${dest}/track.md`;
  const texts = new Map();
  const pointers = [];
  const known = new Set();
  for (const [path, entry] of entries) {
    const inside = path.startsWith(`${from}/`);
    if (inside || path === from) known.add(entry.oid);
    if (entry.type !== "blob") continue;
    if (entry.mode === "120000" && path !== source && path !== target) {
      pointers.push([path, entry.oid]);
      continue;
    }
    if (!regular(entry)) {
      if (inside || path === source || path === target) return check(path);
      continue;
    }
    if (/^(_shared|pages)\/.*\.json$/.test(path)) pointers.push([path, entry.oid]);
    if (!path.endsWith(".md")) continue;
    const text = read(path);
    if (text === undefined) return check(path);
    let content = path === note ? card.text : text;
    const own = /^(?:_archive\/)?([^_./][^/]*)\/(?:_archive\/)?[^/]+\/task\.md$/.exec(path)?.[1];
    if (own && path !== note && (text.includes(from) || (folder && text.includes(slug)))) {
      const linked = cardLinks(text, { ...move, own, moving: false });
      if (!linked) return check(path);
      if (linked.why) return blocked(linked.why);
      content = linked.text;
    }
    if (/^[^/]+\/track\.md$/.test(path)) {
      content = content.replace(/`([^`\s]+\/[^`\s]+)`/g, (_, ref) => `\`${relative(ref, path, path, from, to)}\``);
    }
    if (!inside && path !== source && path !== target && content === text && !text.includes("]") && !text.includes("`")) continue;
    const filePath = inside ? to + path.slice(from.length) : path;
    const next = rewriteForMove({ text: content, filePath, sourcePrefix: from, destinationPrefix: to });
    if (next.unresolved.length) return check(path);
    if (next.text !== text || path === source || path === target || path === note) texts.set(path, next.text);
  }
  if (folder && texts.has(source) && texts.has(target) && !transferRow(texts, source, target, slug)) return check(target);
  if (card.finished && texts.has(source)) texts.set(source, setTaskState(texts.get(source), slug, status) ?? texts.get(source));
  const edits = [];
  for (const [path, content] of texts) {
    const before = read(path);
    if (before !== content) edits.push({ path, before, content });
  }
  const aliases = new Map();
  for await (const [path, , before] of records(pointers)) {
    if (entries.get(path).mode === "120000") aliases.set(path, before);
    else {
      const { text, count } = rewriteCitations(before, from, to);
      if (count) edits.push({ path, before, content: text });
    }
  }
  for (const [path, before] of aliases) {
    const next = path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;
    const content = relative(before, path, next, from, to, aliases);
    if (content === null) return check(path);
    if (content !== before) edits.push({ path, before, content });
  }
  return { from, to, name, edits, known, finished: card.finished, status: card.status, created: card.created };
}
