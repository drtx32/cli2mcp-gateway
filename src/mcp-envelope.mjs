/**
 * Parse an MCP result envelope only when the complete trimmed stdout is one.
 * Any diagnostics or other text around a JSON object are left untouched.
 */
export function parseMcpEnvelope(text) {
  const candidate = String(text ?? "").trim();
  if (!candidate) return null;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    // A malformed envelope beginning with its discriminator is an explicit
    // protocol error; arbitrary diagnostic output remains ordinary text.
    if (/^\{\s*"isMcpEnvelope"\s*:\s*true\b/.test(candidate)) {
      const malformed = new Error("Malformed MCP result envelope");
      malformed.code = "invalid_mcp_envelope";
      malformed.cause = error;
      throw malformed;
    }
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.isMcpEnvelope !== true) {
    return null;
  }
  if (!parsed.result || typeof parsed.result !== "object" || Array.isArray(parsed.result)) {
    throw invalidEnvelope("MCP envelope result must be an object");
  }
  const result = parsed.result;
  if (result.content !== undefined && !Array.isArray(result.content)) {
    throw invalidEnvelope("MCP envelope content must be an array");
  }
  if (Array.isArray(result.content)) {
    result.content.forEach((block, index) => validateContentBlock(block, index));
  }
  if (result.structuredContent !== undefined && !isPlainObject(result.structuredContent)) {
    throw invalidEnvelope("MCP envelope structuredContent must be an object");
  }
  if (result.isError !== undefined && typeof result.isError !== "boolean") {
    throw invalidEnvelope("MCP envelope isError must be a boolean");
  }
  if (!result.content?.length && result.structuredContent === undefined && !result.isError) {
    return {
      content: [{ type: "text", text: "MCP envelope contained no content; retry with a narrower request." }],
      structuredContent: { error: "empty_mcp_result", recoverable: true },
      isError: true,
    };
  }
  return {
    content: result.content || [],
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    isError: Boolean(result.isError),
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateContentBlock(block, index) {
  if (!isPlainObject(block) || typeof block.type !== "string") {
    throw invalidEnvelope(`MCP envelope content[${index}] must be a content block object`);
  }
  switch (block.type) {
    case "text":
      if (typeof block.text !== "string") {
        throw invalidEnvelope(`MCP envelope content[${index}] text block must have a string text`);
      }
      break;
    case "image":
    case "audio":
      if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
        throw invalidEnvelope(`MCP envelope content[${index}] ${block.type} block must have string data and mimeType`);
      }
      break;
    case "resource":
      validateResourceContents(block.resource, index);
      break;
    case "resource_link":
      validateResourceLink(block, index);
      break;
    default:
      throw invalidEnvelope(`MCP envelope content[${index}] has unsupported type "${block.type}"`);
  }
}

// MCP 2025-03-26 EmbeddedResource: a TextResourceContents or
// BlobResourceContents object, discriminated by `text` vs `blob`.
function validateResourceContents(resource, index) {
  if (!isPlainObject(resource)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource block must have a resource object`);
  }
  if (!isNonEmptyString(resource.uri)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource must have a non-empty string uri`);
  }
  const hasText = resource.text !== undefined;
  const hasBlob = resource.blob !== undefined;
  if (hasText === hasBlob) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource must contain exactly one of text or blob`);
  }
  if (hasText && typeof resource.text !== "string") {
    throw invalidEnvelope(`MCP envelope content[${index}] resource text must be a string`);
  }
  if (hasBlob && typeof resource.blob !== "string") {
    throw invalidEnvelope(`MCP envelope content[${index}] resource blob must be a base64 string`);
  }
  if (resource.mimeType !== undefined && typeof resource.mimeType !== "string") {
    throw invalidEnvelope(`MCP envelope content[${index}] resource mimeType must be a string`);
  }
  if (resource._meta !== undefined && !isPlainObject(resource._meta)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource _meta must be an object`);
  }
}

// MCP 2025-03-26 ResourceLink: required uri/name plus typed optional fields.
function validateResourceLink(block, index) {
  if (!isNonEmptyString(block.uri) || !isNonEmptyString(block.name)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource_link must have non-empty string uri and name`);
  }
  const stringFields = ["description", "mimeType", "title"];
  for (const field of stringFields) {
    if (block[field] !== undefined && typeof block[field] !== "string") {
      throw invalidEnvelope(`MCP envelope content[${index}] resource_link ${field} must be a string`);
    }
  }
  if (block.size !== undefined && (typeof block.size !== "number" || !Number.isFinite(block.size) || block.size < 0)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource_link size must be a non-negative finite number`);
  }
  if (block.annotations !== undefined && !isPlainObject(block.annotations)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource_link annotations must be an object`);
  }
  if (block._meta !== undefined && !isPlainObject(block._meta)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource_link _meta must be an object`);
  }
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function invalidEnvelope(message) {
  const error = new Error(message);
  error.code = "invalid_mcp_envelope";
  return error;
}
