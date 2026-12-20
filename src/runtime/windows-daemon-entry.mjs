import { isAbsolute, join, normalize } from "node:path";
import { homedir } from "node:os";
const root = process.argv[2];
if (process.platform !== "win32" || process.argv.length !== 3 || !root || !isAbsolute(root)) {
  throw new Error("invalid Windows daemon profile");
}
process.env.CLI2MCP_RUNTIME_HOME = root;
process.env.CLI2MCP_RUNTIME_WIN = "1";
// An existing legacy manager may have been started independently since the task
// was registered. Do not share its default registry at the user's next login.
const standardRoot = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "cli2mcp-gateway");
if (normalize(root).toLowerCase() === normalize(standardRoot).toLowerCase()) {
  const { requestLegacy } = await import("./client.mjs");
  try {
    await requestLegacy("runtime_status", {}, 1500);
    throw new Error("legacy daemon is running; refusing to share its registry");
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ECONNREFUSED") throw e;
  }
}
const { runRuntimeDaemon } = await import("./daemon.mjs");
await runRuntimeDaemon();
