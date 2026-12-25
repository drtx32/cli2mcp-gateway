# cli2mcp-gateway

> Wrap any CLI as a Streamable HTTP MCP server with bearer / OAuth 2.1 / Auth0 auth, CORS, and rate limiting.
> **Dual transport**: same CLI, exposed as either stdio MCP (for local agents) or HTTP MCP (for remote / team use).

---

## What it does

`cli2mcp-gateway` wraps any CLI as an MCP server. On startup it runs `<cli> --help` and then walks nested command trees with `<cli> <path...> --help` until it reaches a leaf command, infers a JSON Schema, and exposes **one MCP tool per leaf command**.

| Transport | Use case | Entry point |
|---|---|---|
| **stdio** | Local agents (Claude Code, Codex, Cursor) spawning one process per session | `cli2mcp-gateway serve` |
| **HTTP** | Remote agents hitting a shared bearer / OAuth / Auth0 endpoint | `cli2mcp-gateway serve --http` |

The business layer (`createServer`) is shared between transports. Only the transport plumbing differs.

The CLI is spawned directly via `execa()` — no nested MCP client, no extra process hop. Schema inference lives in `src/help-parser.js`.

> Windows note: the published command uses a small Node launcher so `cli2mcp-gateway` runs as a program instead of opening `src/server.mjs` in an editor.

### Example: `parsehub` becomes 4 MCP tools

```text
parsehub_parse      ← matches `parsehub parse <url>`
parsehub_download   ← matches `parsehub download <url> -o <path>`
parsehub_platforms  ← matches `parsehub platforms`
parsehub_set        ← matches `parsehub set <sub-subcommand> ...`
```

Each tool's `inputSchema` is auto-derived from the corresponding `--help` output: positional arguments become a `positional` string array; flags with arg hints (e.g. `-o PATH`) become typed strings; boolean flags stay boolean.

---

## Install

```bash
git clone https://github.com/drtx32/cli2mcp-gateway.git
cd cli2mcp-gateway
npm install
cp .env.example .env   # then edit .env
```

Requires Node.js ≥ 20.

---

## Quick start — HTTP mode

The default. Lets any MCP-aware HTTP client reach your CLI remotely.

### Option A: local install + .env file

```bash
git clone https://github.com/drtx32/cli2mcp-gateway.git
cd cli2mcp-gateway
npm install
cp .env.example .env   # then edit .env
npm start
```

### Option B: global install + env vars on the command line (no .env file)

After the first npm release:

```bash
npm install -g cli2mcp-gateway
```

Before the npm package is bootstrapped, install directly from GitHub:

```bash
npm install -g drtx32/cli2mcp-gateway
```

Then start it with env vars inline:

```bash
# one-shot start with env inline:
MCP_TOKEN=ph_token_12345678 \
CLI_COMMAND=parsehub \
CLI_CWD=/tmp/parsehub-downloads \
HOST=127.0.0.1 \
PORT=3101 \
PUBLIC_ENDPOINT=http://127.0.0.1:3101 \
cli2mcp-gateway serve --http
```

Or export once into your shell profile (`~/.zshrc` / `~/.bashrc`):

```bash
export MCP_TOKEN=ph_token_12345678
export CLI_COMMAND=parsehub
export CLI_CWD=/tmp/parsehub-downloads
export HOST=127.0.0.1
export PORT=3101
export PUBLIC_ENDPOINT=http://127.0.0.1:3101

cli2mcp-gateway serve --http
```

### `serve` flags

`serve` accepts only these mode switches:

- `--http` to use HTTP transport
- `--stdio` to force stdio transport

If you pass neither flag, `serve` defaults to stdio. `winapp` is not a supported subcommand.

The `.env` file is purely a convenience — every variable it can hold can be passed via the shell instead.

Sanity check:

```bash
curl http://127.0.0.1:3101/health
# → {"ok":true,"authMode":"bearer","toolNames":["parsehub_parse","parsehub_download","parsehub_platforms","parsehub_set"],"cliResolved":true}
```

Full MCP handshake from any HTTP client (curl example):

```bash
# 1) initialize → get session id
SID=$(curl -s -i -X POST http://127.0.0.1:3101/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -d '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"x","version":"0"}},"id":1}' \
  | grep -i "^mcp-session-id:" | awk '{print $2}' | tr -d '\r')

# 2) ack
curl -X POST http://127.0.0.1:3101/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $MCP_TOKEN" -H "mcp-session-id: $SID" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

# 3) call tools
curl -X POST http://127.0.0.1:3101/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer $MCP_TOKEN" -H "mcp-session-id: $SID" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'
```

---

## Releases

