// Narrow, bounded PNG import. Only pixels, palette and transparency survive.
// https://www.w3.org/TR/png-3/
import { inflateSync, deflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const MAX_PIXELS = 16_000_000;
const MAX_SCANLINES = 32 * 1024 * 1024;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let j = 0; j < 8; j++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
  return i >>> 0;
});
function crc(buffer, start, end) {
  let n = 0xffffffff;
  for (let i = start; i < end; i++) n = (n >>> 8) ^ CRC_TABLE[(n ^ buffer[i]) & 255];
  return (n ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc(out, 4, 8 + data.length), 8 + data.length);
  return out;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}
function fail(code = "invalid_png") { throw Object.assign(new Error(code), { code }); }

export function canonicalizeWorkspacePng(input) {
  if (!Buffer.isBuffer(input) || input.length < 45 || !input.subarray(0, 8).equals(SIGNATURE)) fail();
  let header, palette, transparency, ended = false, idatClosed = false;
  const idats = [];
  let width, height, depth, color, rowBytes, expected, pixelBytes, chunks = 0;

  for (let i = 8; i < input.length;) {
    if (++chunks > 1024 || input.length - i < 12) fail();
    const size = input.readUInt32BE(i);
    const end = i + size + 8;
    if (end + 4 > input.length) fail();
    const type = input.toString("latin1", i + 4, i + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || input.readUInt32BE(end) !== crc(input, i + 4, end)) fail();
    const data = input.subarray(i + 8, end);
    i = end + 4;
    if (!header && type !== "IHDR") fail();
    if (idats.length && type !== "IDAT") idatClosed = true;
    switch (type) {
      case "IHDR":
        if (header || size !== 13) fail();
        header = data;
        width = data.readUInt32BE(0); height = data.readUInt32BE(4);
        depth = data[8]; color = data[9];
        if (!width || !height || !DEPTHS[color]?.includes(depth) || data[10] || data[11] || data[12] > 1) fail();
        if (data[12] === 1) fail("unsupported_png");
        pixelBytes = Math.ceil(CHANNELS[color] * depth / 8);
        rowBytes = Math.ceil(width * CHANNELS[color] * depth / 8);
        expected = (rowBytes + 1) * height;
        if (width > 8192 || height > 8192 || width * height > MAX_PIXELS || expected > MAX_SCANLINES) fail("png_dimensions");
        break;
      case "PLTE":
        if (palette || transparency || idats.length || color === 0 || color === 4 ||
            size < 3 || size % 3 || size > 768 || (color === 3 && size / 3 > 2 ** depth)) fail();
        if (color === 3) palette = data; // Truecolor's suggested palette is not necessary.
        else palette = Buffer.alloc(0); // Keep track that PLTE was seen.
        break;
      case "tRNS":
        if (transparency || idats.length || color === 4 || color === 6) fail();
        if (color === 3) {
          if (!palette || !size || size > palette.length / 3) fail();
        } else {
          if (size !== (color === 0 ? 2 : 6)) fail();
          for (let j = 0; j < size; j += 2) if (data.readUInt16BE(j) >= 2 ** depth) fail();
        }
        transparency = data;
        break;
      case "IDAT":
        if (idatClosed || (color === 3 && !palette)) fail();
        idats.push(data);
        break;
      case "IEND":
        if (size || !idats.length || i !== input.length) fail();
        ended = true;
        break;
      case "acTL": case "fcTL": case "fdAT": fail("unsupported_png"); break;
      default:
        if (type.charCodeAt(0) <= 90) fail(); // Unknown critical chunk.
        // Do not parse, save, or copy ancillary payloads (text, profiles, EXIF, etc.).
    }
  }
  if (!ended) fail();
  const stream = Buffer.concat(idats);
  let decoded;
  try { decoded = inflateSync(stream, { maxOutputLength: expected, info: true }); }
  catch { fail(); }
  if (decoded.buffer.length !== expected || decoded.engine.bytesWritten !== stream.length) fail();

  // Unfilter in place, then emit each row with filter 0. No original
  // compression blocks or metadata reach the workspace.
  const data = decoded.buffer;
  const stride = rowBytes + 1;
  for (let offset = 0; offset < expected; offset += stride) {
    const filter = data[offset];
    if (filter > 4) fail();
    data[offset] = 0;
    if (filter) for (let col = 0; col < rowBytes; col++) {
      const at = offset + 1 + col;
      const left = col >= pixelBytes ? data[at - pixelBytes] : 0;
      const up = offset ? data[at - stride] : 0;
      const topLeft = offset && col >= pixelBytes ? data[at - stride - pixelBytes] : 0;
      data[at] += filter === 1 ? left : filter === 2 ? up : filter === 3 ? ((left + up) >>> 1) : paeth(left, up, topLeft);
    }
    if (color === 3) {
      const entries = palette.length / 3;
      const mask = (1 << depth) - 1;
      for (let x = 0; x < width; x++) {
        const bit = x * depth;
        const index = (data[offset + 1 + (bit >>> 3)] >>> (8 - depth - (bit & 7))) & mask;
        if (index >= entries) fail();
      }
    }
  }
  // The original padding participates in predictions for later rows; discard it
  // only after unfiltering every row.
  const lastBits = (width * CHANNELS[color] * depth) % 8;
  if (lastBits) for (let offset = 0; offset < expected; offset += stride) {
    data[offset + rowBytes] &= (255 << (8 - lastBits)) & 255;
  }
  return Buffer.concat([
    SIGNATURE, chunk("IHDR", header),
    ...(color === 3 ? [chunk("PLTE", palette)] : []),
    ...(transparency ? [chunk("tRNS", transparency)] : []),
    chunk("IDAT", deflateSync(data, { level: 3 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}
