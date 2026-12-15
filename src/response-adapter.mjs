import { parseMcpEnvelope } from "./mcp-envelope.mjs";

/**
 * Detect JSON number literals that JavaScript cannot represent faithfully.
 * `JSON.parse` turns integers beyond 2^53 into a neighbouring double and
 * overflows e.g. 1e400 to Infinity (which MCP serializes as null). Auto
 * adaptation must not publish such a lossy structured copy next to the
 * untouched text block.
 */
export function hasLossyJsonNumbers(text) {
  const source = String(text ?? "");
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch !== "-" && ch !== "0" && (ch < "1" || ch > "9")) continue;
    // JSON numbers only start a token at a value position; matching the
    // greedy literal here is sufficient because the surrounding parse already
    // validated the document as JSON.
    number.lastIndex = i;
    const match = number.exec(source);
    if (!match) continue;
    const literal = match[0];
    const value = Number(literal);
    if (!Number.isFinite(value)) return true;
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return true;
    i += literal.length - 1;
  }
  return false;
}

/** Adapt one already-executed CLI stdout value. Never replays the command. */
export function adaptCliResponse({ text, responseMode = "auto", legacyJsonOutput = false, autoJson = false, fail }) {
  if (!["auto", "text", "structured", "mcp"].includes(responseMode)) {
    return fail("invalid_response_mode", "responseMode must be auto, text, structured, or mcp.");
  }
  let envelope;
  try {
    envelope = parseMcpEnvelope(text);
  } catch {
    return fail("invalid_mcp_envelope", "Command returned a malformed MCP result envelope.", { stdout: text });
  }

  // A complete native envelope takes precedence in every mode so its typed
  // blocks (including images) and error/structured fields remain intact.
  if (envelope) return envelope;

  if (responseMode === "mcp") {
    return fail("mcp_envelope_required", "responseMode=mcp requires one complete native MCP result envelope.");
  }
  if (responseMode === "structured") {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Structured output was explicitly requested, so malformed JSON is an
      // error — but keep the original stdout so the caller can still see what
      // the CLI actually printed instead of losing it behind a generic message.
      return fail("invalid_json", "responseMode=structured requires valid JSON stdout.", { stdout: text });
    }
    return {
      content: [{ type: "text", text }],
      structuredContent: { data: parsed },
    };
  }
  if (responseMode === "auto" && (legacyJsonOutput || autoJson)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (legacyJsonOutput) {
        return fail("invalid_json", "Command was asked for JSON but returned malformed JSON.", { stdout: text });
      }
      // Opt-in auto detection is deliberately conservative: mixed/plain text
      // remains text. A malformed payload is an error only when the CLI args
      // explicitly requested JSON, preserving that existing contract.
      return { content: [{ type: "text", text }] };
    }
    // Never publish a lossy structured twin: unsafe integers and non-finite
    // numbers would differ from the retained text. Fall back to text instead.
    if (autoJson && !hasLossyJsonNumbers(text)) {
      return { content: [{ type: "text", text }], structuredContent: { data: parsed } };
    }
  }
  return { content: [{ type: "text", text }] };
}
