# Upload one file without pairing a client

The paired client remains available for repeated transfers and listing its own
uploads. For one file, configure a CLI-backed service in the box YAML on an HTTP Gateway:

```yaml
workspace:
  path: ./workspace
  allow_upload: true
```

Use an authenticated MCP connection with write permission. The existing
`<service>_workspace` tool advertises `upload` on configured services only.
Call it with `{"subcommand":"upload","mediaType":"png"}`. The tool issues a
ticket for that service's workspace; it does not transmit the file itself. Upstream HTTP and stdio MCP forwarding are unchanged. No
new CLI command, pairing, or server admin socket is needed for this flow.

The response includes `url`, `path`, `token`, `workspace`, `mediaType`,
`maxBytes`, and `expiresAt` (milliseconds since the Unix epoch). Configure
`PUBLIC_ENDPOINT` with the externally reachable base URL if using a proxy.
The path is always `/_cli2mcp/transfer/v1/upload`; use the existing transfer
prefix in the reverse proxy. Keep the token private, out of URLs and logs.
By default only PNG is allowed. The existing `CLI2MCP_TRANSFER_MEDIA`
per-workspace settings can enable the other supported media types. A `pdf`
staging is accepted when the workspace allows it: the file is stored byte for
byte, so its checksum stays the one the client computed, and a file that does
not start with `%PDF-` is refused with `invalid_pdf`. The PDF cap is 32 MiB,
bounded further by `workspace.max_file_bytes`. The gateway
must run as a non-root user. The current paired-client settings are unchanged.

Example for an uploader whose runtime already provides `UPLOAD_TICKET`:

```sh
printf 'Authorization: Bearer %s\n' "$UPLOAD_TICKET" |
  curl --fail-with-body -H @- -H 'Content-Type: application/octet-stream' \
    --data-binary @cover.png 'https://gateway.example/_cli2mcp/transfer/v1/upload'
```

Tickets permit one POST attempt, expire after five minutes, and are discarded on
Gateway restart. The server consumes a ticket when it accepts the request body,
even if validation later fails. After an uncertain result, inspect the workspace
before requesting a fresh ticket rather than blindly uploading again. The server
accepts chunked HTTP bodies, buffers only up to the configured media limit for
validation, and enforces the same workspace type, quota, validation, and storage
checks used by paired uploads. An optional `X-Upload-Sha256` header verifies the
source bytes against a caller-provided digest. The response uses the existing
workspace file reference and checksum format. An upload cannot invoke an MCP
tool; use a separate authorized MCP session to read the returned reference.
