import { isAbsolute } from "node:path";
const root = process.argv[2];
if (process.platform !== "win32" || process.argv.length !== 3 || !root || !isAbsolute(root)) {
  throw new Error("invalid Windows daemon profile");
}
process.env.CLI2MCP_RUNTIME_HOME = root;
process.env.CLI2MCP_RUNTIME_WIN = "1";
const { runRuntimeDaemon } = await import("./daemon.mjs");
await runRuntimeDaemon();
