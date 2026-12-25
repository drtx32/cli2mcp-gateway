import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { canonicalizeWorkspacePng } from "./workspace-png.mjs";

// Default per-type size limits. These are FALLBACKS for the media types the
// Gateway knows how to validate — they are not an admission list. A workspace
// pins its own limit per type (`workspace.media_types.<type>.max_bytes`), and
// a type the Gateway has never heard of is accepted as soon as the workspace
// configures it, with the workspace's own `max_file_bytes` as the limit.
export const MEDIA_LIMITS = Object.freeze({ png: 8 * 1024 ** 2, wav: 8 * 1024 ** 2, mp4: 16 * 1024 ** 2, pdf: 32 * 1024 ** 2 });
// Built-in validation profiles. The default profile for a type the Gateway
// knows is its matching one (so the historical PNG/WAV/MP4 behaviour is
// preserved); every other type defaults to "opaque", i.e. the uploaded bytes
// are stored unchanged — no re-encoding, no unpacking, no conversion.
export const DEFAULT_MEDIA_VALIDATORS = Object.freeze({ png: "png", wav: "wav", mp4: "mp4", pdf: "pdf" });
export const MEDIA_VALIDATORS = Object.freeze(["png", "wav", "mp4", "pdf", "opaque"]);
const writeError = (code) => { throw Object.assign(new Error(code), { code }); };
const pcmFormats = new Set([8, 16, 24, 32]);

// The validation profile that applies to a media type: the workspace's own
// choice when it made one, otherwise the built-in default for that type.
// An unknown profile name is treated as "opaque" rather than an error, so a
// box config can never widen what the Gateway is able to check.
export function mediaValidatorFor(type, configured) {
  const wanted = typeof configured === "string" && configured ? configured : DEFAULT_MEDIA_VALIDATORS[type];
  return MEDIA_VALIDATORS.includes(wanted) ? wanted : "opaque";
}

// The size limit that applies to a media type: the workspace's own limit when
// it pinned one, otherwise the built-in default for known types, otherwise the
// workspace's `max_file_bytes`. Never above the workspace's own cap.
export function mediaLimitFor(type, configured, workspaceMaxBytes) {
  const own = Number.isFinite(configured) && configured > 0
    ? configured
    : (MEDIA_LIMITS[type] ?? workspaceMaxBytes);
  return Math.min(own, workspaceMaxBytes);
}


export function canonicalizeWav(input) {
  const invalid = () => writeError("invalid_wav");
  if (input.length < 44 || input.toString("latin1", 0, 4) !== "RIFF" ||
      input.toString("latin1", 8, 12) !== "WAVE" || input.readUInt32LE(4) !== input.length - 8) invalid();
  let fmt, pcm, block, rate;
  let chunks = 0;
  for (let offset = 12; offset < input.length;) {
    if (input.length - offset < 8 || ++chunks > 256) invalid();
    const type = input.toString("latin1", offset, offset + 4);
    const size = input.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > input.length) invalid();
    const data = input.subarray(start, start + size);
    if (type === "fmt ") {
      if (fmt || pcm || size !== 16 || data.readUInt16LE(0) !== 1) invalid();
      const channels = data.readUInt16LE(2), sampleRate = data.readUInt32LE(4), bits = data.readUInt16LE(14);
      block = channels * bits / 8;
      rate = sampleRate * block;
      if (![1, 2].includes(channels) || sampleRate < 8000 || sampleRate > 96000 || !pcmFormats.has(bits) ||
          data.readUInt16LE(12) !== block || data.readUInt32LE(8) !== rate) invalid();
      fmt = data;
    } else if (type === "data") {
      if (!fmt || pcm || !size || size % block || size > rate * 120) invalid();
      pcm = data;
    }
  }
  if (!fmt || !pcm) invalid();
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + pcm.length + (pcm.length & 1), 4);
  header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16); fmt.copy(header, 20);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm, Buffer.alloc(pcm.length & 1)]);
}

function mp4Container(input) {
  let foundMoov = false, foundData = false, count = 0;
  for (let offset = 0; offset < input.length;) {
    if (++count > 256 || input.length - offset < 8) writeError("invalid_mp4");
    const size = input.readUInt32BE(offset);
    const type = input.toString("latin1", offset + 4, offset + 8);
    // Limit first release to normal, seek-free Fast Start MP4, not MOV,
    // fragmented/encrypted files or unknown top-level structures.
    if (size < 8 || size > input.length - offset || !["ftyp", "moov", "mdat", "free", "skip", "wide"].includes(type) ||
        (offset === 0) !== (type === "ftyp")) writeError("invalid_mp4");
    if (type === "ftyp" && (size < 16 || size > 256 ||
        !/^(isom|iso[2-9]|mp4[12]|avc1|M4V )$/.test(input.toString("latin1", offset + 8, offset + 12)))) writeError("invalid_mp4");
    if (type === "moov") {
      if (foundMoov || foundData) writeError("invalid_mp4");
      foundMoov = true;
    }
    if (type === "mdat") {
      if (!foundMoov || size === 8) writeError("invalid_mp4");
      foundData = true;
    }
    offset += size;
  }
  if (!foundMoov || !foundData) writeError("invalid_mp4");
}

