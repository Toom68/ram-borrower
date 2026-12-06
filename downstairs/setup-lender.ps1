<#
.SYNOPSIS
  Prepare this PC to lend its RAM: run Orca agents for another PC on the same LAN.

.DESCRIPTION
  Run once on the lender ("downstairs") PC. It:
    1. checks orca, git, gh and the agent CLI (devin by default) are installed and logged in
    2. installs Orca's orca-cli + orchestration skills so workers know how to report back
    3. makes sure Orca is running (starts a headless `orca serve` if the app is closed)
    4. allows Orca's port through Windows Firewall on Private networks (needs admin)
    5. sets up the lender folder workspace with probe.ps1, which the borrowing PC runs to
       screenshot this PC (twice, 10 s apart) and check nobody is using it before borrowing
    6. optionally keeps the PC awake and starts Orca at logon
    7. prints the pairing command to run on the borrowing ("upstairs") PC

  The pairing link grants control of this PC's Orca. Copy it straight to the other PC;
  don't commit or share it.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\setup-lender.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\setup-lender.ps1 -NoSleep -Autostart
#>
param(
  [string]$Address,                       # LAN IP the other PC should dial; auto-detected
  [string]$Agent = 'devin',               # agent CLI the workers will use
  [string]$ProjectsDir = (Join-Path $env:USERPROFILE 'orca\projects'),
  [string]$LenderDir = (Join-Path $env:USERPROFILE 'orca\ram-lender'),  # holds probe.ps1; registered as an Orca folder workspace
  [switch]$NoSleep,                       # stop the PC sleeping while plugged in
  [switch]$Autostart,                     # start headless Orca at logon (skip if you open the app yourself)
  [switch]$Rotate                         # replace an unused pairing offer with a fresh one
)
$ErrorActionPreference = 'Stop'

function Ok($m)   { Write-Host "  [ok]   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  [warn] $m" -ForegroundColor Yellow }
function Info($m) { Write-Host "  $m" }
function Has($c)  { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
# PS 5.1 turns native stderr into a terminating NativeCommandError under -ErrorAction Stop.
# Run such calls here so a noisy CLI (e.g. orca's crashpad line) can't kill the script.
function IgnoreErr([scriptblock]$sb) {
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $sb } finally { $ErrorActionPreference = $eap }
}
function OrcaJson([string[]]$a) {
  $out = IgnoreErr { & orca @a --json 2>$null | Out-String }
  $i = $out.IndexOf('{')
  if ($i -lt 0) { return $null }
  try { return $out.Substring($i) | ConvertFrom-Json } catch { return $null }
}
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

Write-Host "`nram-borrower lender setup on $env:COMPUTERNAME`n" -ForegroundColor Cyan

# 1. tools -------------------------------------------------------------------
Write-Host 'Checking tools'
if (-not (Has 'orca')) { throw 'orca CLI not found. Install Orca, open it once, and enable its CLI, then rerun.' }
Ok "orca $(IgnoreErr { (& orca --version 2>$null | Out-String).Trim() })"
if (Has 'git') { Ok 'git' } else { Warn 'git not found: workers cannot clone or push. Install Git for Windows.' }
if (Has $Agent) { Ok $Agent } else { Warn "$Agent not found. Install it and sign in (devin: ``devin auth login``), or workers will fail to start." }
if (Has 'gh') {
  IgnoreErr { & gh auth status *> $null }
  if ($LASTEXITCODE -eq 0) { Ok 'gh is signed in'; IgnoreErr { & gh auth setup-git *> $null } }
  else { Warn 'gh is not signed in: run `gh auth login` so workers can push their branches.' }
} else { Warn 'gh not found: make sure `git push` to GitHub works on this PC, or install GitHub CLI and run `gh auth login`.' }
$totalGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
Ok "$totalGB GB RAM"

# 2. Orca skills for workers -------------------------------------------------
Write-Host "`nInstalling Orca's agent skills"
IgnoreErr { & orca skills install --skill orca-cli --skill orchestration *> $null }
if ($LASTEXITCODE -eq 0) { Ok 'orca-cli, orchestration' } else { Warn 'orca skills install failed; run it yourself: orca skills install --skill orca-cli --skill orchestration' }

New-Item -ItemType Directory -Force -Path $ProjectsDir | Out-Null
Ok "repos will be cloned into $ProjectsDir"

# 3. LAN address -------------------------------------------------------------
if (-not $Address) {
  $cfg = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1
  if ($cfg) { $Address = $cfg.IPv4Address[0].IPAddress }
}
if (-not $Address) { throw 'Could not detect a LAN IP. Rerun with -Address <this PC''s IP>.' }
Write-Host "`nNetwork"
Ok "LAN address $Address"
$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.IPv4Connectivity -ne 'Disconnected' }
foreach ($p in $profiles) {
  if ($p.NetworkCategory -eq 'Public') {
    if ($isAdmin) { Set-NetConnectionProfile -InterfaceIndex $p.InterfaceIndex -NetworkCategory Private; Ok "set network '$($p.Name)' to Private" }
    else { Warn "network '$($p.Name)' is Public; Windows blocks LAN access. Rerun as admin, or set it to Private in Settings > Network." }
  }
}

# 4. Orca running ------------------------------------------------------------
Write-Host "`nOrca runtime"
$status = OrcaJson @('status')
if (-not ($status -and $status.result.runtime.reachable)) {
  Info 'Orca is not running; starting a headless `orca serve` in the background...'
  Start-Process -FilePath (Get-Command orca).Source -ArgumentList @('serve', '--pairing-address', $Address) -WindowStyle Hidden
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 2
    $status = OrcaJson @('status')
    if ($status -and $status.result.runtime.reachable) { break }
  }
  if (-not ($status -and $status.result.runtime.reachable)) { throw 'Orca did not come up. Open the Orca app on this PC and rerun.' }
}
Ok "Orca $($status.result.runtime.appVersion) is running"

