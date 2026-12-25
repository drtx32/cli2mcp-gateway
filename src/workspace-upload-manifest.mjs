// The manifest that accompanies a staged upload file.
//
// The Gateway stages uploaded bytes under a generated name
// (<owner>--<id>.<type>). The manifest keeps what the bytes cannot: the
// upload id, the upload date and the original file name the client sent, so
// a workspace that consumes the staged file (an IMA inbox, for example) can
// map it onto that original name — with the original bytes — instead of the
// generated staging name.
//
// The manifest is Gateway bookkeeping, not workspace content: it never
// counts against the workspace quota and it expires together with the file
// it describes.
export const MANIFEST_SUFFIX = ".meta";

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const UPLOAD_MANIFEST_RE = new RegExp(
  "^" + UUID + "--" + UUID + "\\.[a-z0-9_+-]+" + escapeRe(MANIFEST_SUFFIX) + "$",
);

export function isUploadManifestName(name) {
  return typeof name === "string" && UPLOAD_MANIFEST_RE.test(name);
}