const demux = ["-protocol_whitelist", "pipe", "-f", "mp4", "-enable_drefs", "0", "-use_absolute_path", "0", "-i", "pipe:0"];
async function inspectVideo(input, cwd) {
  const probe = await execa("ffprobe", [
    "-v", "error", ...demux, "-show_entries",
    "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate:stream_disposition=attached_pic",
    "-of", "json",
  ], { input, cwd, timeout: 5000, maxBuffer: 65536 });
  if (probe.stderr) writeError("invalid_mp4");
  const info = JSON.parse(probe.stdout);
  const tracks = info.streams ?? [];
  const video = tracks.filter(s => s.codec_type === "video");
  const audio = tracks.filter(s => s.codec_type === "audio");
  const duration = Number(info.format?.duration);
  const [num, den] = (video[0]?.avg_frame_rate ?? "").split("/").map(Number);
  if (video.length !== 1 || audio.length > 1 || tracks.length !== video.length + audio.length ||
      video[0].disposition?.attached_pic || !["h264", "hevc"].includes(video[0].codec_name) ||
      (audio.length && audio[0].codec_name !== "aac") ||
      !Number.isInteger(video[0].width) || !Number.isInteger(video[0].height) ||
      video[0].width < 2 || video[0].height < 2 || video[0].width > 1920 || video[0].height > 1920 ||
      video[0].width * video[0].height > 2_073_600 || !(num / den > 0 && num / den <= 60) ||
      !(duration > 0 && duration <= 30)) writeError("invalid_mp4");
  return { duration, audio: audio.length };
}

export async function canonicalizeMp4(input, limit) {
  mp4Container(input);
  const dir = await mkdtemp(join(tmpdir(), "gw-media-"));
  try {
    const before = await inspectVideo(input, dir);
    const path = join(dir, "validated.mp4");
    const run = await execa("ffmpeg", [
      "-nostdin", "-hide_banner", "-v", "error", "-xerror", "-max_alloc", "67108864",
      "-threads", "1", "-err_detect", "explode", ...demux,
      "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
      "-filter_threads", "1", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-c:v", "libx264", "-threads", "1", "-preset", "veryfast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ac", "2", "-ar", "48000", "-movflags", "+faststart",
      "-fs", String(limit), "-f", "mp4", path,
    ], { input, cwd: dir, timeout: 20_000, maxBuffer: 65536 });
    if (run.stderr) writeError("invalid_mp4");
    const result = await stat(path);
    if (result.size >= limit) writeError("file_too_large");
    const output = await readFile(path);
    mp4Container(output);
    const after = await inspectVideo(output, dir);
    if (after.audio !== before.audio || Math.abs(after.duration - before.duration) > 0.25) writeError("invalid_mp4");
    return output;
  } catch (err) {
    if (err.code === "ENOENT" || err.timedOut) writeError("media_unavailable");
    if (["invalid_mp4", "file_too_large"].includes(err.code)) throw err;
    writeError("invalid_mp4");
  } finally { await rm(dir, { recursive: true, force: true }); }
}

function canonicalizePdf(input) {
  // A PDF is stored byte for byte: the client hashes the file it uploads,
  // so the inbox copy has to be the same bytes.
  if (input.length < 5 || input.subarray(0, 5).toString("latin1") !== "%PDF-") writeError("invalid_pdf");
  return input;
}

// Normalize one uploaded artifact for the given media type.
//
// The validation profile decides what happens to the bytes:
//   png / wav / mp4 — the historical canonicalizers (PNG is re-encoded, WAV is
//                    normalised, MP4 is transcoded) — unchanged behaviour.
//   pdf             — magic-byte check only; the bytes are stored as-is.
//   opaque          — the bytes are stored exactly as they were uploaded.
//                    No transcoding, no unpacking, no conversion.
//
// `validator` is the workspace's choice; when it is omitted the built-in
// default for the type applies (so PNG/WAV/MP4 keep their historical
// treatment and every other type is opaque).
export function normalizeMedia(kind, input, limit, validator) {
  const profile = mediaValidatorFor(kind, validator);
  if (profile === "png") return canonicalizeWorkspacePng(input);
  if (profile === "wav") return canonicalizeWav(input);
  if (profile === "mp4") return canonicalizeMp4(input, limit);
  if (profile === "pdf") return canonicalizePdf(input);
  return input;
}
