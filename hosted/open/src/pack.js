// Takes apart a pack, the one file in which Git sends everything it was asked for (https://git-scm.com/docs/gitformat-pack), in one go and in memory. isomorphic-git does it too, but goes over every object twice, which was a third of the wait for 1,100 commits (measured 2026-12-25).
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

const TYPES = [, "commit", "tree", "blob", "tag"];
// Bytes that keeping an object takes beside its content.
export const EACH = 900;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export const sha1 = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash("sha1")).digest("hex");
export const TOO_MUCH = new Error("That is too much to hold whole");
const LARGE = new Error("The next one makes it large");
const damaged = (why, cause) => new Error(`The repository sent something that Desk can't read: ${why}`, { cause });

// What `changes` makes of `old`: pieces of `old`, and new bytes.
function changed(old, changes, fits) {
  let at = 0;
  const number = () => { let sum = 0; for (let unit = 1, byte = 128; byte & 128; unit *= 128) sum += ((byte = changes[at++]) & 127) * unit; return sum; };
  const bytes = (which, count) => { let sum = 0; for (let i = 0; i < count; i += 1) if (which & (1 << i)) sum += changes[at++] * 256 ** i; return sum; };
  if (number() !== old.byteLength) throw damaged("a change to something else");
  const long = number();
  fits(long);
  const now = new Uint8Array(long);
  let end = 0;
  while (at < changes.byteLength) {
    const what = changes[at++];
    const from = what & 128 ? bytes(what, 4) : at;
    const size = what & 128 ? bytes(what >> 4, 3) || 65_536 : what;
    const source = what & 128 ? old : changes;
    if (!size || at > changes.byteLength || from + size > source.byteLength || end + size > now.byteLength) throw damaged("a change that doesn't fit");
    now.set(source.subarray(from, from + size), end);
    end += size;
    if (source === changes) at += size;
  }
  if (end !== long || at > changes.byteLength) throw damaged("a change that is cut off");
  return now;
}

/** Every object in `pack`, as `[oid, type, object, packed]`, and `packed` is it compressed when it came that way by itself. Many are sent as changes to another one. Those others stay in memory up to `most` bytes, and are made again when they are needed after that. TOO_MUCH is thrown before anything is made that takes what came to more than `limit` bytes. Before the first that takes it and the room for keeping it past `large`, null comes. */
export function* objectsIn(pack, most, limit = Infinity, large = Infinity) {
  const end = pack.byteLength - 20;
  const head = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  if (end < 12 || sha1(pack.subarray(0, end)) !== hex(pack.subarray(end))) throw damaged("it was cut off or changed on the way");
  if (head.getUint32(0) !== 0x5041434b || head.getUint32(4) !== 2) throw damaged("it isn't a pack of the kind Git sends");
  const starts = new Set();
  const named = new Map();
  const kept = new Map();
  let bytes = 0;
  let out = 0;
  let asked;
  // One that is only made again, because another is a change to it, was counted already.
  const fits = (start, size) => {
    if (start !== asked) return;
    if (out + size > limit) throw TOO_MUCH;
    if (out + size + starts.size * EACH > large) throw LARGE;
  };
  const keep = (start, one) => {
    const size = one.object.byteLength + EACH;
    if (size > most) return;
    if (!kept.delete(start)) bytes += size;
    kept.set(start, one);
    for (const [first, { object }] of kept) {
      if (bytes <= most) break;
      kept.delete(first);
      bytes -= object.byteLength + EACH;
    }
  };
  // What comes before an object's own bytes: its type and size, or where `on` is that it is a change to. That is undefined when it goes by a name that hasn't come yet.
  const entry = (start) => {
    let at = start;
    let byte = pack[at++];
    const kind = (byte >> 4) & 7;
    let size = byte & 15;
    for (let unit = 16; byte & 128; unit *= 128) size += ((byte = pack[at++]) & 127) * unit;
    let on;
    if (kind === 6) {
      let back = (byte = pack[at++]) & 127;
      while (byte & 128) back = (back + 1) * 128 + ((byte = pack[at++]) & 127);
      if (!starts.has(on = start - back)) throw damaged("a change to something that isn't there");
    } else if (kind === 7) on = named.get(hex(pack.subarray(at, at += 20)));
    else if (!TYPES[kind]) throw damaged(`an object of kind ${kind}`);
    return { type: TYPES[kind], on, start, at, size };
  };
  const inflated = ({ start, at, size }) => {
    fits(start, size);
    try {
      const { buffer, engine } = inflateSync(pack.subarray(at, end), { info: true, chunkSize: Math.max(size + 1, 64), maxOutputLength: size + 1 });
      if (buffer.byteLength === size) return { object: buffer, packed: pack.subarray(at, at + engine.bytesWritten), next: at + engine.bytesWritten };
    } catch (cause) {
      throw damaged("an object that doesn't unpack", cause);
    }
    throw damaged("an object of another size than it says");
  };
  // The object at `start` and where the `next` one is, or only that when what it is a change to hasn't come yet.
  const build = (start) => {
    const changes = [];
    let at = asked = start;
    let one;
    while (!(one = kept.get(at))) {
      const { type, on, ...where } = entry(at);
      if (type) {
        one = { type, ...inflated(where) };
        break;
      }
      if (on === undefined) return { next: inflated(entry(start)).next };
      changes.push([at, where]);
      at = on;
    }
    keep(at, one);
    for (const [from, where] of changes.reverse()) {
      const { object, next } = inflated(where);
      one = { type: one.type, object: changed(one.object, object, (size) => fits(from, size)), next };
      keep(from, one);
    }
    return one;
  };
  const made = function* (start) {
    try {
      return build(start);
    } catch (error) {
      if (error !== LARGE) throw error;
    }
    large = Infinity;
    yield null;
    return build(start);
  };
  const whole = (start, { type, object, packed }) => {
    const oid = sha1(`${type} ${object.byteLength}\0`, object);
    named.set(oid, start);
    out += object.byteLength;
    return [oid, type, object, packed];
  };
  let waiting = [];
  let at = 12;
  for (let left = head.getUint32(8); left; left -= 1) {
    const start = at;
    let one = yield* made(start);
    at = one.next;
    starts.add(start);
    const all = one.object && whole(start, one);
    // Whoever takes it is the only one who has it then.
    one = null;
    if (all) yield all;
    else waiting.push(start);
  }
  if (at !== end) throw damaged("more than it says");
  while (waiting.length) {
    const still = [];
    for (const start of waiting) {
      const one = yield* made(start);
      if (one.object) yield whole(start, one);
      else still.push(start);
    }
    if (still.length === waiting.length) throw damaged("a change to something that it doesn't have");
    waiting = still;
  }
}
