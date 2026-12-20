// Workspace pairing only; deliberately independent of MCP authentication.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";

const digest = (value) => createHash("sha256").update(value).digest("hex");

export function createWorkspacePairing({
  clock = Date.now,
  codeTTL = 5 * 60_000,
  tokenTTL = 24 * 60 * 60_000,
  maxGrants = 32,
  maxClients = 128,
  attemptsPerMinute = 40,
} = {}) {
  for (const value of [codeTTL, tokenTTL, maxGrants, maxClients, attemptsPerMinute]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("invalid pairing limit");
  }
  const grants = new Map();
  const clients = new Map();
  const hashesById = new Map();
  let attempts = [];

  function removeClient(hash) {
    const entry = clients.get(hash);
    if (!entry) return false;
    clients.delete(hash);
    hashesById.delete(entry.clientId);
    return true;
  }

  function sweep(now) {
    for (const [code, grant] of grants) if (grant.expiresAt <= now) grants.delete(code);
    for (const [hash, client] of clients) if (client.expiresAt <= now) removeClient(hash);
  }

  return {
    // Call from a local administrator control path only. Workspace existence
    // and opt-in must already have been checked by the caller.
    issue(workspace) {
      if (typeof workspace !== "string" || !workspace.trim() || workspace.length > 128) {
        throw new TypeError("invalid workspace");
      }
      const now = clock();
      sweep(now);
      if (grants.size >= maxGrants) throw new Error("too many active pairing codes");
      let code, hash;
      do {
        code = String(randomInt(100_000_000)).padStart(8, "0");
        hash = digest(code);
      } while (grants.has(hash));
      const expiresAt = now + codeTTL;
      grants.set(hash, { workspace, expiresAt });
      return { code, expiresAt };
    },
    exchange(code) {
      const now = clock();
      attempts = attempts.filter((attempt) => attempt > now - 60_000);
      if (attempts.length >= attemptsPerMinute) return { error: "rate_limited" };
      attempts.push(now);
      if (typeof code !== "string" || !/^\d{8}$/.test(code)) return { error: "invalid_code" };
      sweep(now);
      const hash = digest(code);
      const grant = grants.get(hash);
      if (!grant) return { error: "invalid_code" };
      if (clients.size >= maxClients) return { error: "client_limit" };
      // Synchronous consumption: an overlapping exchange cannot read this grant twice.
      grants.delete(hash);
      const token = randomBytes(32).toString("base64url");
      const client = {
        clientId: randomUUID(),
        workspace: grant.workspace,
        expiresAt: now + tokenTTL,
      };
      const tokenHash = digest(token);
      clients.set(tokenHash, client);
      hashesById.set(client.clientId, tokenHash);
      return { ...client, token };
    },
    authorize(token, workspace) {
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const hash = digest(token);
      const client = clients.get(hash);
      if (!client) return null;
      if (client.expiresAt <= clock()) {
        removeClient(hash);
        return null;
      }
      if (workspace !== undefined && workspace !== client.workspace) return null;
      return { ...client };
    },
    revoke(clientId) {
      return removeClient(hashesById.get(clientId));
    },
  };
}
