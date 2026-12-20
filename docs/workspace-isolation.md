# Workspace isolation on Linux (no Docker required)

Separate API-level grants from the OS boundary. A shared workspace is a shared logical resource, not a shared process user, executable directory, home directory or set of upstream credentials.

## Minimal deployment

- One dedicated non-root service identity per worker or security boundary. For workers with no pre-existing user-bound credentials, systemd `DynamicUser=yes` plus a distinct `StateDirectory=` is a low-maintenance option. Do not apply it to an existing shared state tree. Mode 0700 by itself does not separate processes running as the same UID.
- Provide shared materials from a separate read-only location. Each worker gets a unique writable state directory. Keep staging uploads separate from executable search paths, home directories, and credential directories.
- Set `NoNewPrivileges=yes`, an empty capability bounding set, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, and `PrivateDevices=yes`. Workers that do not need networking can use `RestrictAddressFamilies=AF_UNIX`; separately scope any allowed Unix sockets and any worker that does need networking.
- Use distinct credentials and explicit tool grants. A file-transfer pairing authorizes only the selected workspace inbox; it is not an MCP or shell credential. Do not give an upload-only role a generic CLI or shell tool. Prevent arbitrary downstream arguments, including writable paths outside the assigned work directory. Do not rely on the filesystem execute bit alone to stop interpreters.
- Use a fixed allowlist per workspace with per-format parsing and byte limits. Admit a new format only after separate cases for valid input, disguised input, over-limit input, and interrupted transfer. Keep JSON and JPEG off until their validators and tests exist.

## Acceptance gates

A synthetic Oracle Linux sandbox with two separate dynamic users verified: each could read the same shared fixture, write only its own private state, and could not change the shared fixture, read/write the other worker's existing state, read the test root-home path, or create an IPv4 socket.

That result verifies the worker boundary, not deployment of the production MCP roles. On a candidate deployment also check actual issued roles against the MCP tool catalog and direct calls, including upload-token rejection at the MCP endpoint, and confirm both old credential scopes and safe upstream read-only behavior before a cutover. Keep the production scope-preserving migration separate from the upload rollout.
