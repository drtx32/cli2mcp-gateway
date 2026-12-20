import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { canonicalizeWav, canonicalizeMp4 } from "../src/workspace-media.mjs";

function wavChunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}
function wavFixture() {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1); fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(8000, 4); fmt.writeUInt32LE(16000, 8);
  fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
  const body = Buffer.concat([Buffer.from("WAVE"), wavChunk("fmt ", fmt),
    wavChunk("LIST", Buffer.from("test metadata")), wavChunk("data", Buffer.from([1, 2, 3, 4]))]);
  const hdr = Buffer.alloc(8);
  hdr.write("RIFF"); hdr.writeUInt32LE(body.length, 4);
  return Buffer.concat([hdr, body]);
}
test("WAV import validates PCM framing and strips metadata", () => {
  const original = wavFixture();
  const admitted = canonicalizeWav(original);
  assert.equal(admitted.length, 48);
  assert.equal(admitted.toString("ascii", 36, 40), "data");
  assert.deepEqual([...admitted.subarray(44)], [1, 2, 3, 4]);
  for (const invalid of [Buffer.from("not audio"), admitted.subarray(0, 46), Buffer.concat([admitted, Buffer.from("tail")])]) {
    assert.throws(() => canonicalizeWav(invalid), { code: "invalid_wav" });
  }
});
test("MP4 import rejects non-media before invoking codecs", async () => {
  await assert.rejects(canonicalizeMp4(Buffer.from("not a movie"), 1024 ** 2), { code: "invalid_mp4" });
});
const codecs = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
test("MP4 import round-trips a short synthetic H.264 clip without source metadata", {
  skip: codecs.status !== 0 || !codecs.stdout?.includes("libx264") || spawnSync("ffprobe", ["-version"]).status !== 0,
  timeout: 30_000,
}, async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "gw-mp4-fixture-"));
  try {
    const src = join(dir, "clip.mp4");
    const run = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-f", "lavfi", "-i",
      "color=red:size=32x32:rate=10:duration=1", "-c:v", "libx264", "-threads", "1",
      "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-metadata", "comment=test-source-marker", src]);
    assert.equal(run.status, 0, run.stderr.toString());
    const original = await readFile(src);
    const imported = await canonicalizeMp4(original, 1024 ** 2);
    assert.ok(original.includes("test-source-marker"));
    assert.ok(!imported.includes("test-source-marker"));
    assert.equal(imported.toString("ascii", 4, 8), "ftyp");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
