import { readFileSync } from "node:fs";

// The same installed package metadata is used by the CLI and both MCP transports.
export const gatewayVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
