import { isMap, isScalar, isSeq, parseDocument, visit } from "yaml";
import { LIFECYCLE_STATES, TERMINAL_STATES } from "../../../plugins/desk/mcp/src/desk/lifecycle.js";
import { move } from "../../../plugins/desk/mcp/src/factory/outcome.js";
import { scan } from "../../../plugins/desk/mcp/src/tools/task-body.js";

const items = (node) => isSeq(node) ? node.items : node ? [node] : [];
const header = /^(---\r?\n)([\s\S]*?\r?\n)(---[ \t]*(?:\r?\n|$))/;
export const created = (text) => parseDocument(header.exec(text)?.[2] ?? "").get("created");

// A delegated step names a task, not a path. Archiving it doesn't change its name.
function steps(body, before, after) {
  if (before === after || !body.includes(`task:${before}`)) return body;
  const { lines, fenced } = scan(body);
  let inSteps = false;
  return body.split(/(?<=\n)/).map((line, i) => {
    if (fenced[i]) return line;
    if (lines[i].trim() === "## Steps") inSteps = true;
    else if (/^## /.test(lines[i])) inSteps = false;
    if (!inSteps || !line.trimStart().startsWith("|")) return line;
    return line.replace(/\btask:([\w.-]+\/[\w.-]*[\w-])/g, (all, task) => task === before ? `task:${after}` : all);
  }).join("");
}

// Use the YAML reader's source ranges, not a re-serialization of the card. Keep comments, quoting of unrelated fields and CRLF.
export function cardLinks(text, { from, to, track, dest, slug, own, moving, archive, status }) {
  const top = header.exec(text);
  if (!top) return moving ? null : { text };
  const [, open, fields, close] = top;
  const doc = parseDocument(fields);
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents) || doc.contents.flow) return null;
  // A single source range can govern several fields in a card with aliases or inherited values.
  let indirect = false;
  visit(doc, { Alias() { indirect = true; }, Pair(_, pair) { if (pair.key?.source === "<<") indirect = true; } });
  if (indirect) return null;
  const edits = [];
  const put = (node, value) => {
    const [start, end] = node.range;
    // Block values own their final newline, unlike inline values.
    const eol = fields.slice(start, end).match(/\r?\n$/)?.[0] ?? "";
    edits.push({ start, end, value: (value === "done" ? value : JSON.stringify(value)) + eol });
  };
  const added = [];
  const was = doc.get("status");
  const finished = moving && status === "done" && !TERMINAL_STATES.includes(was);
  if (moving) {
    const declared = doc.get("track", true);
    if (!isScalar(declared) || (typeof declared.value === "string" ? declared.value : declared.source) !== track || !LIFECYCLE_STATES.includes(was)) return null;
    const readers = doc.get("live_readers", true);
    if (readers && (!isSeq(readers) || readers.items.length)) return { why: "A tool may still read this folder. Check live_readers with the Desk plugin before moving it." };
    if (archive && !TERMINAL_STATES.includes(was) && !finished) return { why: "This task isn't finished. Only if they say it's finished, call desk_save again with status done and archive true." };
    if (track !== dest || typeof declared.value !== "string") put(declared, dest);
    const at = new Date().toISOString().replace(/\.\d+/, "");
    if (finished) {
      put(doc.get("status", true), status);
      const flow = doc.get("flow", true);
      if (flow && !isMap(flow) && flow.value !== null) return null;
      const delivery = move({ flow: flow?.toJSON() }, { from: was, to: status, at });
      for (const field of ["flow", "signoff"]) {
        // The plugin's line-based delivery scan reads bare keys, including in flow mappings.
        const values = Object.entries(delivery[field]).map(([key, val]) => `${key}: ${JSON.stringify(val)}`);
        const line = `${field}: {${values.join(", ")}}`;
        const pair = doc.contents.items.find(({ key }) => key.value === field);
        if (!pair) added.push(line);
        else {
          const [start] = pair.key.range;
          const end = pair.value.range[1];
          const suffix = fields[end - 1] === "\n" ? open.slice(3) : fields[end] === "#" ? " " : "";
          edits.push({ start, end, value: line + suffix });
        }
      }
    }
    if ((finished || track !== dest) && isScalar(doc.get("updated", true))) put(doc.get("updated", true), at);
  }
  const proof = ["ref", "screenshot", "also"].flatMap((key) => items(doc.getIn(["evidence", key], true)));
  for (const node of [...proof, ...items(doc.get("artifacts", true))]) {
    if (!isScalar(node) || typeof node.value !== "string") continue;
    const path = node.value.replace(/^\.\//, "");
    if (path === from || path.startsWith(`${from}/`)) put(node, to + path.slice(from.length));
  }
  const before = `${track}/${slug}`;
  const after = `${dest}/${slug}`;
  if (track !== dest) for (const key of ["depends_on", "blocked_by", "predecessor"]) {
    for (const node of items(doc.get(key, true))) {
      if (isMap(node)) {
        if (node.get("track") === track && node.get("slug") === slug) put(node.get("track", true), dest);
      } else if (isScalar(node) && typeof node.value === "string") {
        const ref = node.value.trim();
        const short = ref.replace(/^task:/, "");
        const absolute = short.includes("/") ? short : `${own}/${short}`;
        // A short name on the moving card would otherwise resolve in its new track.
        if (absolute === before || (moving && short !== absolute)) put(node, (ref.startsWith("task:") ? "task:" : "") + (absolute === before ? after : absolute));
      }
    }
  }
  let next = fields;
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, start) + value + next.slice(end);
  for (const field of added) next += field + open.slice(3);
  const body = text.slice(top[0].length);
  const linked = steps(body, before, after);
  if (linked !== body && !/^[a-z0-9][a-z0-9._-]*$/i.test(dest)) return { why: "The Desk plugin couldn't follow a delegated step in that track. Call desk_save with a track whose name uses plain letters, numbers, dots, dashes or underscores." };
  return { text: open + next + close + linked, finished, status: finished ? status : was, created: doc.get("created") };
}
