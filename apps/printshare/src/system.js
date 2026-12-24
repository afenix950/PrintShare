'use strict';
/** Windows system integration: admin check, firewall, network profile, spooler, compatibility fixes, autostart. */
const ps = require('./ps');
const { q, arr } = ps;

// Locale-independent firewall group ids (work on Russian/Uzbek/English Windows alike)
const GROUP_FILE_PRINT = '@FirewallAPI.dll,-28502'; // File and Printer Sharing
const GROUP_DISCOVERY = '@FirewallAPI.dll,-32752'; // Network Discovery
const RULE_TCP = 'PrintShare (TCP)';
const RULE_UDP = 'PrintShare (UDP discovery)';
const TASK_NAME = 'PrintShare';

async function isAdmin() {
  const out = await ps.run(
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
  );
  return out.trim() === 'True';
}

async function firewallStatus() {
  return ps.json(`
function St($g) {
  $r = @(Get-NetFirewallRule -Group $g -Direction Inbound -ErrorAction SilentlyContinue)
  [pscustomobject]@{ total = $r.Count; enabled = @($r | Where-Object { $_.Enabled -eq 'True' }).Count }
}
$own = @(Get-NetFirewallRule -DisplayName ${q(RULE_TCP)}, ${q(RULE_UDP)} -ErrorAction SilentlyContinue)
ConvertTo-Json -Compress -Depth 3 -InputObject @{
  fileSharing = (St ${q(GROUP_FILE_PRINT)})
  discovery   = (St ${q(GROUP_DISCOVERY)})
  ownRules    = $own.Count
  ownPorts    = (@($own | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalPort }) | ForEach-Object { [string]$_ })
}`);
}

/**
 * Enables File and Printer Sharing + Network Discovery (non-public profiles)
 * and opens our own TCP ports (RAW servers, web page) and the UDP discovery port.
 */
async function configureFirewall(tcpPorts, udpPort) {
  const ports = [...new Set(tcpPorts.map((p) => Number(p)).filter((p) => p > 0 && p < 65536))];
  const tcpPart = ports.length
    ? `New-NetFirewallRule -DisplayName ${q(RULE_TCP)} -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${ports
        .map((p) => q(String(p)))
        .join(',')} -Profile Domain,Private | Out-Null`
    : '';
  await ps.run(`
foreach ($g in @(${q(GROUP_FILE_PRINT)}, ${q(GROUP_DISCOVERY)})) {
  Get-NetFirewallRule -Group $g -Direction Inbound -ErrorAction SilentlyContinue |
    Where-Object { $_.Profile.ToString() -ne 'Public' } |
    Enable-NetFirewallRule
}
Get-NetFirewallRule -DisplayName ${q(RULE_TCP)}, ${q(RULE_UDP)} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
${tcpPart}
New-NetFirewallRule -DisplayName ${q(RULE_UDP)} -Direction Inbound -Action Allow -Protocol UDP -LocalPort ${q(
    String(udpPort)
  )} -Profile Domain,Private | Out-Null
`);
}

async function networkProfiles() {
  const data = await ps.json(`
$p = @(Get-NetConnectionProfile | ForEach-Object {
  [pscustomobject]@{
    index    = [int]$_.InterfaceIndex
    alias    = [string]$_.InterfaceAlias
    name     = [string]$_.Name
    category = [string]$_.NetworkCategory
  }
})
ConvertTo-Json -Compress -InputObject $p`);
  return arr(data);
}

async function setNetworkPrivate(index) {
  await ps.run(`Set-NetConnectionProfile -InterfaceIndex ${Number(index) | 0} -NetworkCategory Private`);
}

async function restartSpooler() {
  await ps.run('Restart-Service -Name Spooler -Force', { timeout: 60000 });
}

/**
 * Windows 10/11 "0x0000011b" / "0x00000709" fixes for printer sharing.
 * enable=true lowers RPC privacy requirements (server) and switches the client to named pipes.
 */
async function compatFix(enable) {
  if (enable) {
    await ps.run(`
New-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Print' -Name 'RpcAuthnLevelPrivacyEnabled' -PropertyType DWord -Value 0 -Force | Out-Null
$k = 'HKLM:\\Software\\Policies\\Microsoft\\Windows NT\\Printers\\RPC'
if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }
New-ItemProperty -Path $k -Name 'RpcUseNamedPipeProtocol' -PropertyType DWord -Value 1 -Force | Out-Null
New-ItemProperty -Path $k -Name 'RpcProtocols' -PropertyType DWord -Value 7 -Force | Out-Null
Restart-Service -Name Spooler -Force`);
  } else {
    await ps.run(`
Remove-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Print' -Name 'RpcAuthnLevelPrivacyEnabled' -ErrorAction SilentlyContinue
$k = 'HKLM:\\Software\\Policies\\Microsoft\\Windows NT\\Printers\\RPC'
Remove-ItemProperty -Path $k -Name 'RpcUseNamedPipeProtocol','RpcProtocols' -ErrorAction SilentlyContinue
Restart-Service -Name Spooler -Force`);
  }
}

