const binary = "cli2mcp-gateway";
const helpOption = ["-h, --help", "Show this help and exit."];
const configFile = ["--config-file FILE", "Read the Gateway configuration (--config is an alias)."];
const envDir = ["--env-dir DIR", "Resolve relative env files from DIR (default: config directory)."];

const config = {
  description: "Inspect Gateway configuration without starting a service.",
  commands: {
    check: {
      description: "Validate the configuration and summarize its services.",
      usage: "--config-file FILE [OPTIONS]",
      options: [configFile, envDir],
      example: "--config-file ./box.yaml",
    },
    list: {
      description: "Show the services and adapters defined in a configuration.",
      usage: "--config-file FILE [OPTIONS]",
      options: [configFile, envDir],
      example: "--config-file ./box.yaml",
    },
  },
};

const box = {
  description: "Manage Gateway instances in the local Box runtime.",
  commands: {
    up: {
      description: "Register a Box from a configuration and start it.",
      usage: "--config-file FILE",
      options: [configFile],
      example: "--config-file ./box.yaml",
    },
    list: { description: "List registered Boxes as JSON." },
    logs: {
      description: "Read the stdout and stderr logs for a Box.",
      usage: "<name-or-id> [OPTIONS]",
      options: [
        ["--tail N", "Show the last N lines of each log (default: 100)."],
        ["--follow", "Keep watching for new log output."],
      ],
      example: "demo --tail 25",
    },
    start: { description: "Start a registered Box.", usage: "<name-or-id>", example: "demo" },
    stop: { description: "Stop a running Box.", usage: "<name-or-id>", example: "demo" },
    restart: { description: "Restart a Box.", usage: "<name-or-id>", example: "demo" },
  },
};

const daemon = {
  description: "Manage the local Box daemon, not standalone Gateway services.",
  notes: ["Stopping the daemon stops its Boxes; starting it does not resume them."],
  commands: {
    start: { description: "Start the local Box daemon." },
    stop: { description: "Stop the daemon and the Boxes it manages." },
    restart: { description: "Stop and restart the local Box daemon." },
    status: { description: "Show daemon status as JSON without starting it." },
    autostart: {
      description: "Manage automatic startup for the local Box daemon.",
      notes: [
        "Uses Linux systemd, macOS launchd, or Windows Task Scheduler.",
        "On macOS and Windows the daemon starts when the user logs in.",
      ],
      commands: {
        enable: { description: "Enable autostart for the default runtime profile." },
        disable: { description: "Disable autostart for the default runtime profile." },
        status: { description: "Show the autostart configuration as JSON." },
      },
    },
  },
};

const root = {
  description: "Expose CLI commands as MCP tools and transfer workspace files.",
  commands: {
    server: {
      description: "Run the Gateway and manage Boxes, settings, and paired clients.",
      commands: {
        serve: {
          description: "Run the Gateway in the foreground.",
          usage: "[OPTIONS]",
          options: [
            configFile, envDir,
            ["--http", "Use Streamable HTTP rather than the configured transport."],
            ["--stdio", "Use stdio rather than the configured transport."],
          ],
          notes: ["Transport follows the configuration; without a config, the default is HTTP."],
          example: "--config-file ./box.yaml --http",
        },
        box,
        daemon,
        config,
        pair: {
          description: "Create a one-time pairing code for a workspace.",
          usage: "--workspace NAME",
          options: [["--workspace NAME", "Workspace to grant access to."]],
          notes: ["Set CLI2MCP_TRANSFER_SOCKET to the server's local transfer admin socket."],
          example: "--workspace media",
        },
        "upload-ticket": {
          description: "Issue a short-lived ticket for one raw HTTPS file upload.",
          usage: "--workspace NAME --type MEDIA",
          options: [["--workspace NAME", "Workspace to receive the upload."], ["--type MEDIA", "A workspace-enabled media type: png, wav, or mp4."]],
          notes: ["Set CLI2MCP_TRANSFER_SOCKET to the local transfer admin socket. The returned token cannot call MCP."],
          example: "--workspace media --type png",
        },
        revoke: {
          description: "Revoke a paired client's workspace transfer access.",
          usage: "<client-id>",
          notes: ["Set CLI2MCP_TRANSFER_SOCKET to the server's local transfer admin socket."],
          example: "123e4567-e89b-42d3-a456-426614174000",
        },
      },
    },
    client: {
      description: "Pair with a Gateway and transfer files to a workspace.",
      commands: {
        pair: {
          description: "Pair with a Gateway using its URL and an eight-digit code.",
          usage: "<gateway-url>",
          notes: ["The code is prompted separately; use the Gateway's HTTPS origin."],
          example: "https://gateway.example.com",
        },
        list: { description: "List paired workspaces and their file limits as JSON." },
        workspace: {
          description: "List or upload files in a paired workspace.",
          commands: {
            ls: {
              description: "List files in the workspace's gateway-uploads folder.",
              usage: "<workspace> [gateway-uploads | --upload-id ID]",
              options: [["--upload-id ID", "Look up one upload by its UUID, outside the listing limit."]],
              notes: ["If an upload was not confirmed, look up its ID before trying again."],
              example: "media --upload-id 123e4567-e89b-42d3-a456-426614174000",
            },
            push: {
              description: "Upload one allowed local media file to a paired workspace.",
              usage: "<workspace> <local-file>",
              example: "media ./cover.png",
            },
          },
        },
      },
    },
  },
};

