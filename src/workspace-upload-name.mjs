import { extname } from "node:path";

export const UPLOAD_NAME_HEADER = "X-Upload-Filename";

// Advisory metadata only. Never use it as a storage path or as a media type.
export function validateUploadName(name, kind) {
  return typeof name === "string" && name.trim() === name && !name.startsWith(".") &&
    Buffer.byteLength(name, "utf8") <= 255 &&
    !/[\\/<>:"|?*\p{Cc}\p{Cf}]/u.test(name) &&
    extname(name).toLowerCase() === "." + kind;
}

export function parseUploadName(header, kind) {
  if (header === undefined) return undefined;
  if (header.length > 765 || !/^(?:[A-Za-z0-9_.!~*'()-]|%[\da-fA-F]{2})+$/.test(header)) return null;
  try {
    const name = decodeURIComponent(header);
    return validateUploadName(name, kind) ? name : null;
  } catch { return null; }
}
