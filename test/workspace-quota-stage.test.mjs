// Regression tests for the P1 quota bypass found after PR #20: quota
// accounting skipped every entry whose name looked like extraction
// bookkeeping (`.cli2mcp-extract-marker` / `.cli2mcp-extract-stage-*`), so a
// downstream CLI could park arbitrary data in a stage-shaped directory and
// never have it counted or evicted.
//
// The fix exempts only the exact staging directory of an in-flight
// extraction; every other stage-shaped file or directory is ordinary
// workspace content and counts toward quota.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readdirSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  callWorkspace,
  enforceQuotas,
  quotaStats,
  resolveWorkspaceConfig,
} from "../src/workspace.mjs";
import { isActiveExtractStage } from "../src/workspace-extract.mjs";

const linux = { skip: process.platform !== "linux" };

function setup(t, cfg = {}) {
  const root = mkdtempSync(join(tmpdir(), "workspace-quota-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = resolveWorkspaceConfig(
    { path: root, allow_extract: true, allow_hidden_files: true, ttl_seconds: 0, ...cfg },
    root,
    { tool_mode: "normal" },
  );
  return { root, runtime };
}

function makeZip(root, filename, entries) {
  const p = spawnSync("python3", ["-I", "-c", `
import json, sys, zipfile
target, raw = sys.argv[1:]
for name, data in json.loads(raw):
    with zipfile.ZipFile(target, 'a', compression=zipfile.ZIP_DEFLATED) as f:
        f.writestr(zipfile.ZipInfo(name, date_time=(2000, 1, 1, 0, 0, 0)), data)
`, join(root, filename), JSON.stringify(entries)], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr || p.error?.message);
}

test("P1: quotaStats counts non-active .cli2mcp-extract-stage-* files and dirs", async t => {
  const { root, runtime } = setup(t);
  writeFileSync(join(root, "keep.txt"), "keep");
  writeFileSync(join(root, ".cli2mcp-extract-stage-rogue-file"), "x".repeat(5_000));
  mkdirSync(join(root, ".cli2mcp-extract-stage-rogue-dir"));
  writeFileSync(join(root, ".cli2mcp-extract-stage-rogue-dir", "payload.bin"), "y".repeat(7_000));

  const stats = await quotaStats(runtime);
  assert.equal(stats.files, 3, "rogue stage-shaped file and directory contents must be counted");
  assert.equal(stats.totalBytes, 4 + 5_000 + 7_000,
    "rogue stage-shaped bytes must count toward totalBytes");
});

test("P1: enforceQuotas evicts content hidden in non-active stage-shaped entries", async t => {
  const { root, runtime } = setup(t, { max_files: 1, cleanup_policy: "oldest_first" });
  const old = new Date(Date.now() - 60_000);
  mkdirSync(join(root, ".cli2mcp-extract-stage-old"), { recursive: true });
  writeFileSync(join(root, ".cli2mcp-extract-stage-old", "a.txt"), "a".repeat(1_000));
  utimesSync(join(root, ".cli2mcp-extract-stage-old", "a.txt"), old, old);
  writeFileSync(join(root, ".cli2mcp-extract-stage-plain"), "b".repeat(1_000));
  utimesSync(join(root, ".cli2mcp-extract-stage-plain"), old, old);
  mkdirSync(join(root, ".cli2mcp-extract-stage-new"), { recursive: true });
  writeFileSync(join(root, ".cli2mcp-extract-stage-new", "c.txt"), "c".repeat(1_000));

  const out = await enforceQuotas(runtime);
  assert.ok(out.deleted >= 2, `stage-shaped entries must be evicted; deleted=${out.deleted}`);

  const stats = await quotaStats(runtime);
  assert.ok(stats.files <= 1, `workspace must be inside max_files after enforcement; files=${stats.files}`);
});

test("P1: only the exact active staging directory is exempt", async t => {
  const { root, runtime } = setup(t, { max_files: 1, cleanup_policy: "oldest_first" });
  const activeDir = join(root, ".cli2mcp-extract-stage-active");
  const otherDir = join(root, ".cli2mcp-extract-stage-other");
  mkdirSync(activeDir);
  mkdirSync(otherDir);
  writeFileSync(join(activeDir, "in-progress.bin"), "a".repeat(1_000));
  const old = new Date(Date.now() - 60_000);
  writeFileSync(join(otherDir, "old-a.bin"), "b".repeat(1_000));
  writeFileSync(join(otherDir, "old-b.bin"), "c".repeat(1_000));
  utimesSync(join(otherDir, "old-a.bin"), old, old);
  utimesSync(join(otherDir, "old-b.bin"), old, old);

  const isActiveStageFn = p => resolve(p) === resolve(activeDir);
  const stats = await quotaStats(runtime, { isActiveStageFn });
  assert.equal(stats.files, 2, "active staging contents are exempt; the other stage dir still counts");

  const out = await enforceQuotas(runtime, { isActiveStageFn });
  assert.equal(out.deleted, 1, "enforcement evicts only the non-active stage-shaped content");
  assert.ok(existsSync(join(activeDir, "in-progress.bin")),
    "the exact active staging directory must never be evicted");
  assert.equal(existsSync(join(otherDir, "old-a.bin")), false,
    "non-active stage-shaped content is evicted when over budget");
});

test("P1: no stage directory is exempt unless an extraction is actually running", () => {
  assert.equal(isActiveExtractStage("/tmp/workspace/.cli2mcp-extract-stage-abc"), false,
    "arbitrary stage-shaped directory must not be treated as an active staging dir");
});

test("P1: a legitimate extraction still publishes and counts toward quota", linux, async t => {
  const { root, runtime } = setup(t, { max_files: 10, max_total_bytes: 1_000_000 });
  const payload = "title,url\nexample,example.test\n";
  makeZip(root, "fixture.zip", [["report.csv", payload]]);

  const result = await callWorkspace(runtime, { subcommand: "extract", path: "fixture.zip", destination: "out" });
  assert.equal(result.files, 1);
  assert.ok(existsSync(join(root, "out", "report.csv")), "extraction must publish its output");

  const stats = await quotaStats(runtime);
  assert.ok(stats.files >= 2, "extracted file and source archive count toward quota");
  assert.ok(stats.totalBytes >= Buffer.byteLength(payload),
    "extracted bytes must be visible to quota accounting");

  const leftovers = readdirSync(root).filter(n => n.toLowerCase().startsWith(".cli2mcp-extract-stage-"));
  assert.deepEqual(leftovers, [], "no staging directory may leak after a successful extraction");
});
