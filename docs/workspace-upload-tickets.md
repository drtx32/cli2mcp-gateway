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
Which media types a workspace accepts is decided by that workspace alone — the
Gateway keeps no global list of file formats:

```yaml
workspace:
  path: ./workspace
  allow_upload: true
  media_types:
    pdf:  { max_bytes: 33554432, validate: pdf }
    docx: { max_bytes: 33554432 }
    png:  { max_bytes: 8388608, validate: png }
```

* The keys are the accepted media types. The `mediaType` argument of the
  workspace tool, the upload ticket and the upload route all follow this list;
  every other type is refused.
* `max_bytes` is the per-type size limit, never above `workspace.max_file_bytes`.
  Without it the built-in default for the types the Gateway can validate applies
  (PNG 8 MiB, WAV 8 MiB, MP4 16 MiB, PDF 32 MiB); for a type the Gateway does not
  know, `workspace.max_file_bytes` applies.
* `validate` selects the validation profile: `png`, `wav`, `mp4`, `pdf` or
  `opaque`. Without one, the built-in default for the type applies — PNG, WAV
  and MP4 keep their historical normalisation, PDF is checked by its magic bytes
  — and every other type is `opaque`: the uploaded bytes are stored exactly as
  they were sent, with no transcoding and no unpacking.
* A workspace that declares no `media_types` keeps the historical behaviour: the
  deprecated `CLI2MCP_TRANSFER_MEDIA` allowlist for that service, otherwise PNG
  only. A box that declares `media_types` ignores that environment variable, so
  a media type is never registered in two places.

Supporting a new format is therefore a configuration change: declare the type
in `media_types`. No Gateway source change is required.

Every staged file is accompanied by a manifest (`<staged file>.meta`) that
records the upload id, the upload date and the original file name the client
sent, so a workspace that consumes the staged file can map it onto that
original name with the original bytes. The manifest is Gateway bookkeeping: it
never counts against the workspace quota and it expires together with the file
it describes.

The gateway must run as a non-root user. The current paired-client settings are unchanged.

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
