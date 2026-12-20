# Opt-in workspace transfer

No existing command, MCP route, tool or authentication setting is changed.
The existing `serve` command and `server serve` are equivalent. Feature
disabled unless `CLI2MCP_TRANSFER_WORKSPACES` contains service keys with active,
separate workspaces. The paired client cannot use MCP or manage the server.

## Operator setup (Linux/macOS)

Use the same trusted OS account for the long-running server and the local
operator commands. Create a short, private directory owned by that account
(mode 0700) and set the following in both environments where applicable:

```sh
export CLI2MCP_TRANSFER_SOCKET=/run/user/1000/gw-transfer/admin.sock
export CLI2MCP_TRANSFER_WORKSPACES=wechat
cli2mcp-gateway server serve --http --config-file /path/to/box.yaml
```

The socket's parent must already exist. Keep a different socket per instance.
Reuse the existing HTTPS reverse proxy and forward
`/_cli2mcp/transfer/v1/*` to the same HTTP listener without redirects. Allow
POST bodies up to 8 MiB on that path. Do not publish the admin socket or expose
the internal HTTP listener. There is no extra TCP port.

From the server host, with the same socket environment:

```sh
cli2mcp-gateway server pair --workspace wechat
cli2mcp-gateway server revoke <client-id>
```

Share the code privately. It lasts five minutes, is usable once and grants
one workspace. Client credentials expire after 24 hours, and restarting the
server invalidates pending codes and paired credentials. The operator can
revoke by the client ID displayed at pairing. After a crash, only remove a
stale socket after confirming no server owns it.

Each upload receives a new filename under the workspace's `gateway-uploads`
inbox. It does not overwrite existing files. Transfer is bounded at 8 MiB per
file, 128 MiB and 512 files per inbox (lower workspace limits and the workspace’s existing usage apply);
the returned path expires within 24 hours or sooner if the workspace TTL is lower and cleanup runs while the
server is online. Client listing is limited to its own uploads. A current MCP
user with workspace access still has its existing workspace permissions.
The client stores one current pairing in a private file under
`~/.cli2mcp-client` on macOS/Linux; pairing to a different server replaces it.
This is a transfer inbox, not a long-term shared drive.

Disable or roll back by removing the transfer-specific environment variables
and restarting with the unchanged existing config. Handle existing inbox
files separately as operator-owned workspace data. See the
[client skill](../skills/cli2mcp-workspace-client/SKILL.md) for client commands.
