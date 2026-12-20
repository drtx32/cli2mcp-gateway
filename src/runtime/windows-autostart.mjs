import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_ROOT } from "./paths.mjs";

const taskName = "CLI2MCP-Gateway-" + createHash("sha256")
  .update(normalize(RUNTIME_ROOT).toLowerCase()).digest("hex").slice(0, 24);
const marker = "Managed by cli2mcp-gateway server daemon: " + taskName;
const script = String.raw`$ErrorActionPreference='Stop'
[Console]::InputEncoding=[System.Text.Encoding]::UTF8
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$c = [Console]::ReadLine() | ConvertFrom-Json
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$t = Get-ScheduledTask -TaskPath '\' -TaskName $c.name -ErrorAction SilentlyContinue
if ($t) {
  $owner = [string]$t.Principal.UserId
  if ($owner -notmatch '^S-1-') {
    try { $owner = ([Security.Principal.NTAccount]::new($owner)).Translate([Security.Principal.SecurityIdentifier]).Value }
    catch { throw 'Cannot verify the scheduled task user' }
  }
  if ($t.Description -ne $c.marker -or $owner -ne $me.User.Value -or $t.Principal.RunLevel -ne 'Limited') {
    throw 'Refusing to manage an unrelated scheduled task'
  }
}
switch ($c.command) {
  'enable' {
    if (!$t) {
      $act = New-ScheduledTaskAction -Execute $c.node -Argument $c.arguments
      $tr = New-ScheduledTaskTrigger -AtLogOn -User $me.Name
      $pr = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Limited
      $set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
      Register-ScheduledTask -TaskPath '\' -TaskName $c.name -Action $act -Trigger $tr -Principal $pr -Settings $set -Description $c.marker | Out-Null
    } else {
      Enable-ScheduledTask -InputObject $t | Out-Null
    }
  }
  'start' {
    if (!$t) {throw 'Gateway scheduled task does not exist'}
    Start-ScheduledTask -InputObject $t
  }
  'disable' { if ($t) { Disable-ScheduledTask -InputObject $t | Out-Null } }
  'remove' { if ($t) { Unregister-ScheduledTask -InputObject $t -Confirm:$false } }
  'status' {
    if(!$t){ @{installed=$false;enabled=$false} | ConvertTo-Json -Compress }
    else { @{installed=$true;enabled=[bool]$t.Settings.Enabled;state=[string]$t.State} | ConvertTo-Json -Compress }
  }
  default { throw 'Unknown scheduled task operation' }
}`;

function arg(value) {
  if (/["\x00-\x1f\x7f]/.test(value) || value.endsWith("\\")) throw new Error("invalid Windows scheduled-task argument");
  return '"' + value + '"';
}

export function windowsTask(command) {
  const payload = { name:taskName, marker, command };
  if (command === "enable") {
    payload.node = realpathSync(process.execPath);
    payload.arguments = [
      fileURLToPath(new URL("./windows-daemon-entry.mjs", import.meta.url)), normalize(RUNTIME_ROOT),
    ].map(arg).join(" ");
  }
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const r = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide:true, encoding:"utf8", input:JSON.stringify(payload)+"\n", timeout:15000,
  });
  if (r.status !== 0) throw new Error("Windows Task Scheduler operation failed (" + command + "): " + (r.stderr?.trim()?.slice(0,600) || r.error?.message || "unknown failure"));
  if(command==="status")return JSON.parse(r.stdout.trim());
}
