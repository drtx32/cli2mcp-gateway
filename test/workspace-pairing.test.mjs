import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspacePairing } from "../src/workspace-pairing.mjs";

test("only exchanges a grant once and restricts token to the authorized workspace", () => {
  const p = createWorkspacePairing();
  const { code } = p.issue("wechat");
  assert.match(code, /^\d{8}$/);
  const { token, clientId } = p.exchange(code);
  assert.equal(p.authorize(token, "wechat").clientId, clientId);
  assert.equal(p.authorize(token, "other"), null);
  assert.deepEqual(p.exchange(code), { error: "invalid_code" });
  assert.equal(p.authorize(code, "wechat"), null);
  assert.equal(p.revoke(clientId), true);
  assert.equal(p.authorize(token, "wechat"), null);
  assert.equal(p.revoke(clientId), false);
});

test("expired grants and clients do not authorize", () => {
  let now = 100;
  const p = createWorkspacePairing({ clock: () => now, codeTTL: 10, tokenTTL: 20 });
  const first = p.issue("a").code;
  now += 10;
  assert.equal(p.exchange(first).error, "invalid_code");
  const { token } = p.exchange(p.issue("b").code);
  now += 20;
  assert.equal(p.authorize(token, "b"), null);
});

test("repeated invalid exchanges are throttled and a valid grant is not lost", () => {
  let now = 100;
  const p = createWorkspacePairing({ clock: () => now, codeTTL: 180_000, attemptsPerMinute: 2 });
  const { code } = p.issue("wechat");
  assert.equal(p.exchange("invalid").error, "invalid_code");
  assert.equal(p.exchange("invalid").error, "invalid_code");
  assert.equal(p.exchange(code).error, "rate_limited");
  now += 60_000;
  assert.ok(p.exchange(code).token);
});

test("caller cannot mutate scope, and client saturation does not consume a grant", () => {
  const p = createWorkspacePairing({ maxClients: 1 });
  const { token, clientId } = p.exchange(p.issue("a").code);
  p.authorize(token).workspace = "b";
  assert.equal(p.authorize(token, "b"), null);
  const { code } = p.issue("b");
  assert.equal(p.exchange(code).error, "client_limit");
  p.revoke(clientId);
  assert.equal(p.exchange(code).workspace, "b");
});
