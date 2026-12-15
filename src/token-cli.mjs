import { parseArgs } from "node:util";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { loadBoxConfig } from "./box-config.mjs";
import { addBearerPolicy } from "./bearer-policies.mjs";

const label = /^[a-zA-Z0-9_-]{1,64}$/;
export const tokenCreateUsage = [
  "Usage: cli2mcp-gateway token create [options]",
  "",
  "Options:",
  "  --box NAME           Use a registered box YAML",
  "  --config-file FILE   Use a box YAML by path instead",
  "  --profile NAME       Use a permission profile from YAML",
  "  --name LABEL         Name this token",
  "  --out FILE           Private output (default: tokens/<name>.env)",
  "  --tools LIST         Advanced: exact comma-separated MCP tool names",
  "  --policy-file FILE   Advanced: direct policy file; requires --tools, --name and --out",
  "",
  "Omit --profile and --tools to choose a profile interactively.",
].join("\n");

export async function createToken(argv, io = {input:process.stdin,output:process.stdout}) {
  const {values,tokens} = parseArgs({args:argv,allowPositionals:false,strict:true,tokens:true,options:{
    box:{type:"string"},"config-file":{type:"string"},"policy-file":{type:"string"},
    profile:{type:"string"},name:{type:"string"},tools:{type:"string"},out:{type:"string"},
    help:{type:"boolean",short:"h"}
  }});
  if (new Set(tokens.map(t=>t.name)).size !== tokens.length) throw Error("Each flag can only be set once.");
  if (values.help) { io.output.write(tokenCreateUsage+"\n"); return; }
  if ([values.box,values["config-file"],values["policy-file"]].filter(Boolean).length !== 1) throw Error("Choose exactly one of --box, --config-file, or --policy-file.");
  if (values.profile !== undefined && values.tools !== undefined) throw Error("Choose --profile or --tools, not both.");
  let policyPath, configPath, profiles = {};
  if (values["policy-file"]) {
    policyPath = resolve(values["policy-file"]);
    if (!values.tools || !values.name || !values.out || values.profile) throw Error("--policy-file requires --tools, --name, and --out.");
  } else {
    if (values.box && !/^[a-z][a-z0-9_-]{0,63}$/.test(values.box)) throw Error("Invalid box name.");
    configPath = realpathSync(values["config-file"] ?? resolve(process.env.CLI2MCP_BOX_DIR || "/etc/cli2mcp/boxes",values.box+".yaml"));
    const { config } = loadBoxConfig(configPath);
    policyPath = config.auth.bearer_policies_file;
    if (config.auth.mode !== "bearer" || !policyPath) throw Error("Box does not use scoped Bearer tokens.");
    profiles = config.auth.bearer_profiles ?? {};
  }
  let name=values.name, selected=values.profile, tools=values.tools?.split(",").map(t=>t.trim());
  if (selected && !Object.hasOwn(profiles,selected)) throw Error("Unknown profile. Available: "+Object.keys(profiles).join(", "));
  let commands;
  const applyProfile = profile => {
    tools = Array.isArray(profile) ? profile : profile.tools;
    commands = Array.isArray(profile) ? undefined : profile.commands;
  };
  if (selected) applyProfile(profiles[selected]);
  const interactive = !tools || !name;
  if (interactive) {
    if (!io.input.isTTY || !io.output.isTTY) throw Error("For scripts, pass --name and --profile (or --tools).");
    const choices=Object.entries(profiles);
    const rl=createInterface(io);
    try {
      if (!tools) {
        if (!choices.length) throw Error("No profiles in this box. Add auth.bearer_profiles or pass --tools.");
        io.output.write("Choose a permission profile:\n"+choices.map(([k,v],i)=>"  "+(i+1)+". "+k+" ("+(Array.isArray(v)?v:v.tools).length+" tools)").join("\n")+"\n");
        const pick=(await rl.question("Profile number or name (Enter cancels): ")).trim();
        if (!pick) return;
        selected=/^[1-9][0-9]*$/.test(pick)?choices[Number(pick)-1]?.[0]:pick;
        if (!selected || !Object.hasOwn(profiles,selected)) throw Error("Unknown profile; nothing created.");
        applyProfile(profiles[selected]);
      }
      if (!name) name=(await rl.question("Token name (Enter cancels): ")).trim();
      if (!name) return;
      if (!label.test(name)) throw Error("Invalid token name.");
      io.output.write("Token: "+name+"\nTools: "+tools.join(", ")+"\n"+(commands ? "Command scopes: "+JSON.stringify(commands)+"\n" : ""));
      if (!/^y(es)?$/i.test((await rl.question("Create this token? [y/N] ")).trim())) return;
    } finally { rl.close(); }
  }
  if (!label.test(name)) throw Error("Invalid token name.");
  let outputPath;
  if (values.out) outputPath=resolve(values.out);
  else {
    const dir=resolve(dirname(configPath),"tokens");
    try { mkdirSync(dir,{mode:0o700}); } catch(e) { if(e.code!=="EEXIST") throw e; }
    const info=lstatSync(dir);
    if(!info.isDirectory() || info.mode&0o077 || (process.getuid && info.uid!==process.getuid())) throw Error("Token directory must be owned by the caller and private (0700).");
    outputPath=resolve(dir,name+".env");
  }
  addBearerPolicy(policyPath,name,tools,outputPath,commands);
  io.output.write("Token created: "+outputPath+"\n");
}