CI runs the test suite on Node.js 22 and 24 for pull requests and pushes to `main`.
Pushing a `v*` tag runs the release checks and publishes the matching package version
to npm through GitHub Actions trusted publishing (OIDC). The initial npm publication
and trusted-publisher setup are documented in [docs/releasing.md](docs/releasing.md).
The npm publish workflow does not require a GitHub Deployment or a long-lived npm token.

---

## Quick start — stdio mode

For local agents that spawn one MCP process per session. No HTTP, no token — the parent agent is trusted.

```bash
npm run stdio
```

Or via Claude Code / Codex MCP config:

```json
{
  "mcpServers": {
    "my-cli": {
      "command": "node",
      "args": ["/path/to/cli2mcp-gateway/bin/cli2mcp-gateway.cjs", "serve"]
    }
  }
}
```

---

## Configuration (env vars)

All config flows through environment variables. See `.env.example` for the full list. Key ones:

| Var | Default | Notes |
|---|---|---|
| `HOST` | `127.0.0.1` | `0.0.0.0` to expose on LAN |
| `PORT` | `3100` | HTTP listen port |
| `AUTH_MODE` | `bearer` | `bearer` \| `oauth` \| `both` |
| `MCP_TOKEN` | (random per boot) | Static bearer token. **Set in production.** |
| `CLI_COMMAND` | `rg` | Downstream CLI binary on `$PATH`. Must support `--help`. |
| `CLI_CWD` | process cwd | Working directory passed to the CLI |
| `CLI_SUBCOMMANDS` | (auto) | Comma-separated list. Empty = auto-discover from `<cli> --help`. |
| `CLI_TIMEOUT_MS` | `60000` | Per-call CLI timeout (execa). |
| `PUBLIC_ENDPOINT` | `http://$HOST:$PORT` | Required `https://...` when OAuth enabled |
| `OAUTH_USERNAME` / `OAUTH_PASSWORD` | `admin` / `change-me` | **Replace before any non-local use** |
| `OAUTH_CLIENT_STORE_PATH` | (empty; memory only) | Optional path for the built-in OAuth dynamic client registry. Set to a persistent local file to retain `client_id`, client name, redirect URIs, and registration time across restarts. |
| `OAUTH_CLIENT_MAX_AGE_DAYS` | `3650` | Expire and remove persisted registrations older than this many days at startup. |
| `AUTH0_ISSUER` / `AUTH0_AUDIENCE` | (empty) | Enables Auth0 JWT verification |
| `ALLOWED_HOSTS` | (empty) | Host header allowlist (anti-DNS-rebinding) |
| `MCP_ALLOWED_IPS` | (empty) | Source-IP allowlist. Comma-separated. Accepts bare IP (`1.2.3.4`), IP:port (`1.2.3.4:3101`), CIDR (`10.0.0.0/8`), and IPv6. Empty = allow all. |
| `CORS_ORIGINS` | (empty) | Comma-separated allowlist; empty = browser clients blocked |
| `RATE_LIMIT_RPS` / `RATE_LIMIT_BURST` | `20` / `40` | Per-IP token bucket |
| `STDIO_BOOT_TIMEOUT_SEC` | `0` | 0 = wait forever for `<cli> --help` (recommended) |
| `STDIO_IDLE_TIMEOUT_SEC` | `0` | 0 = no idle exit (stdio only) |

### Auth modes

- **`bearer`** — single static `MCP_TOKEN`. Easiest for personal/team use.
- **`oauth`** — full OAuth 2.1 with PKCE, dynamic client registration, refresh tokens. Use this for ChatGPT / Claude Desktop / browser clients.
- **`both`** — accept either. Handy during migration.
- **Auth0** — add `AUTH0_ISSUER` + `AUTH0_AUDIENCE` to verify Auth0 JWTs alongside the others.

OAuth is required to be served over HTTPS in non-localhost deployments; the gateway refuses to start otherwise.

### Persisting OAuth client registrations

The default remains in-memory registration. To keep dynamic client registrations
across restarts, set `OAUTH_CLIENT_STORE_PATH`, for example:

```sh
mkdir -p ./data
chmod 700 ./data
OAUTH_CLIENT_STORE_PATH=./data/oauth-clients.json npm start
```

The path is resolved from the gateway's working directory. The gateway creates
the file with owner-only permissions (`0600`), writes updates atomically, and
fails to start if the file is unreadable, malformed, or cannot be written. The
versioned format currently uses version 1; back it up while the gateway is
stopped, keep backups access-controlled, and restore only trusted copies.
Registrations expire after `OAUTH_CLIENT_MAX_AGE_DAYS` (10 years by default)
and expired entries are removed at startup. Keep the store on durable local
storage and include it in your protected backup routine if clients must survive
host replacement.

