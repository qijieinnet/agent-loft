// Windows Task Scheduler runs the server at boot using the installing user's
// batch logon token. Only registration and the LAN firewall rule need elevation.
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";

const system32 = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
export const powershell = path.win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
const scheduler = path.win32.join(system32, "schtasks.exe");
export const psLiteral = value => "'" + String(value).replaceAll("'", "''") + "'";
export const encoded = value => Buffer.from(value, "utf16le").toString("base64");
export function taskName(home) {
  return "AgentLoft-" + createHash("sha256").update(path.win32.resolve(home).toLowerCase()).digest("hex").slice(0, 20);
}
export function taskInstalled(home) {
  try {
    execFileSync(scheduler, ["/Query", "/TN", taskName(home)], { windowsHide: true, stdio: "ignore", timeout: 5000 });
    return true;
  } catch { return false; }
}
export function startTask(home) {
  execFileSync(scheduler, ["/Run", "/TN", taskName(home)], { windowsHide: true });
}

// Ignore module search paths inherited from PowerShell 7, third-party tools or
// the user's profile, including in the elevated registration process.
export const systemModules = "$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')\n";

async function elevated(script) {
  const inner = encoded(systemModules + "$ErrorActionPreference='Stop'\ntry {\n" + script +
    "\n} catch { Write-Host $_ -ForegroundColor Red; if ([Environment]::UserInteractive) { Read-Host 'Press Enter to close' }; exit 1 }");
  // The payload is fixed before UAC. Password entry occurs only in the
  // elevated Windows credential prompt and never in process arguments/files.
  const launch = systemModules + "$ErrorActionPreference='Stop'; $p=Start-Process -Verb RunAs -Wait -PassThru " +
    "-FilePath " + psLiteral(powershell) + " -ArgumentList '-NoLogo','-NoProfile','-ExecutionPolicy','RemoteSigned','-EncodedCommand','" + inner + "'; exit $p.ExitCode";
  await new Promise((resolve, reject) => {
    execFile(powershell, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "RemoteSigned", "-Command", launch],
      { windowsHide: true }, err => err ? reject(new Error("Windows 授权或任务注册操作未完成，请查看 Windows 提示后重试。")) : resolve());
  });
}

export function registerTask(options) {
  const sid = execFileSync(powershell, ["-NoProfile", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8", windowsHide: true }).trim();
  return elevated(registrationScript({ ...options, sid }));
}

export function registrationScript({ home, node, host, entry, port, sid }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Web 端口无效");
  if (!/^S-1-[0-9-]+$/.test(sid)) throw new Error("无法读取 Windows 账户 SID");
  const name = taskName(home);
  const args = [host, home, entry].map(s => '"' + path.win32.normalize(s).replace(/\\+$/, match => match + match) + '"').join(" ");
  return `
$name = ${psLiteral(name)}
$sid = New-Object Security.Principal.SecurityIdentifier(${psLiteral(sid)})
$user = $sid.Translate([Security.Principal.NTAccount]).Value
if (Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue) { throw 'This instance is already registered. Uninstall its task before registering again.' }
$cred = Get-Credential -UserName $user -Message 'Start Agent Loft before Windows sign-in. Enter your Windows account password (not your PIN).'
if (!$cred -or $cred.UserName -ne $user) { throw 'Windows account confirmation was cancelled or the account changed.' }
$action = New-ScheduledTaskAction -Execute ${psLiteral(node)} -Argument ${psLiteral(args)} -WorkingDirectory ${psLiteral(home)}
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
${fs.readFileSync(new URL("./windows-batch-logon.ps1", import.meta.url), "utf8")}
$addedRight = $false
$registered = $false
$rule = $false
try {
  $check = [LoftBatchLogon]::Check($cred.GetNetworkCredential())
  if ($check -eq 1385) {
    $addedRight = [LoftBatchLogon]::SetRight($sid, $true)
    $check = [LoftBatchLogon]::Check($cred.GetNetworkCredential())
  }
  if ($check -ne 0) { throw "Windows batch logon failed ($check). Check the account password and local or domain policy." }
  Register-ScheduledTask -TaskName $name -TaskPath '\\' -Trigger (New-ScheduledTaskTrigger -AtStartup) -Action $action -Settings $settings -User $user -Password $cred.GetNetworkCredential().Password -RunLevel Limited -ErrorAction Stop | Out-Null
  $registered = $true
  $schedule = New-Object -ComObject 'Schedule.Service'
  $schedule.Connect()
  $task = $schedule.GetFolder('\\').GetTask($name)
  $task.SetSecurityDescriptor("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;$($sid.Value))", 0)
  New-NetFirewallRule -Name $name -DisplayName "Agent Loft ($name)" -Direction Inbound -Program ${psLiteral(node)} -Protocol TCP -LocalPort ${port} -RemoteAddress LocalSubnet -Profile Private -Action Allow | Out-Null
  $rule = $true
  $running = $task.Run($null)
  if (!$running) { throw 'Windows did not start the task.' }
  $until = (Get-Date).AddSeconds(25)
  $marker = ${psLiteral(path.win32.join(home, "run", "windows-host.json"))}
  do {
    if (Test-Path -LiteralPath $marker) {
      $state = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
      if ((Get-Process -Id $state.pid -ErrorAction SilentlyContinue) -and (Get-ScheduledTask -TaskName $name -TaskPath '\\').State -eq 'Running') { break }
    }
    if ((Get-Date) -gt $until) { throw 'Task registered but failed to start. Check Windows Task Scheduler history.' }
    Start-Sleep -Milliseconds 250
  } while ($true)
} catch {
  if ($registered) { Unregister-ScheduledTask -TaskName $name -TaskPath '\\' -Confirm:$false }
  if ($rule) { Remove-NetFirewallRule -Name $name }
  if ($addedRight) { [void][LoftBatchLogon]::SetRight($sid, $false) }
  throw
} finally { $cred = $null }
`;
}

export function unregisterTask(home) {
  return elevated(removalScript(home));
}

export function removalScript(home) {
  const name = taskName(home);
  return `
$name = ${psLiteral(name)}
$task = Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -InputObject $task
  Unregister-ScheduledTask -InputObject $task -Confirm:$false
}
Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
`;
}
