// What is in a note's file: top lines between two ---, which it may not have, then its text.
const TOP = /^---\r?\n(?=[\w-]+:)[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const STATUS = /^status:[ \t]*["']?([\w-]+).*$/m;
// The states of a task card, as the Desk plugin writes them. Any it has that isn't here is still open.
const STATE = { waiting: "waiting", paused: "waiting", blocked: "waiting", done: "done", cancelled: "done" };
const CARD = { open: "processing", waiting: "paused", done: "done" };

const split = (content) => { const top = TOP.exec(content)?.[0] ?? ""; return [top, content.slice(top.length)]; };
const tidy = (title) => title?.replace(/\s+/g, " ").trim().slice(0, 200).trim();
const headingOf = (body) => tidy(/^#\s+(.+)/.exec(body.trim())?.[1]);

export function titleOf(content) {
  const body = split(content)[1];
  return tidy(/^#\s+(.+)$/m.exec(body)?.[1] ?? body.trim().split("\n")[0].slice(0, 80));
}

/** open, waiting or done, or null for a note that isn't something to do. */
export function statusOf(content) {
  const word = STATUS.exec(split(content)[0])?.[1].toLowerCase();
  return word ? STATE[word] ?? "open" : null;
}

function marked(content, status) {
  if (statusOf(content) === status) return content;
  const [top, body] = split(content);
  if (!top) return `---\nstatus: ${status}\n---\n\n${body}`;
  const line = `status: ${/^schema_version:/m.test(top) ? CARD[status] : status}`;
  return (STATUS.test(top) ? top.replace(STATUS, line) : top.replace(/\n/, `\n${line}\n`)) + body;
}

/** The note's whole file. A new note's title is its first line. One that is changed gets its title back when it had one there. */
export function contentOf(text, title, old, status) {
  const [top, words] = split(text.trim());
  let body = words.trim();
  const [heading, before] = [headingOf(body), old && headingOf(split(old.body)[1])];
  const wanted = tidy(title) || heading || before;
  if (heading && heading === before && wanted !== heading) body = body.slice(body.indexOf("\n") + 1 || body.length).trim();
  const content = `${top}${top && "\n"}${!wanted || wanted === heading ? body : `# ${wanted}\n\n${body}`}\n`;
  return status ? marked(content, status) : content;
}

const LISTED = /^\s*([-*+]|\d+[.)]|\|)/;
/** `content` with a small change made to it, or null when the piece to replace isn't there exactly once. */
export function changed(content, { find, text, add, status }) {
  let next = content;
  if (find) {
    if (next.split(find).length !== 2) return null;
    next = next.replace(find, () => text);
  }
  if (add) {
    const [body, more] = [next.trimEnd(), add.replace(/^\s*\n/, "").trimEnd()];
    next = `${body}${LISTED.test(more) && LISTED.test(body.slice(body.lastIndexOf("\n") + 1)) ? "\n" : "\n\n"}${more}\n`;
  }
  return status ? marked(next, status) : next;
}

/** What of a small change that was made a moment ago isn't in `content` any more, because someone has undone it since. */
export function undone(content, { find, text, add, status }) {
  const replaced = find && (text ? content.includes(text) && (text.includes(find) || !content.includes(find)) : !content.includes(find));
  return { ...(find && !replaced && { find, text }), ...(add && !content.includes(add.trim()) && { add }), ...(status && statusOf(content) !== status && { status }) };
}