Only client registrations are persisted. Authorization codes, access tokens,
and refresh tokens remain memory-only and are invalidated when the gateway
restarts; clients must complete authorization again after a restart.

## Multi-service `box.yaml` mode

Use the same local YAML file for configuration checks and startup:

```bash
cli2mcp-gateway server config check --config-file ./box.yaml
cli2mcp-gateway serve --config-file ./box.yaml    # foreground; transport from YAML
cli2mcp-gateway server box up --config-file ./box.yaml   # background; HTTP/SSE only
cli2mcp-gateway server box list
cli2mcp-gateway server box logs my-box
```

Use foreground or background, not both on the same port. `config check` loads
and validates YAML without starting a gateway or connecting to upstreams.
`box up` takes the instance name from the YAML and reuses a running instance
with the same name and config path; it does not hot-reload it. An existing name
bound to another file is rejected. If an older `create --name` registered
the same file under a different name, `box up` reports a conflict without
starting or registering another box. Keep using the existing name, or run
`cli2mcp-gateway rename ID NEW_NAME` with the YAML name before retrying.
Use the explicit legacy `update` command
for a new file or `box restart NAME` to reload the same file. The legacy
`--config` spelling, flat management commands, and env-only startup remain
supported. An older running daemon needs a planned upgrade before it can
handle `box up`; the new CLI does not stop it automatically.


For multiple upstreams, use a `box.yaml` file. The gateway supports these
inbound adapters:

- `cli` — a non-MCP CLI. The gateway can expose `help + run`
  (`tool_mode: dual`) or `help + recursively discovered leaf commands`
  (the default).
- `mcp-stdio` — an MCP server launched as a stdio child process. For a CLI
  whose MCP entry point is a subcommand, put that subcommand in `args`, for
  example `args: [mcp]`.
- `mcp-http` — an upstream Streamable HTTP MCP server. Use `headers` for
  bearer tokens or other gateway-to-gateway headers; `auth.token` can
  generate an `Authorization: Bearer ...` header.
- `auto` — probe the command as MCP stdio first (including a conventional
  `mcp` subcommand), then fall back to the help-driven `cli` adapter.

### Aggregating several MCP upstreams

One `box.yaml` with several `mcp-http` / `mcp-stdio` / `cli` services becomes
one externally exposed MCP endpoint serving the union of every upstream's tools.
See [`docs/multi-upstream-mcp-example.yaml`](docs/multi-upstream-mcp-example.yaml)
for a copy-paste two-upstream config.

Tool names are qualified per service by `naming.collision_policy`:

| Policy | `ping` on services `alpha` and `beta` becomes |
|---|---|
| `prefix_upstream` (default) | `alpha__ping`, `beta__ping` |
| `suffix_upstream` | `ping__alpha`, `ping__beta` |
| `error` | boot fails, naming the colliding id |

An identically-named tool on two upstreams is therefore never shadowed: each
downstream id maps back to exactly one adapter. `tools/list` also forwards each
upstream's own `title`, `outputSchema`, `annotations`, `icons` and `_meta`, so a
downstream client sees the full tool contract, not just name/description/schema.

Fields that change *how a tool must be invoked* are deliberately **not**
forwarded. In particular `execution.taskSupport` is withheld: the gateway
advertises `capabilities: { tools: {} }`, forwards only `{name, arguments}` on
`tools/call` and proxies no task lifecycle, so echoing a `required`/`optional`
task declaration would promise a capability it does not have — and the official
MCP SDK client would then refuse those tools locally without ever sending a
request. A `taskSupport: required` upstream is still listed, but calling it
reports a plain error rather than succeeding. Full task support is a separate
feature.

**Boot is fail-closed.** If any upstream cannot be reached, or returns an auth
error at boot, the gateway exits non-zero and logs which service failed — it
never starts up serving a silently smaller catalog, and it never hides an
unknown upstream credential failure. After boot, a *tool call* failure stays
local to its own upstream: the other services keep answering.

> `timeout_ms` bounds `cli` adapter calls only. `mcp-http` / `mcp-stdio` calls
> use the MCP SDK's 60s default, so a wedged upstream holds that one tool call
> (not the endpoint) until it settles.

### Tool exposure mode (`tool_mode`)

Wrapped CLIs (`cli`, or `auto` when it selects a CLI) use these modes:

| `tool_mode` | Tools exposed | `workspace.path` |
| --- | --- | --- |
| `normal` | Discovered leaf tools and synthetic help. This is the compatibility mode for small CLIs. | Optional; keeps the existing Workspace behavior. |
| `dual` | `<cli>_help` and `<cli>_run`. | Ignored; no Workspace. |
| `triple` | `<cli>_help` and `<cli>_run`, plus `<cli>_workspace` only when a path is configured. | Optional; no path means no Workspace. |

