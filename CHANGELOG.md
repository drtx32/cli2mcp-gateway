# Changelog

## 1.1.0 (unreleased)

Changes on main since the commit used to publish npm `1.0.1`.

- Add runtime-managed Gateway instances and a shared configuration/startup path for CLI boxes (#22).
- Extract common workspace archive formats and automatically clean up expired workspaces (#20).
- Expand CLI tool responses with explicit response modes, opt-in JSON adaptation, and richer request-log metadata (#15–18).
- Preserve upstream MCP tool metadata and describe Normal-mode CLI arguments in the MCP catalog before invocation (#13, #27).
- Add and harden the gated maintenance workflow (#25, #26).

- Show the installed package version with `cli2mcp-gateway --version` and advertise that same version in MCP initialization over HTTP and stdio.