async function compatStatus() {
  const out = await ps.run(`
$v = (Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Print' -Name 'RpcAuthnLevelPrivacyEnabled' -ErrorAction SilentlyContinue).RpcAuthnLevelPrivacyEnabled
if ($v -eq 0) { 'True' } else { 'False' }`);
  return out.trim() === 'True';
}

/** Autostart through Task Scheduler (works with requireAdministrator, unlike the Run key). */
async function setAutostart(enable, exePath, args) {
  if (!enable) {
    await ps.run(`Unregister-ScheduledTask -TaskName ${q(TASK_NAME)} -Confirm:$false -ErrorAction SilentlyContinue`);
    return;
  }
  await ps.run(`
$user = "$env:USERDOMAIN\\$env:USERNAME"
$a = New-ScheduledTaskAction -Execute ${q(exePath)} -Argument ${q(args || '--hidden')}
$t = New-ScheduledTaskTrigger -AtLogOn -User $user
$p = New-ScheduledTaskPrincipal -UserId $user -RunLevel Highest -LogonType Interactive
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName ${q(TASK_NAME)} -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null`);
}

async function autostartStatus() {
  const out = await ps.run(
    `if (Get-ScheduledTask -TaskName ${q(TASK_NAME)} -ErrorAction SilentlyContinue) { 'True' } else { 'False' }`
  );
  return out.trim() === 'True';
}

/** Every connected non-domain network becomes "Private" (Windows hides PCs on "Public" networks). */
async function setAllNetworksPrivate() {
  const out = await ps.run(`
$changed = @()
Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' } | ForEach-Object {
  Set-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -NetworkCategory Private
  $changed += [string]$_.InterfaceAlias
}
$changed -join ', '`);
  return out ? out.split(', ').filter(Boolean) : [];
}

/**
 * Services needed for printer sharing and for the PC to be visible in the network:
 * print spooler, file server (SMB), function discovery, SSDP/UPnP.
 */
async function ensureSharingServices() {
  const data = await ps.json(`
$want = @(
  @{ n = 'Spooler';           t = 'Automatic' },
  @{ n = 'LanmanServer';      t = 'Automatic' },
  @{ n = 'LanmanWorkstation'; t = 'Automatic' },
  @{ n = 'FDResPub';          t = 'Automatic' },
  @{ n = 'fdPHost';           t = 'Automatic' },
  @{ n = 'SSDPSRV';           t = 'Manual' },
  @{ n = 'upnphost';          t = 'Manual' }
)
$res = @()
foreach ($w in $want) {
  $s = Get-Service -Name $w.n -ErrorAction SilentlyContinue
  if (-not $s) { continue }
  $err = ''
  try {
    if ($s.StartType -eq 'Disabled' -or ($w.t -eq 'Automatic' -and $s.StartType -ne 'Automatic')) { Set-Service -Name $w.n -StartupType $w.t }
    if ((Get-Service -Name $w.n).Status -ne 'Running') { Start-Service -Name $w.n -ErrorAction Stop }
  } catch { $err = $_.Exception.Message }
  $res += [pscustomobject]@{ name = $w.n; display = [string]$s.DisplayName; running = ((Get-Service -Name $w.n).Status -eq 'Running'); error = $err }
}
ConvertTo-Json -Compress -InputObject $res`);
  return arr(data);
}

/** Start the app again with a UAC prompt (used when it was launched without admin rights). */
async function relaunchElevated(exePath, args) {
  try {
    await ps.run(
      `Start-Process -FilePath ${q(exePath)} ${args ? `-ArgumentList ${q(args)}` : ''} -Verb RunAs`,
      { timeout: 120000 }
    );
  } catch (e) {
    if (/cancel|отмен/i.test(e.message)) throw new Error('Запуск от имени администратора отменён');
    throw e;
  }
}

module.exports = {
  relaunchElevated,
  setAllNetworksPrivate,
  ensureSharingServices,
  isAdmin,
  firewallStatus,
  configureFirewall,
  networkProfiles,
  setNetworkPrivate,
  restartSpooler,
  compatFix,
  compatStatus,
  setAutostart,
  autostartStatus,
};
