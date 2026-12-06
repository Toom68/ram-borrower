<#
.SYNOPSIS
  Install the ram-borrower skill on the borrowing ("upstairs") PC and pair it with the lender.

.DESCRIPTION
  Copies skill\ram-borrower into ~/.agents/skills (shared by devin, codex and others) and,
  when ~/.claude exists, ~/.claude/skills, so every agent in Orca can call it.
  With -PairingCode it also saves the lender as an Orca environment and records where
  repos get cloned on the lender (-RemoteDir). setup-lender.ps1 prints both values.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\upstairs\install.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\upstairs\install.ps1 -PairingCode "orca://pair?..." -RemoteDir "C:\Users\me\orca\projects"
#>
param(
  [string]$PairingCode,
  [string]$RemoteDir,
  [string]$LenderDir,   # lender folder holding probe.ps1 (the screenshot check), printed by setup-lender.ps1
  [string]$Name = 'downstairs',
  [string]$Agent
)
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '..\skill\ram-borrower' | Resolve-Path

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node 18+ is required (the skill runs scripts\borrow.mjs).' }
if (-not (Get-Command orca -ErrorAction SilentlyContinue)) { throw 'orca CLI not found. Enable it in Orca first.' }

$targets = @(Join-Path $HOME '.agents\skills')
if (Test-Path (Join-Path $HOME '.claude')) { $targets += Join-Path $HOME '.claude\skills' }
foreach ($t in $targets) {
  $dest = Join-Path $t 'ram-borrower'
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Path (Join-Path $src '*') -Destination $dest -Recurse -Force
  Write-Host "  [ok] installed skill to $dest" -ForegroundColor Green
}

$borrow = Join-Path $HOME '.agents\skills\ram-borrower\scripts\borrow.mjs'
$cfgArgs = @()
if ($Agent) { $cfgArgs += @('--agent', $Agent) }
if ($LenderDir) { $cfgArgs += @('--lender-dir', $LenderDir) }
if ($cfgArgs) { & node $borrow config @cfgArgs | Out-Null }

if ($PairingCode) {
  $pairArgs = @('pair', $PairingCode, '--name', $Name)
  if ($RemoteDir) { $pairArgs += @('--remote-dir', $RemoteDir) }
  & node $borrow @pairArgs
  if ($LASTEXITCODE -ne 0) { throw 'pairing failed (see above)' }
} elseif ($RemoteDir) {
  & node $borrow config --environment $Name --remote-dir $RemoteDir | Out-Null
}

Write-Host ''
& node $borrow status
if ($PairingCode) {
  Write-Host "`nChecking the link to $Name (latency, live streaming, screenshot check)...`n"
  & node $borrow doctor
}
Write-Host "`nAgents can now use the ram-borrower skill. Try asking one: 'borrow RAM: run <task> downstairs'."