For wrapped CLIs, legacy `dual_tool_mode: true` means `tool_mode: dual`.
An explicit mode wins over the legacy flag. Existing Normal configurations
continue to work; use Dual or Triple for CLIs with deep command trees.
For shared HTTP deployments, [operation policies](docs/operation-policies.md)
restrict each bearer to explicit CLI operations, typed options, and Workspace
actions. The same operation list applies in all three CLI modes.

An `mcp-stdio` or `mcp-http` service maps its upstream tools directly with
their own schemas and names, subject to the usual Gateway namespace rules.
It does not synthesize CLI `help` or `run` tools. Discovery follows all
upstream catalog pages. Legacy `tool_mode: dual` or `triple` values on these
adapters log a startup warning and use direct mapping; migrate clients to the
individual upstream tool names before upgrading a configured relay. Any
previously explicit local Workspace for a Normal or Triple relay remains
readable, but MCP relays do not open Gateway upload tickets. A legacy Dual
relay's ignored Workspace configuration remains inactive.

The names in the table are per-service tool names. With the default multi-service
aggregation, the public name also includes the service name and `__` separator;
the example below shows the resulting names.

### `_run` response modes

The generic CLI `_run` tool is available in `tool_mode: dual` / `triple` and
legacy `CLI_DUAL_TOOL_MODE`. Its optional `responseMode` argument is handled by
the Gateway and is never passed to the wrapped CLI. Omit it or use `auto` for
the exact legacy behavior.

| `responseMode` | Behavior |
| --- | --- |
| `auto` | Unwrap a complete native MCP envelope; otherwise return stdout as text by default. When the service opts into `auto_json: true`, complete valid JSON stdout also gets `structuredContent: { data: parsedValue }` while retaining the exact text block. |
| `text` | Return ordinary stdout as text. A complete native MCP envelope still takes precedence. |
| `structured` | Require valid JSON and return the original text block plus `structuredContent: { data: parsedValue }`. Supports objects, arrays, strings, numbers, booleans, and null. A native MCP envelope still takes precedence. |
| `mcp` | Require one complete native MCP result envelope. Plain JSON/text becomes an `isError` tool result. |

Choose the mode from the command's expected output. Prefer `structured` for
commands expected to return JSON (`--output json`, `--format json`, or
`--with-content` when JSON is expected), especially when complete structured
fields are needed. Prefer `text` for plain-text output, and `mcp` for commands
known to emit native MCP envelopes. Use `auto` for service-configured automatic
selection or legacy compatibility; when `auto_json` is disabled, explicitly
select `structured` for JSON if structured fields are needed. `--with-content`
does not by itself guarantee JSON output. Native envelopes take precedence in
every mode. `responseMode` is Gateway-only and is never passed as a CLI arg.

Native envelopes are recognized only when the complete trimmed stdout is a
valid Gateway envelope. Their text/image/audio and other typed blocks,
`structuredContent`, and `isError` are preserved; the Gateway never guesses
that ordinary text, a URL, or a base64 string is an image. A malformed
envelope marker remains an error. Process failures, timeouts, invalid UTF-8,
and malformed JSON in structured mode remain tool errors.

Automatic JSON adaptation is opt-in per CLI service in `box.yaml`:

```yaml
services:
  multica:
    adapter: cli
    auto_json: true
```

This makes legacy `_run` callers benefit without adding `responseMode`: after
the one CLI execution, a complete valid JSON value (object, array, scalar, or
`null`) is parsed into `{data: value}`. Native MCP envelopes always take
precedence; non-JSON or mixed text stays text. Explicit `text`, `structured`,
and `mcp` requests keep their contracts. An invocation that explicitly asks
the CLI for JSON still errors if stdout is malformed JSON. The default is
`false`, preserving existing response shapes across deployments. Enable it
only for services whose clients can accept the additional structured copy:
large responses carry both the text and parsed structured representation,
increasing serialization, memory, and transport cost. Disable `auto_json` to
roll back immediately; no CLI flags or permissions change.

`_run` executes the CLI once. It returns complete stdout and is not truncated
by `max_output_bytes`; it never replays a command to continue a response. Do
not automatically retry an uncertain write after a timeout or other ambiguous
failure. This differs from concrete leaf CLI tools, whose stdout is subject to
`max_output_bytes` and whose errors identify output-limit failures. Request
logs contain the command path, serialized result byte count, and success flag;
they do not include argument values.

