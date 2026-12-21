import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, utimes } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { resolveWorkspaceConfig, startWorkspaceMaintenance } from "../src/workspace.mjs";
import { configureWorkspaceTransfer, TRANSFER_PATH } from "../src/workspace-transfer.mjs";
import { fixturePng } from "../test-fixtures/workspace-png.mjs";

async function roots(t) {
  const root = await mkdtemp(join(tmpdir(), "gw-maintenance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return realpathSync(root);
}

function manualTimer() {
  const pending = new Set();
  return {
    schedule: (cb, interval) => {
      assert.equal(interval, 60_000);
      const timer = { cb, unref() {} };
      pending.add(timer);
      return timer;
    },
    unschedule: timer => pending.delete(timer),
    get count() { return pending.size; },
    fire() {
      assert.equal(pending.size, 1);
      const timer = pending.values().next().value;
      pending.delete(timer);
      timer.cb();
    },
  };
}

test("periodic maintenance deduplicates roots and drains without overlapping or rearming", async t => {
  const parent = await roots(t);
  const a = resolveWorkspaceConfig({ path: "a" }, parent);
  const b = resolveWorkspaceConfig({ path: "b" }, parent);
  const timers = manualTimer();
  const calls = [];
  let finish;
  const maintenance = startWorkspaceMaintenance([a, { ...a }, b], {
    schedule: timers.schedule,
    unschedule: timers.unschedule,
    sweep: async runtime => {
      calls.push(runtime.root);
      if (calls.length === 1) await new Promise(done => { finish = done; });
    },
  });
  timers.fire();
  assert.equal(timers.count, 0);
  assert.deepEqual(calls, [a.root]);
  finish();
  await setImmediate();
  assert.deepEqual(calls, [a.root, b.root]);
  assert.equal(timers.count, 1);
  timers.fire();
  await maintenance.close();
  assert.equal(timers.count, 0);
});

test("maintenance drains an active pass on shutdown without starting the next root", async t => {
  const parent = await roots(t);
  const a = resolveWorkspaceConfig({ path: "a" }, parent);
  const b = resolveWorkspaceConfig({ path: "b" }, parent);
  const timers = manualTimer();
  const calls = [];
  let finish;
  const maintenance = startWorkspaceMaintenance([a, b], {
    schedule: timers.schedule,
    unschedule: timers.unschedule,
    sweep: async runtime => {
      calls.push(runtime.root);
      await new Promise(done => { finish = done; });
    },
  });
  timers.fire();
  let drained = false;
  const closing = maintenance.close().then(() => { drained = true; });
  await setImmediate();
  assert.equal(drained, false);
  finish();
  await closing;
  assert.deepEqual(calls, [a.root]);
  assert.equal(timers.count, 0);
});

test("conflicting policies on a canonical workspace root never schedule a destructive sweep", async t => {
  const parent = await roots(t);
  const a = resolveWorkspaceConfig({ path: "a" }, parent);
  const timers = manualTimer();
  const errors = [];
  const maintenance = startWorkspaceMaintenance([a, { ...a, ttlSeconds: 1 }], {
    schedule: timers.schedule,
    onError: (root, error) => errors.push([root, error.message]),
  });
  assert.equal(timers.count, 0);
  assert.match(errors[0][1], /conflicting cleanup policies/);
  assert.equal(errors[0][0], a.root);
  await maintenance.close();
});

test("maintenance leaves nested configured workspaces to explicit operator cleanup", async t => {
  const parent = await roots(t);
  const a = resolveWorkspaceConfig({ path: "a" }, parent);
  const b = resolveWorkspaceConfig({ path: "a/nested" }, parent);
  const timers = manualTimer();
  const errors = [];
  const maintenance = startWorkspaceMaintenance([a, b], {
    schedule: timers.schedule,
    onError: (root, error) => errors.push([root, error.message]),
  });
  assert.equal(timers.count, 0);
  assert.deepEqual(errors.map(([root]) => root), [a.root, b.root]);
  assert.ok(errors.every(([, error]) => error.includes("overlapping workspace roots")));
  await maintenance.close();
});

test("a replaced workspace root is not swept", async t => {
  const parent = await roots(t);
  const a = resolveWorkspaceConfig({ path: "a" }, parent);
  await rename(a.root, join(parent, "old"));
  await mkdir(a.root);
  const timers = manualTimer();
  const errors = [];
  const maintenance = startWorkspaceMaintenance([a], {
    schedule: timers.schedule,
    sweep: () => assert.fail("replaced root must never be swept"),
    onError: (root, error) => errors.push([root, error.message]),
  });
  timers.fire();
  await maintenance.close();
  assert.deepEqual(errors, [[a.root, "configured workspace root changed"]]);
});

test("expired transfer files stay on disk and count toward admission until Gateway maintenance", {
  skip: process.getuid?.() === 0 || process.platform === "win32",
}, async t => {
  const parent = await roots(t);
  // Generic expiry is disabled. Inbox objects still have their own 24h TTL.
  const runtime = resolveWorkspaceConfig({ path: "a", allow_upload: true, ttl_seconds: 0, max_files: 1 }, parent);
  const app = express();
  const transfer = await configureWorkspaceTransfer(app, { a: runtime }, {});
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => transfer.close());
  const url = `http://127.0.0.1:${server.address().port}${TRANSFER_PATH}/upload`;
  const post = () => {
    const { token } = transfer.issueUploadTicket("a", "png");
    return fetch(url, { method: "POST", headers: {
      Authorization: "Bearer " + token, "Content-Type": "application/octet-stream",
    }, body: fixturePng() });
  };
  const first = await post();
  assert.equal(first.status, 201);
  const file = join(runtime.root, (await first.json()).path);
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  await utimes(file, twoDaysAgo, twoDaysAgo);
  const capacity = await post();
  assert.equal(capacity.status, 413);
  assert.equal((await capacity.json()).error, "inbox_quota");
  assert.ok((await readFile(file)).length > 0);

  await transfer.maintainWorkspace(runtime);
  assert.deepEqual(await readdir(join(runtime.root, "gateway-uploads")), []);
  const replacement = await post();
  assert.equal(replacement.status, 201);
  await replacement.arrayBuffer();
});
