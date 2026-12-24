# Proposal: scoped Bearer credential lifecycle

**Status:** draft for discussion; no implementation, rollout, or compatibility changes yet.

## Problem

A shared MCP gateway must support both a single consumer and multiple independent
consumers. For example, a colleague and an automated assistant access the same
publishing-service Box, but their allowed CLI actions and Workspace permissions
differ. Their credentials must also be independently revocable.

The current `auth.operation_policies_file` already enforces per-token operation
and Workspace grants and stores SHA-256 hashes. Reissuing a token manually in the
policy file while leaving an old plaintext export behind can make an apparently
valid configuration fail authentication. This is an operator lifecycle problem,
not a reason to add another authentication path.

## Decisions

- A scoped Box with one consumer has one policy entry. With several consumers,
  the same schema has several entries, each with a stable unique name and an
  independently generated credential. No separate single-consumer mechanism is
  needed for scoped Boxes.
- The configured operation-policy file is the **only** authoritative source of
  scoped authentication and authorization. It stores SHA-256 hashes, never raw
  Bearer values. A legacy shared `MCP_TOKEN` must not grant fallback access when
  operation policies are enabled.
- The consumer retains the raw credential in its own credential store. An
  explicit one-time private export is an issuance artifact, not a second
  server-side registry. Never assume a file named `mcp-token` still matches a
  policy. Never use the hash itself as a Bearer token.
- Preserve the existing exact CLI command paths, typed arguments, Workspace
  operations and direct-MCP tool grants. Administrative names are labels, not a
  claim about a caller's human identity. No scope broadening on rotation.
- The existing pair/client protocol and one-time Workspace transfer (including
  independently authorized source and destination) are not replaced or given
  ambient authority. No new OAuth provider, port, listener, web admin dashboard,
  or permanent cross-Box trust is required.

## Proposed server CLI (interface to review)

Use the existing server command hierarchy; exact flags should follow current
CLI conventions. Resolve the explicitly selected Box's active
`auth.operation_policies_file` instead of creating an unrelated policy file.

| Operation | Proposed command shape | Semantics |
|---|---|---|
| Issue | `server token issue --box BOX --name PRINCIPAL --policy-file GRANTS --out FILE` | Generate an independent high-entropy token; add the named policy; deliver the raw token once using an explicit private output. No default plaintext file or token in logs. |
| List | `server token list --box BOX` | Names, status, and scopes; not token values or hashes. |
| Inspect | `server token get --box BOX --name PRINCIPAL` | Effective grants without credential material. |
| Update scope | `server token update --box BOX --name PRINCIPAL --policy-file GRANTS` | Update only grants, preserving the existing credential hash. Present the grant diff. |
| Rotate | `server token rotate --box BOX --name PRINCIPAL --out FILE` | Replace only that credential's hash; retain all grants. Old credentials fail after activation; other principals are unchanged. |
| Revoke | `server token revoke --box BOX --name PRINCIPAL` | Remove only that policy entry after explicit confirmation; invalidate its authority. |
| Verify | `server token check --box BOX --name PRINCIPAL --token-file FILE` | Locally compare the input credential hash with the named policy, report only match/non-match; never echo secret. |

`GRANTS` uses the current operation policy's `cli`, `workspace`,
`mcp_tools` (and existing transfer-related fields when supported); it must not
accept caller-supplied identity/hash overrides. Reuse current parsing and
validation, and maintain unknown supported policy fields during credential-only
operations. Exact flags, output/delivery mechanism, and service activation hooks
are proposed, not existing commands.

## Consistency and security

1. Read and validate the exact active configuration and policy path; refuse an
   unscoped/invalid Box, ambiguous principal, duplicate name/hash, or a stale
   concurrent edit. Maintain per-policy locking or compare-and-swap.
2. Use secure random generation and existing hash verification. Do not expose
   raw tokens in process arguments, command output by default, logs, error
   messages, audit, or Git. Any requested private export must be newly created
   with restricted permissions, protected from symlink/overwrite races.
3. Prepare and validate the complete replacement policy before activation.
   Write in the same directory, preserve approved owner/group/mode, atomically
   replace, and coordinate with the current runtime reload/reconnect contract.
   If delivery to the intended consumer fails, do not claim activation/delivery;
   fail closed or provide an explicit safe staged recovery. Test interruption
   and concurrent updates. Do not silently reactivate a revoked token.
4. Document the required reload/restart and reconnect behavior honestly.
   Rotate/revoke must cut off new sessions and invalidate affected existing
   sessions and pending authorizations according to the current security model.
   Do not restart unrelated Boxes or interrupt other users unnecessarily.
5. Access to lifecycle commands is an operator privilege, not a new MCP tool
   exposed to an Agent. Keep metadata-only audit entries (operation, principal,
   Box, outcome, time); never log bearer values.

## Compatibility/migration

- Keep current legacy shared-token mode when no operation-policy file is
  explicitly configured. It is a separate legacy compatibility feature, not
  the scoped single-consumer implementation.
- Reuse the current operation policies implementation from main
  (`docs/operation-policies.md`). Older draft PR #24 and issue #23 contain prior
  signing/permission workflow ideas, but their `bearer_policies_file` schema and
  tool-name grants must not be merged/migrated blindly. Do not reuse an old
  broad `run` grant as a broad operation scope.
- Before consolidating a live Box, verify all credentials/scopes and consumer
  ownership; preserve valid working credentials. A stale plaintext export is
  not automatically authoritative. If the valid raw credential is unavailable,
  issue a replacement with operator approval and hand it to the authorized
  consumer; do not reset other credentials. Remove obsolete exports only after
  verifying they are no longer needed and approved for cleanup.
- A centralized Box YAML directory can coexist with independent secret/policy
  data directories. Resolve policy paths exactly as the active Box/runtime does.

## Acceptance gates

- One-principal and multi-principal cases against the same policy schema.
- Two distinct synthetic principals (colleague, assistant): differing
  `tools/list`, permitted/denied `tools/call`, exact Dual/Triple operation
  paths, Workspace actions and direct MCP tools; direct JSON-RPC bypass denied.
- Update scope without changing token; rotate one without changing other
  grants/hashes; new token succeeds, old token fails, another principal still
  succeeds; revoke including session isolation; unknown token and hash-as-token
  denied. No unscoped fallback.
- Credential export missing, stale or mismatched; check reports mismatch and
  never leaks secret. File permissions, symlink defense, concurrent edits,
  interruption/rollback, reload and restart persistence tested. No plaintext in
  repository, logs, policy file or routine command output.
- Transfer continues to require the two existing independently scoped grants.
  Test on synthetic artifacts; no real publishing, personal data, or credentials.
- Mac / Windows / Linux compatible automated tests plus a disposable Box
  end-to-end; no production changes as part of this draft.

## Out of scope

Actual implementation, production credential issuance/rotation, live service
migration or restart, merging old PR #24, adding new providers, and network or
firewall changes. The operator will separately approve deployment after review.
