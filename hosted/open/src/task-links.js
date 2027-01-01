import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { LIFECYCLE_STATES, TERMINAL_STATES } from "../../../plugins/desk/mcp/src/desk/lifecycle.js";
import { scan } from "../../../plugins/desk/mcp/src/tools/task-body.js";

const items = (node) => isSeq(node) ? node.items : node ? [node] : [];

// A delegated step names a task, not a path. Archiving it doesn't change its name.
function steps(body, before, after) {
  if (before === after || !body.includes(`task:${before}`)) return body;
  const { lines, fenced } = scan(body);
  let inSteps = false;
  return body.split(/(?<=\n)/).map((line, i) => {
    if (fenced[i]) return line;
    if (/^## /.test(lines[i])) inSteps = lines[i].trim() === "## Steps";
    if (!inSteps || !line.trimStart().startsWith("|")) return line;
    return line.replace(/\btask:([\w.-]+\/[\w.-]*[\w-])/g, (all, task) => task === before ? `task:${after}` : all);
  }).join("");
}

// Use the YAML reader's source ranges, not a re-serialization of the card. Keep comments, quoting of unrelated fields and CRLF.
export function cardLinks(text, { from, to, track, dest, slug, own, moving, archive, status }) {
  const top = /^(---\r?\n)([\s\S]*?\r?\n)(---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!top) return moving ? null : { text };
  const [, open, fields, close] = top;
  const doc = parseDocument(fields, { schema: "failsafe" });
  if (doc.errors.length || !isMap(doc.contents)) return null;
  const edits = [];
  const put = (node, value) => {
    const [start, end] = node.range;
    edits.push({ start, end, value: value === "done" ? value : JSON.stringify(value) });
  };
  const was = doc.get("status");
  const finished = moving && status === "done" && !TERMINAL_STATES.includes(was);
  if (moving) {
    if (doc.get("track") !== track || !LIFECYCLE_STATES.includes(was)) return null;
    const readers = doc.get("live_readers", true);
    if (readers && (!isSeq(readers) || readers.items.length)) return { why: "A tool may still read this folder. Check live_readers with the Desk plugin before moving it." };
    if (archive && !TERMINAL_STATES.includes(was) && !finished) return { why: "This task isn't finished. Only if they say it's finished, call desk_save again with status done and archive true." };
    if (track !== dest) put(doc.get("track", true), dest);
    if (finished) put(doc.get("status", true), status);
    if ((finished || track !== dest) && isScalar(doc.get("updated", true))) put(doc.get("updated", true), new Date().toISOString().replace(/\.\d+/, ""));
  }
  for (const node of [doc.getIn(["evidence", "ref"], true), doc.getIn(["evidence", "screenshot"], true), ...items(doc.get("artifacts", true))]) {
    if (!isScalar(node) || typeof node.value !== "string") continue;
    const path = node.value.replace(/^\.\//, "");
    if (path === from || path.startsWith(`${from}/`)) put(node, to + path.slice(from.length));
  }
  const before = `${track}/${slug}`;
  const after = `${dest}/${slug}`;
  if (track !== dest) for (const key of ["depends_on", "blocked_by"]) {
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
  return { text: open + next + close + steps(text.slice(top[0].length), before, after), finished, status: finished ? status : was };
}
