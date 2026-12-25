# Opt-in workspace transfer

No existing command, MCP route, tool or authentication setting is changed.
The existing `serve` command and `server serve` are equivalent. Feature
disabled unless `CLI2MCP_TRANSFER_WORKSPACES` contains service keys with active,
separate workspaces. The paired client cannot use MCP or manage the server.

## Operator setup (Linux/macOS)

Use a dedicated, unprivileged OS service account (not root) for the
long-running server and its local operator commands. Create a short, private directory owned by that account
(mode 0700) and set the following in both environments where applicable:

```sh
export CLI2MCP_TRANSFER_SOCKET=/run/user/1000/gw-transfer/admin.sock
export CLI2MCP_TRANSFER_WORKSPACES=wechat
cli2mcp-gateway server serve --http --config-file /path/to/box.yaml
```

The socket's parent must already exist. Keep a different socket per instance.
Reuse the existing HTTPS reverse proxy and forward
`/_cli2mcp/transfer/v1/*` to the same HTTP listener without redirects. Allow
POST bodies up to the enabled format limit (8 MiB by default, 16 MiB for MP4). Do not publish the admin socket or expose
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

## Allowed media and integrity

Each workspace declares the media types it accepts. The Gateway holds no global
list of formats, so a new format is a configuration change, not a source change:

```yaml
services:
  wechat:
    workspace:
      path: ./workspace
      allow_upload: true
      allow_transfer: true
      media_types:
        png: { max_bytes: 8388608, validate: png }
        wav: { max_bytes: 8388608, validate: wav }
        mp4: { max_bytes: 16777216, validate: mp4 }
```

A workspace that declares no `media_types` keeps the historical allowlist: the
deprecated `CLI2MCP_TRANSFER_MEDIA` setting for that service, otherwise PNG only.
A box that declares `media_types` ignores that environment variable, so a media
type is never registered twice.

| Format | Input/output cap | Validation before publication |
| --- | ---: | --- |
| PNG | 8 MiB | Single-frame and non-interlaced; validate chunks, CRC and decoded pixels; re-encode without ancillary metadata; at most 16 million pixels and 32 MiB of decoded scanlines. |
| WAV | 8 MiB | Mono/stereo uncompressed PCM, up to 120 seconds; check container and sample framing; keep only PCM and its format header. |
| MP4 | 16 MiB | Fast Start MP4, up to 30 seconds and 1080p-class dimensions; decode and re-encode video, strip metadata, then probe the result. Input permits H.264 or HEVC plus optional AAC. Requires a patched FFmpeg/ffprobe with libx264. Keep disabled until tested in a separate low-privilege service with network and filesystem isolation. |

All caps are also limited by the workspace quota. Programs, scripts, archives,
other formats, mismatched extensions, and malformed or incomplete media are
rejected. The client sends the original byte count, SHA-256 and upload ID.
The server verifies those before processing, syncs and reads back the private
staged result, and only then atomically publishes it. On a disconnect, check
the upload ID with `client workspace ls <workspace> --upload-id <id>` before
sending it again; this lookup finds the paired client's unexpired upload even
when the workspace's `max_list_entries` truncates the ordinary listing. A
missing receipt is not proof the server never received the file.
`sourceSha256` describes the source; `sha256` describes the stored, sanitized
version.

Each upload is written within that workspace's `gateway-uploads` inbox. It
does not overwrite existing files, fetch a URL, or trigger a downstream tool.
Stored files are mode 0600, without execute bits. Set
`CLI2MCP_TRANSFER_WORKSPACES` only for dedicated workspaces; do not point
other tool sandboxes, executable search paths, service configuration, or shared
credentials into those workspaces. Existing MCP execution privileges are
unchanged; file filtering does not isolate MCP services that share an OS user.
Each inbox is capped at 128 MiB and 512 files; lower workspace limits and
existing usage apply. Paths expire within 24 hours (or the shorter configured
workspace TTL). Cleanup runs while the server is online. Client listing is limited to its own uploads and capped by `max_list_entries`; `--upload-id` locates a specific upload without the cap. A current MCP
user with workspace access still has its existing workspace permissions.
The client stores one current pairing in a private file under
`~/.cli2mcp-client` on macOS/Linux; pairing to a different server replaces it.
This is a transfer inbox, not a long-term shared drive.

Disable or roll back by removing the transfer-specific environment variables
and restarting with the unchanged existing config. Handle existing inbox
files separately as operator-owned workspace data. See the
[client skill](../skills/cli2mcp-workspace-client/SKILL.md) for client commands.

### Display name in an upload receipt

`client workspace push` sends the local basename when it is safe to use as
display metadata. For a one-use ticket, include the optional
`X-Upload-Filename` header on the upload POST, with the basename encoded by
JavaScript's `encodeURIComponent` (UTF-8 percent encoding). For example:
`X-Upload-Filename: %E5%B0%81%E9%9D%A2.png` for `封面.png`.

The name must have the selected media extension and fit in 255 UTF-8 bytes.
Supply a filename only, not a path. Bad values return HTTP 400
(`invalid_upload_filename`) before the file is read. Successful responses
include `originalFilename` when supplied. It is caller-supplied display data,
returned in the receipt only; keep using `path` for reads. It is not stored as
a file or written into the media, and does not rename any existing file.