# 4b. lender folder + screenshot probe ----------------------------------------
Write-Host "`nLender check (screenshots before borrowing)"
New-Item -ItemType Directory -Force -Path $LenderDir | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'probe.ps1') -Destination (Join-Path $LenderDir 'probe.ps1') -Force
Ok "probe.ps1 copied to $LenderDir"
$repos = OrcaJson @('repo', 'list')
$norm = { param($p) ($p -replace '\\', '/').TrimEnd('/').ToLowerInvariant() }
$known = $repos -and ($repos.result.repos | Where-Object { (& $norm $_.path) -eq (& $norm $LenderDir) })
if ($known) { Ok 'already an Orca folder workspace' }
else {
  $added = OrcaJson @('repo', 'add', '--path', $LenderDir, '--kind', 'folder')
  if ($added -and $added.ok) { Ok 'added to Orca as a folder workspace ("ram-lender")' }
  else { Warn "could not add it to Orca; run: orca repo add --path `"$LenderDir`" --kind folder" }
}
# Screenshots only work from the logged-in desktop session; check that now.
$probeOut = IgnoreErr { & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $LenderDir 'probe.ps1') -Interval 1 2>&1 | Out-String }
if ($probeOut -match 'RB_PROBE_END') { Ok 'test screenshot worked' }
else { Warn "test screenshot failed; the lender check will report 'unknown' and ask before borrowing:`n$probeOut" }

# 5. pairing offer -----------------------------------------------------------
$pairArgs = @('pair', '--address', $Address)
if ($Rotate) { $pairArgs += '--rotate' }
# Walk the JSON receipt and collect every string / port-like value, whatever its shape.
function Walk($o, [System.Collections.ArrayList]$strings, [System.Collections.ArrayList]$ports, [string]$key = '') {
  if ($null -eq $o) { return }
  if ($o -is [string]) { [void]$strings.Add($o); return }
  if ($o -is [ValueType]) { if ($key -match 'port$') { [void]$ports.Add([string]$o) }; return }
  if ($o -is [System.Collections.IEnumerable]) { foreach ($x in $o) { Walk $x $strings $ports $key }; return }
  foreach ($p in $o.PSObject.Properties) { Walk $p.Value $strings $ports $p.Name }
}
$pair = OrcaJson $pairArgs
if (-not ($pair -and $pair.ok)) { IgnoreErr { & orca @pairArgs }; throw 'orca pair did not return a pairing link (see output above).' }
$strings = New-Object System.Collections.ArrayList; $ports = New-Object System.Collections.ArrayList
Walk $pair.result $strings $ports
$code = $strings | Where-Object { $_ -like 'orca://pair*' } | Select-Object -First 1
if (-not $code) { $pair | ConvertTo-Json -Depth 8 | Write-Host; throw 'orca pair returned no orca://pair link (see output above).' }
$port = $ports | Select-Object -First 1
if (-not $port) { $port = ($strings | ForEach-Object { [regex]::Match($_, '^(?:wss?|https?)://[^/:]+:(\d+)').Groups[1].Value } | Where-Object { $_ } | Select-Object -First 1) }
if (-not $port) { $port = '6768' }

# 6. firewall ----------------------------------------------------------------
Write-Host "`nFirewall"
$ruleName = 'Orca RAM lender'
if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) { Ok "rule '$ruleName' already exists" }
elseif ($isAdmin) {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Private | Out-Null
  Ok "allowed TCP $port inbound on Private networks"
} else {
  Warn "not admin, so no firewall rule was added. If pairing cannot connect, run this in an admin PowerShell:"
  Info "    New-NetFirewallRule -DisplayName '$ruleName' -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Private"
}

# 7. optional: stay awake + autostart ---------------------------------------
if ($NoSleep) {
  & powercfg /change standby-timeout-ac 0
  & powercfg /change hibernate-timeout-ac 0
  Ok 'sleep and hibernate disabled while plugged in'
}
if ($Autostart) {
  $orcaPath = (Get-Command orca).Source
  $action = New-ScheduledTaskAction -Execute $orcaPath -Argument "serve --pairing-address $Address"
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  try {
    Register-ScheduledTask -TaskName 'Orca RAM lender' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    Ok 'headless Orca starts at logon (Task Scheduler: "Orca RAM lender")'
    Info '         it exits by itself if the Orca app is already open; to use the app instead, quit the headless one first'
  } catch { Warn "could not register the logon task ($($_.Exception.Message)); rerun as admin, or just open Orca after logging in" }
}

# 8. next steps --------------------------------------------------------------
Write-Host "`nDone. On the upstairs PC, from the ram-borrower repo, run:`n" -ForegroundColor Cyan
Write-Host "  powershell -ExecutionPolicy Bypass -File upstairs\install.ps1 -PairingCode `"$code`" -RemoteDir `"$ProjectsDir`" -LenderDir `"$LenderDir`"" -ForegroundColor White
Write-Host "`nor, if the skill is already installed there:`n"
Write-Host "  node `"`$HOME\.agents\skills\ram-borrower\scripts\borrow.mjs`" pair `"$code`" --remote-dir `"$ProjectsDir`" --lender-dir `"$LenderDir`"" -ForegroundColor White
Write-Host "`nThen check the link with: node `"`$HOME\.agents\skills\ram-borrower\scripts\borrow.mjs`" doctor" -ForegroundColor White
Write-Host "`nThe link above gives control of this PC's Orca. Don't share it or save it anywhere.`n" -ForegroundColor Yellow