// These commands still work when explicitly invoked but are never listed in
// top-level help. Scoped forms and compatibility aliases share their docs.
const legacy = {
  ...Object.fromEntries(["serve", "box", "config"].map(name => [name, root.commands.server.commands[name]])),
  list: box.commands.list,
  logs: { ...box.commands.logs, usage: "<id> [OPTIONS]", example: "box-id --tail 25" },
  ...Object.fromEntries(["start", "stop", "restart"].map(name => [
    name, { ...box.commands[name], usage: "<id>", example: "box-id" },
  ])),
  create: {
    description: "Register a Box, with optional start.",
    usage: "--name NAME --config FILE [--start]",
    options: [["--name NAME", "Set the Box name."], ["--config FILE", "Read the Box configuration."], ["--start", "Start the Box after registering it."]],
    example: "--name demo --config ./box.yaml",
  },
  delete: { description: "Delete a registered Box.", usage: "<id>", example: "box-id" },
  get: { description: "Show a Box's metadata as JSON.", usage: "<id>", example: "box-id" },
  rename: {
    description: "Rename a registered Box.",
    usage: "<id> <name>",
    example: "box-id renamed",
  },
  update: {
    description: "Change the configuration of a registered Box.",
    usage: "<id> --config FILE",
    options: [["--config FILE", "Read the replacement configuration."]],
    example: "box-id --config ./box.yaml",
  },
};

const bareHelp = new Set(["", "server", "client", "server box", "box", "server daemon"]);
const isHelp = value => value === "--help" || value === "-h";

function table(heading, rows) {
  const width = Math.max(...rows.map(([label]) => label.length));
  return [heading + ":", ...rows.map(([label, description]) => "  " + label.padEnd(width) + "  " + description)].join("\n");
}

function render(node, path) {
  const command = [binary, ...path].join(" ");
  const usage = node.usage ?? (node.commands ? "[OPTIONS] COMMAND [ARGS]..." : "[OPTIONS]");
  const sections = [`Usage: ${command} ${usage}`, node.description];
  if (node.commands) {
    sections.push(table("Commands", Object.entries(node.commands).map(([name, child]) => [name, child.description])));
  }
  sections.push(table("Options", [...(node.options ?? []), helpOption]));
  if (node.notes) sections.push(node.notes.join("\n"));
  if (node.example !== undefined || !node.commands) {
    sections.push("Example:\n  " + command + (node.example ? " " + node.example : ""));
  } else {
    sections.push(`Run '${command} COMMAND --help' for command-specific help.`);
  }
  return sections.join("\n\n");
}

export function cliHelp(argv) {
  const delimiter = argv.indexOf("--");
  const beforeDelimiter = delimiter === -1 ? argv : argv.slice(0, delimiter);
  const flag = beforeDelimiter.findIndex(isHelp);
  const args = flag === -1 ? beforeDelimiter : beforeDelimiter.slice(0, flag);
  let node = root;
  const path = [];
  for (const arg of args) {
    const children = node === root && Object.hasOwn(legacy, arg) ? legacy : node.commands;
    if (!children || !Object.hasOwn(children, arg)) break;
    node = children[arg];
    path.push(arg);
  }
  if (flag === -1 && (path.length !== argv.length || !bareHelp.has(path.join(" ")))) return null;
  // Preserve the existing identical help for standalone and scoped serve.
  if (path.length === 1 && path[0] === "serve") path.unshift("server");
  return render(node, path);
}
