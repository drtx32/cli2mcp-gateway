import test from "node:test";
import assert from "node:assert/strict";
import { adaptCliResponse } from "../src/response-adapter.mjs";

const fail = (code, message, details = {}) => ({
  isError: true, code, content: [{ type: "text", text: message }], ...details,
});

test("auto preserves legacy plain text and complete native envelope behavior", () => {
  const plain = adaptCliResponse({ text: "{\"a\":1}", fail });
  assert.deepEqual(plain, { content: [{ type: "text", text: "{\"a\":1}" }] });
  const envelopeText = JSON.stringify({
    isMcpEnvelope: true,
    result: { content: [{ type: "image", mimeType: "image/png", data: "AA==" }], structuredContent: { ok: true } },
  });
  const envelope = adaptCliResponse({ text: envelopeText, responseMode: "auto", fail });
  assert.deepEqual(envelope.content, [{ type: "image", mimeType: "image/png", data: "AA==" }]);
  assert.deepEqual(envelope.structuredContent, { ok: true });
});

test("opt-in auto JSON adapts complete JSON values while leaving mixed text alone", () => {
  for (const value of [{ content: "business", nested: ["🌱"] }, [1, null], "scalar", 3, true, null]) {
    const text = JSON.stringify(value);
    const result = adaptCliResponse({ text, autoJson: true, fail });
    assert.deepEqual(result.content, [{ type: "text", text }]);
    assert.deepEqual(result.structuredContent, { data: value });
  }
  const mixed = "diagnostic\n{\"ok\":true}";
  assert.deepEqual(adaptCliResponse({ text: mixed, autoJson: true, fail }), {
    content: [{ type: "text", text: mixed }],
  });
  assert.equal(adaptCliResponse({ text: "bad", autoJson: true, legacyJsonOutput: true, fail }).code, "invalid_json");
  const envelopeText = JSON.stringify({ isMcpEnvelope: true, result: { content: [{ type: "image", mimeType: "image/png", data: "AA==" }] } });
  assert.deepEqual(adaptCliResponse({ text: envelopeText, autoJson: true, fail }).content,
    [{ type: "image", mimeType: "image/png", data: "AA==" }]);
});

test("text explicitly keeps ordinary JSON as text while native envelopes still win", () => {
  const text = '{"content":"business"}';
  assert.deepEqual(adaptCliResponse({ text, responseMode: "text", fail }), {
    content: [{ type: "text", text }],
  });
});

test("structured wraps every JSON value in a stable object and retains exact text", () => {
  for (const value of [{ content: "x", nested: ["🌱"] }, [1, null], "word", 3, true, null]) {
    const text = JSON.stringify(value);
    const result = adaptCliResponse({ text, responseMode: "structured", fail });
    assert.deepEqual(result.content, [{ type: "text", text }]);
    assert.deepEqual(result.structuredContent, { data: value });
  }
  assert.equal(adaptCliResponse({ text: "not json", responseMode: "structured", fail }).code, "invalid_json");
});

test("mcp requires a complete native envelope, and malformed envelope remains an error", () => {
  assert.equal(adaptCliResponse({ text: "plain", responseMode: "mcp", fail }).code, "mcp_envelope_required");
  assert.equal(adaptCliResponse({ text: '{"isMcpEnvelope":true', responseMode: "text", fail }).code, "invalid_mcp_envelope");
});

test("legacy JSON validation applies only in auto mode", () => {
  assert.equal(adaptCliResponse({ text: "bad", responseMode: "auto", legacyJsonOutput: true, fail }).code, "invalid_json");
  assert.deepEqual(adaptCliResponse({ text: "bad", responseMode: "text", legacyJsonOutput: true, fail }), {
    content: [{ type: "text", text: "bad" }],
  });
});

test("unknown response modes fail closed", () => {
  assert.equal(adaptCliResponse({ text: "x", responseMode: "image", fail }).code, "invalid_response_mode");
});


