// What is in a note's file: top lines between two ---, which it may not have, then its text.
const TOP = /^---\r?\n(?=(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*[\w-]+:)[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
// The states of a task card, and of a note left for someone, as the Desk plugin writes them. Any it has that isn't here is still open, but a track, which holds tasks, is nothing to do itself.
const STATE = { __proto__: null, active: null, closed: null, waiting: "waiting", paused: "waiting", blocked: "waiting", done: "done", cancelled: "done", acknowledged: "done" };
const CARD = { open: "processing", waiting: "paused", done: "done" };

const split = (content) => { const top = TOP.exec(content)?.[0] ?? ""; return [top, content.slice(top.length)]; };
const tidy = (title) => title?.replace(/\s+/g, " ").trim().slice(0, 200).trim();
const lineOf = (key) => new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, "m");
// The Desk plugin writes them as JSON strings, and so does this when a plain one would be read as something else.
function valueIn(top, key) {
  const word = lineOf(key).exec(top)?.[1];
  if (!word) return undefined;
  try { return /^"/.test(word) ? String(JSON.parse(word)) : word.replace(/^'(.*)'$/, (_, inside) => inside.replaceAll("''", "'")); } catch { return word; }
}
const written = (value) => (/^[\p{L}\p{N}]([^:#]*[^:#\s])?$/u.test(value) ? value : JSON.stringify(value));
const headingOf = (body) => tidy(/^#\s+(.+)/.exec(body.trim())?.[1]);

export function titleOf(content) {
  const [top, body] = split(content);
  // The Desk plugin keeps a task's title in its top lines, and a # further down can be in a piece of code.
  return tidy(valueIn(top, "subject") ?? headingOf(body) ?? valueIn(top, "title") ?? /^#\s+(.+)$/m.exec(body)?.[1] ?? body.trim().split("\n")[0].slice(0, 80));
}

/** Who a note is by and for, who or what it is about, and the last day it holds, as far as its top lines say. The Desk plugin calls the first two `from` and `to`. */
export function marksOf(content) {
  const [top] = split(content);
  const marks = { by: valueIn(top, "by") ?? valueIn(top, "from"), for: valueIn(top, "for") ?? valueIn(top, "to"), about: valueIn(top, "about"), until: valueIn(top, "until") };
  return Object.fromEntries(Object.entries(marks).filter(([, value]) => value));
}

/** open, waiting or done, or null for a note that isn't something to do. */
export function statusOf(content) {
  const word = /^[\w-]+/.exec(valueIn(split(content)[0], "status") ?? "")?.[0].toLowerCase();
  return !word ? null : word in STATE ? STATE[word] : "open";
}

/** When a task card says it was last changed, or undefined. */
export const cardTime = (content) => Date.parse(valueIn(split(content)[0], "updated")) || undefined;
/** What a task card says comes next, in one line, or undefined. */
export const nextOf = (content) => tidy(/^\*\*Next step:\*\*[ \t]*(.+)$/m.exec(content)?.[1])?.slice(0, 160);

const isCard = (top) => /^schema_version:/m.test(top);
const second = (at) => JSON.stringify(new Date(at).toISOString().replace(/\.\d+/, ""));
/** A task card with the time it was changed. Any other note stays as it is. */
export function dated(content, at) {
  const [top, body] = split(content);
  return isCard(top) ? top.replace(/^updated:.*$/m, `updated: ${second(at)}`) + body : content;
}
/** A new note with a status, as a task card in the folder `track`, the way the Desk plugin writes them. */
export function cardOf(content, { track, at }) {
  const [top, body] = split(content);
  const lines = top.split("\n").slice(1, -2).filter((line) => !/^(status|title):/.test(line));
  return `${["---", "schema_version: 1", `title: ${JSON.stringify(titleOf(content))}`, `status: ${CARD[statusOf(content)]}`, `created: ${second(at)}`, `updated: ${second(at)}`, `track: ${track}`, ...lines, "---"].join("\n")}\n${body}`;
}

const MARKS = ["by", "for", "about", "until"];
/** `content` with these top lines. One that is empty is taken out, and one that is undefined stays as it is. What is for someone is open until it's done. */
export function marked(content, { status, ...marks }) {
  let [top, body] = split(content);
  const put = (key, value) => {
    const line = value && `${key}: ${written(value)}\n`;
    if (lineOf(key).test(top)) top = top.replace(new RegExp(`^${key}:.*\\n`, "m"), () => line);
    else if (line && top) top = top.replace(/\n(?=---[ \t]*\r?\n?$)/, () => `\n${line}`);
    else if (line) [top, body] = [`---\n${line}---\n`, `\n${body}`];
  };
  for (const key of MARKS) if (marks[key] !== undefined && marks[key] !== (marksOf(content)[key] ?? "")) put(key, marks[key]);
  const wanted = status ?? (marks.for && !statusOf(content) ? "open" : undefined);
  if (wanted && statusOf(content) !== wanted) put("status", isCard(top) ? CARD[wanted] : wanted);
  if (/^---\r?\n---/.test(top)) [top, body] = ["", body.replace(/^\s*\n/, "")];
  return top + body;
}

/** The note's whole file. A new note's title is its first line. One that is changed gets its title back when it had one there. */
export function contentOf(text, title, old, marks = {}) {
  let [top, words] = split(text.trim());
  // Top lines the new text leaves out are kept: a rewrite is about the words.
  const [before] = old ? split(old.body) : [""];
  if (!top) top = before.trimEnd() && `${before.trimEnd()}\n`;
  else if (before) top = split(marked(top, { ...Object.fromEntries(MARKS.filter((key) => !marksOf(top)[key]).map((key) => [key, marksOf(before)[key]])), status: statusOf(top) ? undefined : statusOf(before) ?? undefined }))[0];
  let body = words.trim();
  const [heading, was] = [headingOf(body), old && headingOf(split(old.body)[1])];
  const wanted = tidy(title) || heading || was;
  if (heading && heading === was && wanted !== heading) body = body.slice(body.indexOf("\n") + 1 || body.length).trim();
  const content = `${top}${top && "\n"}${!wanted || wanted === heading ? body : `# ${wanted}\n\n${body}`}\n`;
  return marked(content, marks);
}

const LISTED = /^\s*([-*+]|\d+[.)]|\|)/;
/** `content` with a small change made to it, or null when the piece to replace isn't there exactly once. */
export function changed(content, { find, text, add, ...marks }) {
  let next = content;
  if (find) {
    if (next.split(find).length !== 2) return null;
    next = next.replace(find, () => text);
  }
  if (add) {
    const [body, more] = [next.trimEnd(), add.replace(/^\s*\n/, "").trimEnd()];
    next = `${body}${LISTED.test(more) && LISTED.test(body.slice(body.lastIndexOf("\n") + 1)) ? "\n" : "\n\n"}${more}\n`;
  }
  return marked(next, marks);
}

/** What of a small change that was made a moment ago isn't in `content` any more, because someone has undone it since. */
export function undone(content, { find, text, add, status, ...marks }) {
  const replaced = find && (text ? content.includes(text) && (text.includes(find) || !content.includes(find)) : !content.includes(find));
  return { ...(find && !replaced && { find, text }), ...(add && !content.includes(add.trim()) && { add }), ...(status && statusOf(content) !== status && { status }), ...Object.fromEntries(Object.entries(marks).filter(([key, value]) => (marksOf(content)[key] ?? "") !== value)) };
}
