// Windows Task Scheduler runs the server at boot using the installing user's
// batch logon token. Only registration and the LAN firewall rule need elevation.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";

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

function elevated(script) {
  const inner = encoded("$ErrorActionPreference='Stop'\ntry {\n" + script +
    "\n} catch { Write-Host $_ -ForegroundColor Red; if ([Environment]::UserInteractive) { Read-Host 'Press Enter to close' }; exit 1 }");
  // The payload is fixed before UAC. Password entry occurs only in the
  // elevated Windows credential prompt and never in process arguments/files.
  const launch = "$ErrorActionPreference='Stop'; $p=Start-Process -Verb RunAs -Wait -PassThru " +
    "-FilePath " + psLiteral(powershell) + " -ArgumentList '-NoLogo','-NoProfile','-EncodedCommand','" + inner + "'; exit $p.ExitCode";
  execFileSync(powershell, ["-NoLogo", "-NoProfile", "-EncodedCommand", encoded(launch)], { windowsHide: true });
}

export function registerTask(options) {
  const sid = execFileSync(powershell, ["-NoProfile", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8", windowsHide: true }).trim();
  elevated(registrationScript({ ...options, sid }));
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
$registered = $false
$rule = $false
try {
  Register-ScheduledTask -TaskName $name -TaskPath '\\' -Trigger (New-ScheduledTaskTrigger -AtStartup) -Action $action -Settings $settings -User $user -Password $cred.GetNetworkCredential().Password -RunLevel Limited -ErrorAction Stop | Out-Null
  $registered = $true
  $schedule = New-Object -ComObject 'Schedule.Service'
  $schedule.Connect()
  $task = $schedule.GetFolder('\\').GetTask($name)
  $task.SetSecurityDescriptor("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;GRGX;;;$($sid.Value))", 0)
  New-NetFirewallRule -Name $name -DisplayName "Agent Loft ($name)" -Direction Inbound -Program ${psLiteral(node)} -Protocol TCP -LocalPort ${port} -RemoteAddress LocalSubnet -Profile Private -Action Allow | Out-Null
  $rule = $true
  Start-ScheduledTask -TaskName $name -TaskPath '\\'
} catch {
  if ($registered) { Unregister-ScheduledTask -TaskName $name -TaskPath '\\' -Confirm:$false }
  if ($rule) { Remove-NetFirewallRule -Name $name }
  throw
} finally { $cred = $null }
`;
}

export function unregisterTask(home) {
  elevated(removalScript(home));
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
