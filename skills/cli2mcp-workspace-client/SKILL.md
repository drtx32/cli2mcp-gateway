---
name: cli2mcp-workspace-client
description: Pair an installed CLI2MCP Gateway client to an authorized gateway and transfer allowlisted local media into the paired remote workspace. Use when an existing remote MCP tool needs a file that is currently on your computer.
---

# Send a local file to a paired workspace

1. For a new or expired pairing, run `cli2mcp-gateway client pair https://gateway.example`. Enter the operator's one-time code at the prompt, not in command arguments or a log.
2. Run `cli2mcp-gateway client list` to identify the authorized workspace. Use `cli2mcp-gateway client workspace ls wechat` to see files uploaded by this pairing. The `list` output lists allowed formats and byte limits.
3. Run `cli2mcp-gateway client workspace push wechat ./cover.png`, replacing the workspace and local path as needed. PNG is supported by default; use WAV or MP4 only if the workspace lists it. The server normalizes admitted media. A successful JSON result contains `path`, `sha256` and `expiresAt`. Use the returned `path` with the existing workspace tool. If the downstream command needs an absolute path, get the remote root with the existing workspace tool's `dir` operation and join it with `path` on the remote side. Do not pass the local Mac path or the bare `fileId` to that tool.

If the transfer feature is unavailable, ask the gateway operator; existing MCP calls are unaffected. If the client is paired to the wrong workspace or the token was revoked, pair again with the correct workspace. After a timeout, use the reported upload ID to check `cli2mcp-gateway client workspace ls wechat --upload-id <upload-id>` before retrying, even when the ordinary listing is capped; the server may already have stored the file. Successful transfer does not authorize downstream writes or publication.
