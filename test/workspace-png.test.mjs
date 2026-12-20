import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync, deflateSync } from "node:zlib";
import { fixturePng, pngChunk } from "../test-fixtures/workspace-png.mjs";
import { canonicalizeWorkspacePng as canonicalize } from "../src/workspace-png.mjs";

function parts(png) {
  const chunks = {};
  for (let start = 8; start < png.length;) {
    const size = png.readUInt32BE(start);
    chunks[png.toString("ascii", start + 4, start + 8)] = png.subarray(start + 8, start + 8 + size);
    start += 12 + size;
  }
  return chunks;
}
test("PNG import normalizes pixels and strips unneeded chunks", () => {
  const data = fixturePng({
    extra: [pngChunk("tEXt", Buffer.from("Comment\0keep out of workspace")), pngChunk("eXIf", Buffer.from("fixture"))],
    height: 2, rows: [0, 31, 163, 231, 255, 2, 1, 2, 3, 0],
  });
  const imported = canonicalize(data);
  assert.deepEqual(Object.keys(parts(imported)), ["IHDR", "IDAT", "IEND"]);
  assert.deepEqual([...inflateSync(parts(imported).IDAT)], [0, 31, 163, 231, 255, 0, 32, 165, 234, 255]);
  assert.deepEqual(canonicalize(imported), imported);
});
test("PNG import verifies palette indexes and preserves valid transparency", () => {
  const extra = [pngChunk("PLTE", Buffer.from([0, 0, 0, 255, 255, 255])), pngChunk("tRNS", Buffer.from([0]))];
  const input = fixturePng({ width: 2, color: 3, depth: 2, rows: [0, 0x1f], extra });
  const imported = parts(canonicalize(input));
  assert.deepEqual([...imported.tRNS], [0]);
  assert.deepEqual([...inflateSync(imported.IDAT)], [0, 0x10]);
  assert.throws(() => canonicalize(fixturePng({ color: 3, depth: 2, rows: [0, 0x80], extra })), { code: "invalid_png" });
});
test("PNG import rejects non-PNGs, trailing bytes, bad CRC and malformed compression", () => {
  const good = fixturePng();
  const damaged = Buffer.from(good);
  damaged[16] ^= 1;
  for (const bad of [
    Buffer.from("not an image"),
    good.subarray(0, 10),
    Buffer.concat([good, Buffer.from("unexpected trailing bytes")]),
    damaged,
    fixturePng({ rows: [5, 1, 2, 3, 4] }),
    fixturePng({ rows: new Array(20).fill(0) }),
    fixturePng({ idat: Buffer.concat([deflateSync(Buffer.alloc(5)), Buffer.from("extra")]) }),
    fixturePng({ extra: [pngChunk("TEST")] }),
  ]) assert.throws(() => canonicalize(bad), { code: "invalid_png" });
});
test("PNG import bounds decoded images and rejects animation and interlace", () => {
  assert.throws(() => canonicalize(fixturePng({ width: 30_000 })), { code: "png_dimensions" });
  assert.throws(() => canonicalize(fixturePng({ interlace: 1 })), { code: "unsupported_png" });
  assert.throws(() => canonicalize(fixturePng({ extra: [pngChunk("acTL", Buffer.alloc(8))] })), { code: "unsupported_png" });
});
