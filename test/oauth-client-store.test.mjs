import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openOAuthClientStore } from '../src/oauth-client-store.mjs';

test('OAuth client store removes expired registrations and rejects corrupt files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oauth-store-'));
  const storePath = join(directory, 'clients.json');
  try {
    writeFileSync(storePath, JSON.stringify({
      formatVersion: 1,
      clients: [{
        clientId: 'client_expired', clientName: 'expired',
        redirectUris: ['https://client.example/callback'], issuedAt: 1,
      }],
    }));
    const store = openOAuthClientStore(storePath, { maxAgeDays: 1, now: 2 * 86400_000 });
    assert.equal(store.clients.size, 0);
    assert.deepEqual(JSON.parse(readFileSync(storePath, 'utf8')).clients, []);

    writeFileSync(storePath, '{broken');
    assert.throws(() => openOAuthClientStore(storePath), /cannot read valid data/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('OAuth client store fails initialization when its parent path is not a directory', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oauth-store-'));
  const parentFile = join(directory, 'not-a-directory');
  writeFileSync(parentFile, '');
  try {
    assert.throws(() => openOAuthClientStore(join(parentFile, 'clients.json')), /cannot initialize/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('OAuth client store rejects a read-only parent without changing existing data', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join('/tmp', 'oauth-store-readonly-'));
  const storePath = join(directory, 'clients.json');
  const original = JSON.stringify({ formatVersion: 1, clients: [] }, null, 2) + '\n';
  try {
    writeFileSync(storePath, original, { mode: 0o600 });
    const modulePath = join(directory, 'oauth-client-store.mjs');
    copyFileSync(new URL('../src/oauth-client-store.mjs', import.meta.url), modulePath);
    // Permit an unprivileged child to traverse the isolated test directory.
    chmodSync(directory, 0o755);
    chmodSync(storePath, 0o600);
    chmodSync(directory, 0o555);
    const setup = process.getuid?.() === 0
      ? 'process.setgroups([]); process.setgid(65534); process.setuid(65534);'
      : '';
    const source = `import { openOAuthClientStore } from ${JSON.stringify(pathToFileURL(modulePath).href)}; ${setup} openOAuthClientStore(${JSON.stringify(storePath)});`;
    // Start Node before dropping privileges so root-only Node installs are supported.
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, 'initialization must fail when persistence cannot create and rename');
    assert.match(result.stderr, /cannot create and atomically replace files/);
    assert.equal(readFileSync(storePath, 'utf8'), original);
  } finally {
    chmodSync(directory, 0o755);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('OAuth client store restricts existing file permissions before loading it', { skip: process.platform === 'win32' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'oauth-store-'));
  const storePath = join(directory, 'clients.json');
  try {
    writeFileSync(storePath, JSON.stringify({ formatVersion: 1, clients: [] }), { mode: 0o666 });
    chmodSync(storePath, 0o644);
    openOAuthClientStore(storePath);
    assert.equal(statSync(storePath).mode & 0o777, 0o600);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('OAuth client store rejects malformed client names without changing persisted data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'oauth-store-'));
  const storePath = join(directory, 'clients.json');
  try {
    const store = openOAuthClientStore(storePath);
    const original = readFileSync(storePath, 'utf8');
    assert.throws(() => store.save('client_test', { clientName: { invalid: true }, redirectUris: ['https://client.example/callback'] }), /Invalid OAuth client registration/);
    assert.throws(() => store.save('client_test', { clientName: 'x'.repeat(129), redirectUris: ['https://client.example/callback'] }), /Invalid OAuth client registration/);
    assert.equal(readFileSync(storePath, 'utf8'), original);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
