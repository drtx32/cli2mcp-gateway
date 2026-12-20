import { deflateSync } from "node:zlib";

const sig = Buffer.from("89504e470d0a1a0a", "hex");
export function pngChunk(type, data = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < chunk.length - 4; i++) {
    crc ^= chunk[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}
export function fixturePng({
  width = 1, height = 1, color = 6, depth = 8, interlace = 0,
  rows = [0, 31, 163, 231, 255], idat = deflateSync(Buffer.from(rows)), extra = [],
} = {}) {
  const hdr = Buffer.alloc(13);
  hdr.writeUInt32BE(width, 0); hdr.writeUInt32BE(height, 4);
  hdr[8] = depth; hdr[9] = color; hdr[12] = interlace;
  return Buffer.concat([sig, pngChunk("IHDR", hdr), ...extra, pngChunk("IDAT", idat), pngChunk("IEND")]);
}
