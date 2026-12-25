# HTTP bearer operation policies

These policies are an explicit opt-in for HTTP with bearer-only authentication. The
existing shared-token behavior is unchanged when no operation policy file is set.
When set, only credentials in the file can open or use MCP sessions. A legacy
shared token is not an additional fallback. Revoking a credential or editing its
policy requires reconnecting affected sessions. Do not combine the setting with
Auth0, OAuth, or server-side stdio transport.

```yaml
auth:
  mode: bearer
  operation_policies_file: ./operation-policies.json
```

The JSON file path is relative to the box YAML. Use an owner-only regular file
(0600), or on POSIX a root-owned, service-group-readable file (0640) under a
root-controlled directory. Protect the file and its parent from modification by
wrapped commands; permission checks are not a substitute for isolating subprocess
write access. Replace policy files atomically. Store only hashes of independently
generated high-entropy bearer tokens, not bearer values, in the JSON file.

```json
[
  {
    "name": "reports-reader",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "cli": {
      "reports": [
        {
          "path": ["report", "list"],
          "args": {
            "limit": {"flag": "--limit", "type": "integer", "min": 1, "max": 50},
            "format": {"flag": "--format", "type": "enum", "values": ["json"]}
          }
        }
      ]
    },
    "workspace": {"reports": ["list", "read"]},
    "mcp_tools": []
  }
]
```

The hash above is a placeholder. The `cli` and `workspace` keys refer to
service names in the YAML. Unconfigured services, commands and workspace
operations are not exposed or executable for that credential.

- **Normal:** existing independently exposed command tools are visible only if
  their exact command path has a grant. Pass named option values directly to the
  tool. The public tool name and presentation still come from CLI discovery.
- **Dual and Triple:** scoped `help` lists authorized command paths and named
  argument schemas without running upstream help. Scoped `run` uses an exact
  `commandPath` and a named `args` object. Gateway-only `responseMode` still
  controls the response, and is not sent to the CLI. Example:
  `{"commandPath":["report","list"],"args":{"limit":10,"format":"json"},"responseMode":"structured"}`.
- **Workspace:** configure separately via the action list (`dir`, `list`,
  `stat`, `read`, `extract`, `upload`). Policy cannot enable actions the
  service or transport does not support. Upload grants only the Gateway
  workspace ticket action, never an upstream publish or upload command.
- **Direct MCP:** `mcp_tools` optionally lists exact published direct MCP tool
  names. Unlisted tools do not appear. The upstream retains its own input
  schema, authentication and tool semantics.

Option definitions are user-facing keys mapped to flags chosen by the operator.
Supported types are `boolean` (a switch when true), `enum`, bounded nonnegative
`integer`, bounded `string` (`max_length`), or bounded `text` (`max_length`) for
content the caller composes, such as a YAML document. A `text` value may span
lines: tab, newline and carriage return are content, and every other control
character stays rejected, as does a value that starts with `-`. Use
`required: true` when the option must be present. Scoped calls do not accept arbitrary argv, positional
values or stdin. Only declare options whose effects are permitted for the role;
do not declare credential selectors or arbitrary path/command arguments as
free-form string options. Configure real executable command paths, not grouping
commands.

Older private deployments and draft PR #24 use `bearer_policies_file`. That
format and its tool-name permissions are **not** silently migrated. Translate
each grant into explicit operation and workspace actions, compare the two
role-specific catalogs and behavior, and leave the original deployment
unchanged until acceptance. In particular, a legacy permission for `run` or
the workspace tool name must not become broad operation or action access.