The Gateway adds this behavior in the `_run` tool description/input schema,
Gateway command help, and `_help` preamble. The raw help printed by the wrapped
CLI describes its own commandPath/args, not `responseMode`. A wrapped CLI's
own help belongs to that upstream project; this repository has no Typer CLI
source to change. When a wrapped Typer CLI omits or misstates a command option,
use `_help` to display its raw command help and fix that help in the upstream
CLI repository rather than forwarding Gateway parameters as CLI flags.

### One-use Workspace transfer (local and cross-Gateway)

An agent that has independent scoped credentials for two CLI services hosted by
the same or different Gateway processes can copy file contents server-side without
downloading the file to its own machine. This is a copy, not a destructive move.
It does not require a Gateway Client, a new listening port, pair codes, OAuth,
a shared Workspace directory, or a new top-level MCP tool.

Opt each CLI Workspace in with `workspace.allow_transfer: true` (Normal or
Triple), use HTTP bearer-only `auth.operation_policies_file`, and keep their
roots non-overlapping. Grant each principal only the operations it needs.
Example policy entries (replace the placeholders with SHA-256 hashes of
different strong bearer tokens):

```json
[
  {
    "name": "source-reader",
    "sha256": "<source token SHA-256>",
    "workspace": {"source": ["transfer_export", "transfer", "transfer_status"]}
  },
  {
    "name": "target-writer",
    "sha256": "<target token SHA-256>",
    "workspace": {"target": ["transfer_import", "transfer_status", "read"]}
  }
]
```

