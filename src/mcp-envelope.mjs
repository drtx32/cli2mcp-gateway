import { ContentBlockSchema } from "@modelcontextprotocol/sdk/types.js";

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
  // Validate with the same schema as MCP clients, without replacing the input.
  // Re-emitting the decoded schema can strip optional extension fields.
  if (!ContentBlockSchema.safeParse(block).success) {
    throw invalidEnvelope(`MCP envelope content[${index}] is not a valid content block`);
  }
  // The SDK represents these fields with generic strings, numbers and a loose
  // union. Retain the gateway checks for empty URIs, negative byte counts, and
  // embedded resources that supply both a text and a binary body.
  if (block.type === "resource_link" && (!block.uri || block.size < 0)) {
    throw invalidEnvelope(`MCP envelope content[${index}] resource link has an invalid uri or size`);
  }
  if (block.type === "resource" && (!block.resource.uri ||
      (block.resource.text !== undefined && block.resource.blob !== undefined))) {
    throw invalidEnvelope(`MCP envelope content[${index}] embedded resource has an invalid uri or body`);
  }
}

function invalidEnvelope(message) {
  const error = new Error(message);
  error.code = "invalid_mcp_envelope";
  return error;
}
