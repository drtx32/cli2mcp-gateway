# Upload one file without pairing a client

The paired client remains available for repeated transfers and listing its own
uploads. For one file, a Gateway operator can issue a short-lived ticket through
the existing private transfer admin socket. Workspace transfer must already be
enabled for the target workspace. There is no new public route for issuing
tickets. Standard MCP bearer credentials and upload tickets are not interchangeable.

On the Gateway host, as the transfer admin:

```sh
cli2mcp-gateway server upload-ticket --workspace media --type png
```

The result includes `path`, `token`, `workspace`, `mediaType`, `maxBytes`, and
`expiresAt` (milliseconds since the Unix epoch). The token must be kept private.
Give the uploader the HTTPS origin plus the returned path and pass the token
separately. The path is always `/_cli2mcp/transfer/v1/upload`; use the existing
transfer prefix in the reverse proxy. Do not put the token in the URL or log it.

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