Same-Gateway agent sequence (using each service's existing scoped credential):

1. Source Workspace: `{ "subcommand": "transfer_export", "path": "output.png" }`
   returns `exportId`, checksum, size, media type and expiry; no file bytes.
2. Target Workspace: `{ "subcommand": "transfer_import", "exportId": "<id>" }`
   returns a single-use `transferId` and `ticket`.
3. Source Workspace: `{ "subcommand": "transfer", "exportId": "<id>",
   "transferId": "<id>", "ticket": "<ticket>" }` copies into the target's
   private `gateway-uploads/` directory and returns a target-relative file
   path, checksums and transfer receipt.
4. If the response was lost, use either authorized participant's
   `{ "subcommand": "transfer_status", "transferId": "<id>" }` before
   considering any new operation. Reusing the data ticket is rejected.

Authorization is checked at preparation, acceptance, commit and final
publication. Read or ordinary upload grants do **not** grant transfer.
The source must remain unchanged; target import uses the existing
workspace's own media types (declared per box in `workspace.media_types`),
media normalization, workspace quotas and atomic no-overwrite publication.
Source and stored checksums are separate because existing upload
normalization may change the bytes. Import never authorizes downstream CLI
execution or publishing. Ticket validity is five minutes; in-process
receipts are kept up to 24 hours (bounded to 4096 terminal transfers), subject
to process restart; restart invalidates outstanding tickets. The transfer
audit record does not include payload, filename, path or secrets.

**Cross-Gateway (different processes/hosts):** configure each service's existing
`PUBLIC_ENDPOINT` to its Gateway HTTPS origin and operator-owned
`CLI2MCP_TRANSFER_PEERS` to a JSON array of the exact allowed peer origins
(e.g. `["https://target.example"]` at A and `["https://source.example"]` at B).
Only explicitly configured numeric loopback HTTP origins are allowed for local
testing. No arbitrary agent-supplied URL, credentials, redirects or URL paths.
This is an egress allowlist, not a permanent pair or permission grant.
Gateway B pulls bytes from A, using the same existing listener and
`/_cli2mcp/transfer/v1/export/<exportId>` route and mutually checked
`/_cli2mcp/transfer/v1/import/authorize` backchannel; if an existing reverse proxy
proxies the transfer prefix, it needs no extra port or route. If it only
proxies the older individual routes, add forwarding for this new route.
No source or destination primary bearer token is forwarded.

1. A: `transfer_export(path, destinationOrigin)` returns the opaque
   `exportId`, `sourceOrigin` and short-lived `exportTicket`.
   A requires its own current export and transfer grants.
2. B: `transfer_import(exportId, sourceOrigin, exportTicket)` uses B's own
   import grant and generates a separate secret import proof, never returned
   to the agent. Before A releases any bytes it calls B's configured Gateway
   origin to confirm this proof against B's current grant and exact artifact
   manifest. Only a verified one-time approval permits export. Merely stealing
   A's export ticket and spoofing the destination header cannot release bytes.
   B pulls directly from A across the network, validates byte count,
   SHA-256, media type and destination quota and publishes atomically.
3. If the response is lost, B calls `transfer_status(transferId=exportId)`.
   Repeating the authorized import returns the original status/receipt, not
   a duplicate copy. A consumed export cannot be downloaded a second time.
   A failed transfer requires a fresh export, not an automatic retry.

`workspace.transfer_types` optionally defines an independent, per-workspace
direct-transfer allowlist. Default: the existing media allowlist. For example:

```yaml
workspace:
  path: ./files
  allow_transfer: true
  transfer_types: [png, txt, md, csv, yaml, json]
  max_file_bytes: 209715200
  max_total_bytes: 536870912
```

The text artifact types (`txt`, `md`, `csv`, `tsv`, `yaml`, `yml`, `json`)
are opt-in. They stream with bounded chunks, verify the exact source
checksum, require valid UTF-8 and reject binary/control bytes. They are
transferred as data; this is not a YAML/JSON semantic parser and does not
grant recipe or script execution. Large text files use the configured
workspace quotas (hard transfer cap 1 GiB). Text artifacts count toward the overall Workspace quota, not the legacy media-only inbox cap. Existing PNG/WAV/MP4
normalization still uses its original media-specific caps (8/8/16 MiB);
PDF staging is capped at 32 MiB and is stored byte for byte;
this PR does not raise them or change legacy upload admission. Both sides
must enable the relevant type. The existing Client pairing/upload and
`/_cli2mcp/transfer/v1` routes remain available, unchanged for legacy clients.

### Managed workspace

For a wrapped CLI in Triple (or legacy-compatible Normal), an explicitly
configured `workspace.path` exposes `<cli>_workspace`, which gives the agent
read-only access to a single canonical absolute directory. Subcommands:

- `<cli>_workspace(subcommand="dir")` — returns the canonical absolute path so
  the agent can pass it directly to downstream CLI flags like
  `--output`, `-o`, `--save`.
- `<cli>_workspace(subcommand="list", path?, recursive?)` — bounded recursive
  listing. `max_list_entries` caps the result.
- `<cli>_workspace(subcommand="stat", path)` — metadata for one entry.
- `<cli>_workspace(subcommand="read", path)` — returns the file as a typed MCP
  content block: image content for PNG / JPEG / GIF / WebP, text content
  for UTF-8 / JSON / markdown / etc., and a structured error for anything
  binary or oversized.

The workspace is read-only by default. It never exposes general write, delete,
move, copy, command execution, or URL downloads. Read-only Workspace calls do
not perform housekeeping. The Gateway runs expiry and quota maintenance
every 60 seconds, independently of tool calls. Upload and extraction check available
capacity before admitting new files; they do not evict unrelated files.

On Linux, set `workspace.allow_extract: true` to expose the optional
`extract` operation. The gateway process needs Python 3.11+ and libarchive
with ZIP, TAR, gzip, bzip2, xz and 7z support (on Ubuntu 24.04: `python3` and
`libarchive13t64`). No external unpack command is run. Example:

```json
{"subcommand":"extract","path":"incoming/bundle.zip","destination":"review/bundle"}
```

Supported formats: ZIP, 7z, TAR, TAR+gzip (`.tar.gz`/`.tgz`),
TAR+bzip2 (`.tar.bz2`/`.tbz2`), and TAR+xz (`.tar.xz`/`.txz`).
Encrypted, split and self-extracting archives are unsupported. Nested archives
are not unpacked recursively. Only relative paths are accepted for this
operation; the destination parent must already exist. Extraction rejects
links, path conflicts, and hidden entries when hidden files are disabled.
It uses workspace quotas and publishes a new directory atomically without
overwriting existing files. Outputs use the time of extraction for TTL;
the Gateway background maintenance prunes expired files and empty managed
directories. The source archive retains its own TTL. Extraction does not
extend the file types supported by `read`.
`..`, absolute paths outside the configured root, symlinks that resolve
outside the root, and hidden files (leading `.`) are all rejected with a
clear actionable error before any read. `follow_symlinks` defaults to
`false`; when set to `true`, every descent still verifies containment.
`max_read_bytes` enforces a hard cap on file reads — the gateway never
silently truncates file content.

Relative paths in `workspace.path` resolve against the directory holding
`box.yaml`, not against process `cwd`. The directory is auto-created at
boot if missing.

Example:

```yaml
name: my-box
services:
  local_cli:
    adapter: cli
    command: my-cli
    tool_mode: triple
    workspace:
      path: ./workspace-local
      max_read_bytes: 16777216
      max_list_entries: 200
      follow_symlinks: false
      allow_hidden_files: false
  pure_mcp:
    adapter: mcp-stdio
    command: npx
    args: [-y, my-mcp-server]
  remote_mcp:
    adapter: mcp-http
    url: https://mcp.example.com/mcp
    auth:
      type: bearer
      token: ${UPSTREAM_MCP_TOKEN}
transport:
  type: http
  host: 127.0.0.1
  port: 3100
```

In `triple` mode the agent sees three tools: `local_cli__my-cli_help`,
`local_cli__my-cli_run`, and `local_cli__my-cli_workspace` with the example
above and default naming.
The agent is expected to call
`local_cli__my-cli_workspace(subcommand="dir")`
to discover the canonical absolute workspace root, and then pass it to the
downstream CLI's output / save flags. The downstream CLI does not need to
read any `CLI2MCP_*` environment variable.

### Local runtime management

Use `server daemon status`, `start`, `stop`, or `restart` for the local
Box manager. These do not manage standalone Gateway services. Stopping the
daemon stops its managed Boxes; a restart does **not** restart those Boxes
automatically. Use `server box start NAME` when you want an instance back.
Previously started legacy daemons are visible to `status`, but their
existing supervisor must stop them before you enable the new manager.

On Linux, `server daemon autostart enable` registers the default non-root Box
manager with systemd's user manager. Use `autostart status` or `autostart disable`
to inspect or turn off the registration. Boot without user login requires
linger configured by the administrator; the CLI does not change it. The
managed daemon uses a private user Unix socket. On macOS, the same commands
register a user LaunchAgent in the active GUI session. It starts at that user's
login, not before login. Windows supports the four manual lifecycle commands on a private authenticated
pipe. Windows autostart registers a limited-privilege task for the current user
and runs after that user logs in.
The legacy runtime commands remain compatible for existing installations.

`serve` remains the foreground entrypoint. For Windows-friendly background
management, register HTTP boxes with the local runtime daemon:

```powershell
cli2mcp-gateway create --name my-box --config .\box.yaml --start
cli2mcp-gateway list
cli2mcp-gateway get <id>
cli2mcp-gateway logs <id> --tail 100
cli2mcp-gateway restart <id>
cli2mcp-gateway stop <id>
cli2mcp-gateway start <id>
cli2mcp-gateway update <id> --config .\box-v2.yaml
cli2mcp-gateway rename <id> my-box-v2
cli2mcp-gateway delete <id>
```

The daemon and managed gateway processes are detached from the terminal and
use a per-user state directory (`%LOCALAPPDATA%\cli2mcp-gateway` on Windows,
or `$XDG_STATE_HOME/cli2mcp-gateway` on other platforms). `get` includes the
registered instance metadata and the current YAML text. Runtime management is
intended for `http`/`sse` boxes; use `serve` directly for stdio mode.

---

## How a downstream tool call flows

```
HTTP client                          gateway                       downstream CLI
  │                                    │                                  │
  │  POST /mcp  (Bearer + JSON-RPC)    │                                  │
  ├───────────────────────────────────▶│                                  │
  │                                    │  execa(cmd, [sub, --flag value]) │
  │                                    ├─────────────────────────────────▶│
  │                                    │                                  │  spawn $CLI_COMMAND
  │                                    │                                  │  cwd = $CLI_CWD
  │                                    │                                  │  args = buildArgv(shape, args)
  │                                    │◀─────────────────────────────────┤
  │                                    │  CLI stdout / stderr             │
  │◀───────────────────────────────────┤                                  │
  │  200 + SSE / JSON                  │                                  │
```

`buildArgv(shape, args)` translates the MCP `tools/call.arguments` object into argv:

- Each flag defined in the inferred schema becomes `--<long> <value>` when truthy / non-empty.
- Positionals come from `arguments.positional` (a string array) in declared order.

### Concrete example

Calling `parsehub_download` to fetch a Xiaohongshu note:

```json
{
  "name": "parsehub_download",
  "arguments": {
    "positional": ["https://www.xiaohongshu.com/discovery/item/6a5ccd97..."],
    "o": "/tmp/downloads"
  }
}
```

becomes:

```
parsehub download https://www.xiaohongshu.com/discovery/item/6a5ccd97... -o /tmp/downloads
```

The CLI's stdout (file list, JSON, etc.) is returned verbatim as the MCP tool result.

### Tool call log entries

Each MCP tool call writes one v2 JSON line at `info` level. It records a stable
record ID, the command/subcommand path, result-shape metrics, and separate MCP
tool-error / JSON-RPC handler-error flags. Argument values, stdin, exception
messages, credentials, and result content are never logged. `result_bytes` is
the UTF-8 byte length of the JSON-serialized tool result; `text_bytes` is the
sum of UTF-8 byte lengths of text Content Blocks. Neither is the CLI stdout or
the complete JSON-RPC response size.

```json
{
  "schema_version": 2,
  "capabilities": [
    "stable_record_id",
    "outcome_state",
    "result_shape_metrics",
    "mcp_is_error",
    "call_tool_handler_jsonrpc_error"
  ],
  "record_id": "<uuid>",
  "level": "info",
  "info": "skill get",
  "outcome_state": "known",
  "result_bytes": 1234,
  "result_keys": ["content"],
  "content_count": 1,
  "content_types": ["text"],
  "text_bytes": 1200,
  "has_structured_content": false,
  "success": true,
  "is_error": false,
  "jsonrpc_error": false
}
```

`success` is false for an MCP result with `isError: true` or when the CallTool
handler throws. `is_error` is null when there is no MCP tool result (for
example, when the handler throws); `jsonrpc_error` is true for a thrown handler
error, which the MCP Server turns into a JSON-RPC error response. This log is
at the CallTool handler boundary; errors rejected before that handler runs and
transport delivery failures are outside its observation scope.

`outcome_state` is `known` when the handler returned a result or threw an error.
It is `incomplete` if the outcome is known but result metrics could not be
collected, and `unknown` is reserved for a future observer that cannot determine
the outcome. A null field means not applicable or not observed as specified by
the field; it must not be coerced to false.

V1 records have no `schema_version` and contain the legacy `result_bytes` and
`success` fields. Readers should treat missing `schema_version` as v1. Under
this gateway's v1 writer contract, normalize a v1 record as follows:

| V1 fields | Normalized v2 outcome |
| --- | --- |
| `success: true` | `known`, `is_error: false`, `jsonrpc_error: false` |
| `success: false`, `result_bytes > 0` | `known`, `is_error: true`, `jsonrpc_error: false` |
| `success: false`, `result_bytes: 0` | `known`, `is_error: null`, `jsonrpc_error: true` |
| missing or invalid legacy fields | `incomplete`; preserve known values and use `null` where unknown |

The legacy writer only sets a positive `result_bytes` after receiving and
serializing a result; zero therefore identifies a thrown handler/serialization
error. Do not rewrite archived source logs. A v2 reader should preserve unknown
future versions as opaque records and avoid semantic parsing. There is no peer
negotiation in this local log writer; any collector that only accepts v1 must be
upgraded first or receive an explicit v1 compatibility projection, never a
lossy silent downgrade.

`record_id` is generated once per emitted request record and remains unchanged
when that log event is redelivered or replayed. A collector can use it with the
producer/instance ID as an idempotency key and compare `payload_hash` (computed
by the collector) to detect ID collisions. The gateway itself has no quarantine
queue, replay worker, or persistent idempotency ledger; those belong in a log
collector that owns ingestion and replay state.

---

## Why a custom gateway?

Wrapping a CLI as an MCP tool has its own set of pain points beyond what the raw CLI provides. This gateway adds:

- **HTTP transport** with bearer / OAuth 2.1 / Auth0 (raw CLIs are stdio only)
- **Per-subcommand tool discovery** from `--help` output (no manual schema authoring)
- **Per-IP rate limiting**
- **Graceful shutdown** with drain timeout
- **stdio lifecycle hardening** (parent watchdog, idle timeout, boot timeout)
- **Centralized env-driven config** with sensible defaults

---

## Files

```
cli2mcp-gateway/
├── src/
│   ├── server.mjs          # dual-transport entry + HTTP server
│   ├── box-config.mjs      # YAML box loader + zod schema
│   ├── tool-aggregator.mjs # per-service → flat tool list merger
│   ├── workspace.mjs       # managed single-root workspace runtime
│   ├── help-parser.js      # argparse-style --help → JSON Schema inference
│   ├── service-env.mjs     # per-service env merging (strips task tokens)
│   └── adapters/           # mcp-stdio / mcp-http upstream adapters
├── test/                    # node --test specs
├── test-fixtures/          # stub MCP servers for e2e tests
├── docs/                   # multi-upstream example config, release notes
├── .env.example
├── .gitignore
├── package.json
├── README.md
└── LICENSE
```

The CLI runs in whatever directory you point it at via `CLI_CWD` — no `sandbox/` is created by default. Create that path yourself if you want a sandboxed workspace. For multi-service `box.yaml` deployments, configure a `workspace.path` per service instead — see [Managed workspace](#managed-workspace).

---

## TODO

- [ ] Normalize generated MCP tool names to identifier-safe names: convert `-` and other non-identifier characters in CLI command path segments to `_` for the MCP-facing tool name, while preserving the original CLI command path for dispatch. Example: `ashare jygs industrial-chains` → MCP tool `ashare_jygs__industrial_chains`, with dispatch path `['jygs', 'industrial-chains']`.
- [ ] Add regression tests covering nested commands with hyphens to ensure tool discovery, `tools/list`, and `tools/call` remain compatible across MCP clients that map tool names to language-level function identifiers.

---

## License

MIT © drtx32
