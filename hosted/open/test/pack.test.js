// A pack taken apart, against what Git says is in it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { objectsIn, TOO_MUCH } from "../src/pack.js";

const sha1 = (...parts) => parts.reduce((hash, part) => hash.update(part), createHash("sha1"));
const oidOf = (type, object) => sha1(`${type} ${object.length}\0`, object).digest("hex");
const sealed = (pack) => Buffer.concat([pack, sha1(pack).digest()]);
/** A number as a change has it, seven bits to a byte. */
const number = (n) => Buffer.from(n < 128 ? [n] : [(n & 127) | 128, ...number(n >>> 7)]);
/** A change that keeps the first `size` bytes of `old` and puts `more` after them. */
function change(old, size, more) {
  const copy = size ? [0b11110001, 0, size & 255, (size >> 8) & 255, size >> 16] : [];
  return Buffer.concat([number(old.length), number(size + more.length), Buffer.from(copy), Buffer.from([more.length]), more]);
}
/** Entries are `[3, object]`, `[6, change, which]` or `[7, change, oid]`. */
function packed(entries) {
  const parts = [Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1")];
  parts[0].writeUInt32BE(entries.length, 8);
  const starts = [];
  let at = 12;
  for (const [kind, data, on] of entries) {
    starts.push(at);
    const size = data.length;
    const one = [Buffer.from(size < 16 ? [(kind << 4) | size] : [128 | (kind << 4) | (size & 15), ...number(size >>> 4)])];
    if (kind === 7) one.push(Buffer.from(on, "hex"));
    if (kind === 6) {
      let back = at - starts[on];
      const bytes = [back & 127];
      while ((back = Math.floor(back / 128))) bytes.unshift(128 | ((back -= 1) & 127));
      one.push(Buffer.from(bytes));
    }
    one.push(deflateSync(data));
    parts.push(...one);
    at += Buffer.concat(one).length;
  }
  return sealed(Buffer.concat(parts));
}
const opened = (pack, most = 1_000_000) => [...objectsIn(pack, most)].map(([oid, type, object]) => { assert.equal(oid, oidOf(type, object)); return [oid, type, Buffer.from(object).toString()]; });
const blob = (text) => [oidOf("blob", Buffer.from(text)), "blob", text];

/** A long chain: each object is the one before with a line more, said by place and by name in turn. */
function chain(many) {
  const texts = [`# Long\n${"line\n".repeat(20_000)}`];
  const entries = [[3, Buffer.from(texts[0])]];
  for (let n = 1; n < many; n += 1) {
    const old = Buffer.from(texts[n - 1]);
    const more = `turn ${n}\n`;
    entries.push([n % 2 ? 6 : 7, change(old, old.length, Buffer.from(more)), n % 2 ? n - 1 : blob(texts[n - 1])[0]]);
    texts.push(texts[n - 1] + more);
  }
  return [packed(entries), texts.map(blob)];
}

test("both kinds of change come out right, in a long chain, whatever stays in memory", () => {
  const [pack, right] = chain(200);
  for (const most of [-1, 150_000, 1_000_000, 100_000_000]) assert.deepEqual(opened(pack, most), right);
});

test("a chain of thousands of changes opens", () => {
  const [pack, right] = chain(5000);
  assert.deepEqual(opened(pack).map(([oid]) => oid), right.map(([oid]) => oid));
});

test("a change by name can come before what it is a change to", () => {
  const [a, b, c] = ["one\n", "one\ntwo\n", "one\ntwo\nthree\n"].map((text) => Buffer.from(text));
  const last = [7, change(b, 8, Buffer.from("three\n")), oidOf("blob", b)];
  const middle = [7, change(a, 4, Buffer.from("two\n")), oidOf("blob", a)];
  const right = [a, b, c].map((one) => blob(String(one))).sort();
  assert.deepEqual(opened(packed([last, middle, [3, a]])).sort(), right);
  assert.deepEqual(opened(packed([middle, [6, change(b, 8, Buffer.from("three\n")), 0], [3, a]])).sort(), right);
  assert.throws(() => opened(packed([last, middle])), /a change to something that it doesn't have/);
});

test("what comes to too much is refused before it is unpacked, by itself or as a change", () => {
  const old = Buffer.from("one\n");
  const taking = (limit, pack) => () => [...objectsIn(pack, 1000, limit)];
  // It says how big it is, and nothing that would unpack follows.
  const says = Buffer.from(packed([[3, Buffer.alloc(1000)]]).subarray(0, -20));
  says.fill(255, 14);
  assert.throws(taking(999, sealed(says)), TOO_MUCH);
  assert.throws(taking(1000, sealed(says)), /doesn't unpack/);
  // One that says it makes 100 MB, and has nothing to make it of.
  assert.throws(taking(50_000_000, packed([[3, old], [6, Buffer.concat([number(4), number(100_000_000)]), 0]])), TOO_MUCH);
  // What is made again for a later one, because nothing stays in memory here, counts once.
  const [pack, right] = chain(6);
  const all = right.reduce((sum, [, , text]) => sum + text.length, 0);
  assert.equal([...objectsIn(pack, -1, all)].length, 6);
  assert.throws(() => [...objectsIn(pack, -1, all - 1)], TOO_MUCH);
});

test("it says so once, before it makes what takes all that came past a size", () => {
  const names = (pack, large) => [...objectsIn(pack, -1, Infinity, large)].map((one) => one && Buffer.from(one[2]).toString().slice(0, 5));
  const [small, zeros] = [Buffer.from("small"), Buffer.alloc(50_000, "0")];
  assert.deepEqual(names(packed([[3, small], [3, zeros], [3, zeros]]), 20_000), ["small", null, "00000", "00000"]);
  assert.deepEqual(names(packed([[3, small], [3, zeros]]), 60_000), ["small", "00000"]);
  // Made as a change, and one that comes before what it is a change to.
  const grows = change(small, 5, Buffer.alloc(100, "1"));
  assert.deepEqual(names(packed([[3, small], [6, grows, 0]]), 1000), ["small", null, "small"]);
  assert.deepEqual(names(packed([[7, grows, oidOf("blob", small)], [3, small]]), 1000), ["small", null, "small"]);
});

test("a pack that is cut off, or has one byte that isn't what was sent, gives nothing", () => {
  const [pack] = chain(5);
  const none = (bytes) => assert.throws(() => objectsIn(bytes, 1000).next(), /cut off or changed/);
  for (let end = 0; end < pack.length; end += 1) none(pack.subarray(0, end));
  for (let at = 0; at < pack.length; at += 1) { const bad = Buffer.from(pack); bad[at] ^= 1 << (at % 8); none(bad); }
  assert.deepEqual(opened(packed([])), []);
});

test("what Git doesn't send is refused, and says why", () => {
  const old = Buffer.from("one\n");
  const refuses = (why, ...entries) => assert.throws(() => opened(packed([[3, old], ...entries])), why);
  refuses(/kind 5/, [5, old]);
  refuses(/kind 0/, [0, old]);
  refuses(/isn't there/, [6, change(old, 4, old), 1]);
  refuses(/something else/, [6, change(Buffer.from("other"), 4, old), 0]);
  refuses(/doesn't fit/, [6, change(old, 9, old), 0]);
  refuses(/doesn't fit/, [6, Buffer.from([4, 1, 0]), 0]);
  refuses(/cut off/, [6, Buffer.from([4, 9, 1, 65]), 0]);
  // Its last piece doesn't say where it is from, or how long all of it is.
  refuses(/doesn't fit/, [6, Buffer.from([4, 4, 0x91]), 0]);
  refuses(/cut off/, [6, Buffer.from([4]), 0]);
  const whole = packed([[3, old]]).subarray(0, -20);
  assert.throws(() => opened(sealed(Buffer.concat([whole, old]))), /more than it says/);
  assert.throws(() => opened(sealed(whole.subarray(0, -6))), /doesn't unpack/);
  for (const size of [3, 5]) { const bad = Buffer.from(whole); bad[12] = 0x30 | size; assert.throws(() => opened(sealed(bad)), /doesn't unpack|another size/); }
  const other = Buffer.from(whole);
  other[7] = 9;
  assert.throws(() => opened(sealed(other)), /isn't a pack/);
});

test("a real repository comes out as Git has it, with either kind of change", () => {
  const git = (input, ...command) => execFileSync("git", ["-C", import.meta.dirname, ...command], { input, maxBuffer: 1e9 });
  const objects = git("", "rev-list", "--objects", "-n", "20", "HEAD", "--", ".", "../../../plugins/desk").toString().replace(/ .*/g, "");
  const right = git(objects, "cat-file", "--batch-check").toString().trim().split("\n").sort();
  for (const kind of [["--delta-base-offset"], []]) {
    const pack = git(objects, "-c", "pack.threads=1", "pack-objects", "--stdout", "-q", "--no-reuse-delta", "--depth=200", ...kind);
    assert.ok(right.length > 500);
    assert.deepEqual([...objectsIn(pack, 6_000_000)].map(([oid, type, object]) => { assert.equal(oid, oidOf(type, object)); return `${oid} ${type} ${object.byteLength}`; }).sort(), right);
  }
});