test("malformed native envelope blocks are rejected instead of emitted downstream", () => {
  const badResults = [
    { content: [null] },
    { content: [{ type: "text" }] },
    { content: [{ type: "text", text: 1 }] },
    { content: [{ type: "image", data: "AA==" }] },
    { content: [{ type: "resource", resource: null }] },
    { content: [{ type: "resource", resource: {} }] },
    { content: [{ type: "resource", resource: { uri: 3 } }] },
    { content: [{ type: "resource", resource: { uri: "file:///x" } }] },
    { content: [{ type: "resource", resource: { uri: "file:///x", text: 5 } }] },
    { content: [{ type: "resource", resource: { uri: "file:///x", blob: 5 } }] },
    { content: [{ type: "resource", resource: { uri: "file:///x", text: "a", blob: "AA==" } }] },
    { content: [{ type: "resource", resource: { uri: "file:///x", text: "a", mimeType: 5 } }] },
    { content: [{ type: "resource_link", uri: "file:///x" }] },
    { content: [{ type: "resource_link", uri: "", name: "x" }] },
    { content: [{ type: "resource_link", uri: 5, name: "x" }] },
    { content: [{ type: "resource_link", uri: "file:///x", name: "x", mimeType: 4 }] },
    { content: [{ type: "resource_link", uri: "file:///x", name: "x", size: "4" }] },
    { content: [{ type: "resource_link", uri: "file:///x", name: "x", size: -1 }] },
    { content: [{ type: "resource_link", uri: "file:///x", name: "x", annotations: { priority: 2 } }] },
    { content: [{ type: "text", text: "x", annotations: { audience: ["operator"] } }] },
    { content: [{ type: "image", data: "not base64!", mimeType: "image/png" }] },
    { content: [{ type: "unknown_block", text: "x" }] },
    { content: [], structuredContent: [] },
    { content: [], structuredContent: "not-an-object" },
    { content: [], isError: "yes" },
  ];
  for (const result of badResults) {
    const text = JSON.stringify({ isMcpEnvelope: true, result });
    const out = adaptCliResponse({ text, fail });
    assert.equal(out.code, "invalid_mcp_envelope", `must reject ${JSON.stringify(result)}`);
    assert.equal(out.stdout, text, "rejected envelope must preserve the original stdout");
  }
});

test("valid typed native envelope blocks still pass through", () => {
  const result = {
    content: [
      { type: "text", text: "ok" },
      { type: "image", data: "AQID", mimeType: "image/png" },
      { type: "audio", data: "AQID", mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///x", text: "y", mimeType: "text/plain" } },
      { type: "resource", resource: { uri: "file:///z", blob: "AA==", mimeType: "application/octet-stream" } },
      { type: "resource_link", uri: "file:///x", name: "", mimeType: "text/plain", size: 1, title: "Display label", description: "d",
        annotations: { priority: 0.5, audience: ["assistant"], "example/hint": true },
        _meta: { "example/source": "gateway-fixture" }, "example/extension": { keep: true } },
    ],
    structuredContent: { ok: true },
  };
  const out = adaptCliResponse({
    text: JSON.stringify({ isMcpEnvelope: true, result }), fail,
  });
  assert.deepEqual(out, { ...result, isError: false });
});

test("auto adaptation skips lossy numbers instead of corrupting structuredContent", () => {
  for (const text of ['{"n":9007199254740993}', '{"n":-9007199254740993}', '{"n":1e400}', '{"n":-1e400}']) {
    const out = adaptCliResponse({ text, autoJson: true, fail });
    assert.deepEqual(out, { content: [{ type: "text", text }] },
      `lossy payload ${text} must remain text-only`);
  }
  const safeText = '{"n":9007199254740991,"m":1.5}';
  assert.deepEqual(adaptCliResponse({ text: safeText, autoJson: true, fail }).structuredContent,
    { data: { n: 9007199254740991, m: 1.5 } });
  const stringText = '{"s":"9007199254740993"}';
  assert.deepEqual(adaptCliResponse({ text: stringText, autoJson: true, fail }).structuredContent,
    { data: { s: "9007199254740993" } });
});

test("explicit JSON request failures keep the original stdout", () => {
  const text = "CLI said: not json";
  const structured = adaptCliResponse({ text, responseMode: "structured", fail });
  assert.equal(structured.code, "invalid_json");
  assert.equal(structured.stdout, text);
  const legacy = adaptCliResponse({ text, responseMode: "auto", legacyJsonOutput: true, fail });
  assert.equal(legacy.code, "invalid_json");
  assert.equal(legacy.stdout, text);
});
