// A zip file made a piece at a time, so a full desk never sits in memory whole. Nothing is compressed: notes are small, and Git's objects are already.
import { crc32 } from "node:zlib";

const text = new TextEncoder();
const PIECE = 256 * 1024;
const YEAR_1980 = 0x0021;
const UTF8 = 0x0800;

// Little-endian numbers, each given as [bytes, value].
function numbers(...fields) {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)));
  let at = 0;
  for (const [size, value] of fields) {
    if (size === 2) view.setUint16(at, value, true);
    else if (size === 4) view.setUint32(at, value, true);
    else view.setBigUint64(at, BigInt(value), true);
    at += size;
  }
  return new Uint8Array(view.buffer);
}

export function joined(parts) {
  const all = new Uint8Array(parts.reduce((sum, { byteLength }) => sum + byteLength, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.byteLength; }
  return all;
}

async function* pieces(files) {
  const index = [];
  let at = 0;
  for await (const [path, content] of files) {
    const name = text.encode(path);
    const data = typeof content === "string" ? text.encode(content) : content;
    const about = [[2, UTF8], [2, 0], [2, 0], [2, YEAR_1980], [4, crc32(data)], [4, data.byteLength], [4, data.byteLength], [2, name.byteLength], [2, 0]];
    index.push(numbers([4, 0x02014b50], [2, 45], [2, 20], ...about, [2, 0], [2, 0], [2, 0], [4, 0], [4, at]), name);
    const head = numbers([4, 0x04034b50], [2, 20], ...about);
    yield head;
    yield name;
    yield data;
    at += head.byteLength + name.byteLength + data.byteLength;
  }
  const list = joined(index);
  const count = index.length / 2;
  yield list;
  // The longer ending comes first, because a desk with a long history has more files than the old one can count.
  yield numbers([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, list.byteLength], [8, at], [4, 0x07064b50], [4, 0], [8, at + list.byteLength], [4, 1]);
  yield numbers([4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(count, 0xffff)], [2, Math.min(count, 0xffff)], [4, list.byteLength], [4, at], [2, 0]);
}

/** A stream of a zip of `files`, an iterable of `[path, text or bytes]`. Each file is read when its turn comes. `ended` is called once, when it is finished, fails or is given up. */
export function zip(files, ended = () => {}) {
  const all = pieces(files);
  let over = false;
  const end = () => { if (!over) ended(); over = true; };
  return new ReadableStream({
    type: "bytes",
    async pull(controller) {
      const ready = [];
      for (let size = 0; size < PIECE; ) {
        const { value, done } = await all.next().catch((error) => { end(); throw error; });
        if (done) {
          end();
          if (ready.length) controller.enqueue(joined(ready));
          controller.close();
          controller.byobRequest?.respond(0);
          return;
        }
        ready.push(value);
        size += value.byteLength;
      }
      controller.enqueue(joined(ready));
    },
    cancel: end,
  });
}
