#!/usr/bin/env node
// ram-borrower: run Orca agents on another PC (a paired Orca server) when this one is
// short on RAM, and get the results back here.
//
// Everything goes through ordinary `orca` commands:
//   - free RAM on each machine:   orca diagnostics memory [--environment <server>]
//   - running the agent:          orca orchestration worker-start [--on <server>]
//   - getting results back:       the worker's worker_done report arrives in the caller's
//                                 Orca mailbox; code changes come back as a pushed git branch
//
// Usage: borrow.mjs <status|pair|start|fetch|jobs|config> [options]   (borrow.mjs help)

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GB = 1024 ** 3;
const HOME = process.env.RAM_BORROWER_HOME || path.join(os.homedir(), '.config', 'ram-borrower');
const CONFIG_FILE = path.join(HOME, 'config.json');
const JOBS_FILE = path.join(HOME, 'jobs.json');
const LOCK_FILE = path.join(HOME, 'placement.lock');
const DEFAULTS = {
  environment: 'downstairs', // saved Orca environment name of the lender PC
  remoteDir: null, // absolute folder on the lender where repos get cloned
  agent: 'devin',
  prefer: 'remote', // remote | local | balance: where auto sends work while both PCs have room
  minFreeGB: 3, // keep at least this much RAM free on a machine after an agent starts...
  minFreePct: 15, // ...and at least this percentage of its total RAM
  agentGB: 'auto', // RAM one agent grows to; 'auto' measures running agents (fallback 2)
  agentCommitGB: 'auto', // Windows commit one agent uses; 'auto' measures running agents (fallback 3)
  commitReserveGB: 4, // commit headroom to keep on this PC (only measurable locally)
  maxAgentsLocal: null, // optional hard cap on agent sessions on this PC
  maxAgentsRemote: null, // optional hard cap on agent sessions on the lender
  rampMinutes: 3, // agents started this recently may not show their full RAM yet, so reserve for them
  lenderDir: null, // Orca folder workspace on the lender holding probe.ps1 (setup-lender.ps1 prints it)
  lenderProbe: 'probe.ps1', // probe script, relative to lenderDir
  lenderCheck: true, // screenshot the lender before borrowing; ask the user if someone is using it
  probeIntervalSec: 10, // seconds between the two screenshots
  probeChangePct: 1, // more than this % of the screen changing between them = someone is using it
  probeCacheMinutes: 5, // reuse a probe this recent instead of taking new screenshots
  inputIdleSec: 60, // keyboard/mouse used within this many seconds = someone is using the lender
  ignoreScreenChangesFrom: ['Orca'], // a changing screen doesn't count when this app is in front and nobody touched input (agents scrolling their own output)
  watch: true, // keep checking the lender while agents run there, and pause them if someone starts using it
  watchEverySec: 60, // how often the watcher checks
  watchProbeIntervalSec: 5, // seconds between the watcher's two screenshots
  resumeAfterIdleChecks: 2, // resume paused agents only after this many idle checks in a row
  minFreeDiskGB: 10, // don't place an agent on a PC with less disk free than this ('none' disables)
  diskCacheMinutes: 5, // disk-free readings are cached this long (the remote one costs a round trip)
};
const PROBE_DIR = path.join(HOME, 'probe');
const WATCH_FILE = path.join(HOME, 'watch.json');
const WATCH_LOG = path.join(HOME, 'watch.log');
const DISK_CACHE_FILE = path.join(HOME, 'disk-cache.json');
const AGENT_SESSION_MIN_GB = 0.3; // Orca sessions using less than this are plain shells, not agents

// ---------- args ----------

const BOOL = new Set(['json', 'dry-run', 'push', 'keep-open', 'top-level', 'merge', 'help', 'force', 'lender-ok', 'fresh', 'follow', 'open', 'no-probe', 'once']);
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (inline !== undefined) out[k] = inline;
    else if (BOOL.has(k)) out[k] = true;
    else out[k] = argv[++i];
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const cmd = args._.shift() || 'help';

function fail(msg, code = 1) {
  if (args.json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(`ram-borrower: ${msg}`);
  process.exit(code);
}

// ---------- config / jobs ----------

function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Cross-process lock so "pick a machine + reserve the slot" is atomic across parallel starts.
function withLock(fn, timeoutMs = 120000) {
  fs.mkdirSync(HOME, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd;
  while (fd === undefined) {
    try { fd = fs.openSync(LOCK_FILE, 'wx'); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > 3 * 60000) fs.rmSync(LOCK_FILE, { force: true }); } catch {}
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${LOCK_FILE} (another start is placing a worker)`);
      sleep(250 + Math.random() * 250);
    }
  }
  try { fs.writeSync(fd, String(process.pid)); return fn(); } finally {
    fs.closeSync(fd);
    fs.rmSync(LOCK_FILE, { force: true });
  }
}
const config = () => ({ ...DEFAULTS, ...readJson(CONFIG_FILE, {}) });
const saveConfig = (patch) => writeJson(CONFIG_FILE, { ...readJson(CONFIG_FILE, {}), ...patch });

// ---------- orca / git ----------

function resolveOrca() {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND;
  if (process.env.ORCA_DEV_REPO_ROOT) return 'orca-dev';
  if (process.platform === 'linux' && !process.env.ORCA_TERMINAL_HANDLE) return 'orca-ide';
  return 'orca';
}
const ORCA = resolveOrca();

// windowsHide does not inherit on Windows: every child process needs its own flag, or
// probes spawned by the hidden watch daemon pop console windows onto the user's screen.
// Every spawnSync in this file goes through here so the flag cannot be forgotten.
function runSync(cmd, argv, opts = {}) {
  return spawnSync(cmd, argv, { windowsHide: true, ...opts });
}

function orca(orcaArgs, timeout = 60000) {
  const r = runSync(ORCA, [...orcaArgs, '--json'], { encoding: 'utf8', timeout, maxBuffer: 64 << 20 });
  const out = (r.stdout || '').trim();
  const start = out.indexOf('{');
  if (start < 0) {
    const err = (r.stderr || r.error?.message || 'no output').trim().split('\n').slice(-3).join(' ');
    throw new Error(`orca ${orcaArgs.join(' ')}: ${err}`);
  }
  const j = JSON.parse(out.slice(start));
  if (j.ok === false) {
    const e = j.error || {};
    const ex = new Error(`orca ${orcaArgs.slice(0, 3).join(' ')}: ${e.code || 'error'}${e.message ? ' - ' + e.message : ''}`);
    ex.orca = j;
    throw ex;
  }
  return j.result ?? j;
}

function git(gitArgs, cwd, { allowFail = false } = {}) {
  const r = runSync('git', gitArgs, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${gitArgs.join(' ')}: ${(r.stderr || '').trim()}`);
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

// "https://github.com/Owner/Repo.git" / "git@github.com:Owner/Repo" -> "github.com/owner/repo"
function canonicalRemote(url) {
  if (!url) return null;
  return url.trim()
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):(?!\d)/, '$1/')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

// Find the first value for any of `names` anywhere inside a JSON object.
function deepPick(obj, names, seen = new Set()) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return undefined;
  seen.add(obj);
  for (const n of names) if (obj[n] !== undefined && obj[n] !== null && typeof obj[n] !== 'object') return obj[n];
  for (const v of Object.values(obj)) {
    const found = deepPick(v, names, seen);
    if (found !== undefined) return found;
  }
  return undefined;
}

// ---------- memory + placement ----------

const r1 = (n) => +n.toFixed(1);
const p75 = (xs) => xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.75))] : null;

// Windows commit charge is not in `orca diagnostics memory`; CIM has it (locale-independent).
function localCommit() {
  if (process.platform !== 'win32') return null;
  const r = runSync('powershell', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_OperatingSystem | Select-Object FreeVirtualMemory,TotalVirtualMemorySize | ConvertTo-Json -Compress'],
  { encoding: 'utf8', timeout: 15000 });
  try {
    const o = JSON.parse(r.stdout);
    return { commitFreeGB: r1((o.FreeVirtualMemory * 1024) / GB), commitLimitGB: r1((o.TotalVirtualMemorySize * 1024) / GB) };
  } catch { return null; }
}

function hostMemory(environment) {
  const res = orca(['diagnostics', 'memory', ...(environment ? ['--environment', environment] : [])], environment ? 30000 : 20000);
  const h = res.host || {};
  const total = h.totalMemory || 0;
  const available = h.availableMemory ?? h.freeMemory ?? 0;
  const agents = (res.worktrees || []).flatMap((w) => w.sessions || []).filter((s) => (s.memory || 0) / GB >= AGENT_SESSION_MIN_GB);
  return {
    totalGB: r1(total / GB),
    availableGB: r1(available / GB),
    availablePct: total ? Math.round((100 * available) / total) : 0,
    agents: agents.length,
    ramSamples: agents.map((s) => s.memory / GB),
    commitSamples: agents.map((s) => (s.privateMemory || s.memory) / GB),
    ...(environment ? {} : localCommit()),
  };
}

// Free disk GB on the drive that hosts worktrees: this PC's cwd drive locally, or the
// remoteDir drive on the lender. The remote reading costs a terminal round trip, so both
// are cached for diskCacheMinutes. null means unknown and never limits placement.
function diskFreeGB(cfg, environment, { fresh = false } = {}) {
  const cache = readJson(DISK_CACHE_FILE, {});
  const key = environment || 'local';
  const hit = cache[key];
  if (!fresh && hit && Date.now() - Date.parse(hit.checkedAt) < cfg.diskCacheMinutes * 60000) return hit.freeGB;
  let freeGB = null;
  try {
    if (!environment) {
      const st = fs.statfsSync(process.cwd());
      freeGB = r1((st.bavail * st.bsize) / GB);
    } else {
      if (!cfg.lenderDir) return null;
      const drive = ((cfg.remoteDir || '').match(/^([A-Za-z]:)/) || [])[1] || 'C:';
      const lines = runOnHost(environment, `path:${cfg.lenderDir}`,
        `[Console]::Out.WriteLine([string](Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}'").FreeSpace)`,
        { timeoutMs: 60000, title: 'ram-borrower disk check' });
      const digits = lines.join('').replace(/\D/g, '');
      if (digits) freeGB = r1(Number(digits) / GB);
    }
  } catch { return hit ? hit.freeGB : null; }
  if (freeGB != null) {
    cache[key] = { checkedAt: new Date().toISOString(), freeGB };
    writeJson(DISK_CACHE_FILE, cache);
  }
  return freeGB ?? (hit ? hit.freeGB : null);
}

// Per-agent cost: configured number, else the 75th percentile of running agents on both PCs
// (it is the same agent CLI either way), else a default. One or two sessions are too few to
// trust (a lone idle session made the lender look like it fit 24 agents), so it needs 3.
const MIN_COST_SAMPLES = 3;
function agentCost(cfg, m, other) {
  const pick = (setting, key, dflt) => {
    if (typeof setting === 'number') return setting;
    const samples = [...(m?.[key] || []), ...(other?.[key] || [])];
    return samples.length >= MIN_COST_SAMPLES ? r1(p75(samples)) : dflt;
  };
  return { ramGB: Math.max(0.5, pick(cfg.agentGB, 'ramSamples', 2)), commitGB: Math.max(0.5, pick(cfg.agentCommitGB, 'commitSamples', 3)) };
}

// How many more agents a host can take: the tightest of free RAM, free commit (when known),
// free disk (when known) and the optional agent cap, after reserving for agents that are
// still starting. Disk is a hard gate, not a per-agent rate: below minFreeDiskGB no agent fits.
function withSlots(m, cfg, recentStarts, cost, maxAgents, diskFree = null) {
  if (!m) return m;
  const floorGB = Math.max(cfg.minFreeGB, (cfg.minFreePct / 100) * m.totalGB);
  const limits = { ram: Math.floor((m.availableGB - recentStarts * cost.ramGB - floorGB) / cost.ramGB) };
  if (m.commitFreeGB != null) limits.commit = Math.floor((m.commitFreeGB - recentStarts * cost.commitGB - cfg.commitReserveGB) / cost.commitGB);
  if (maxAgents != null) limits.cap = maxAgents - m.agents - recentStarts;
  if (diskFree != null && cfg.minFreeDiskGB != null && diskFree < cfg.minFreeDiskGB) limits.disk = 0;
  const [limitedBy, n] = Object.entries(limits).sort((a, b) => a[1] - b[1])[0];
  return { ...m, recentStarts, floorGB: r1(floorGB), cost, limits, limitedBy, slots: Math.max(0, n), diskFreeGB: diskFree ?? undefined };
}

function recentStarts(cfg) {
  const since = Date.now() - cfg.rampMinutes * 60000;
  const recent = readJson(JOBS_FILE, []).filter((j) => j.state !== 'failed' && Date.parse(j.startedAt) >= since);
  return {
    local: recent.filter((j) => j.where === 'local').length,
    remote: recent.filter((j) => j.where === 'remote' && j.environment === cfg.environment).length,
  };
}

// Picks a host. Returns { where, slotsAvailable, ... }; slotsAvailable=false means the chosen
// host is full and the caller must not start unless forced.
function decide(cfg, where = 'auto', { remoteBlocked = null } = {}) {
  const recent = recentStarts(cfg);
  const localRaw = hostMemory();
  let remoteRaw = null, remoteError = null;
  if (where !== 'local') {
    try { remoteRaw = hostMemory(cfg.environment); } catch (e) {
      remoteError = /Unknown Orca server/i.test(e.message)
        ? `not paired yet; run setup-lender.ps1 on that PC, then borrow.mjs pair "<code>"`
        : e.message.replace(/^orca diagnostics memory --environment:\s*/, '');
    }
  }
  const local = withSlots(localRaw, cfg, recent.local, agentCost(cfg, localRaw, remoteRaw), cfg.maxAgentsLocal, diskFreeGB(cfg, null));
  const remote = withSlots(remoteRaw, cfg, recent.remote, agentCost(cfg, remoteRaw, localRaw), cfg.maxAgentsRemote,
    remoteRaw ? diskFreeGB(cfg, cfg.environment) : null);
  const base = { local, remote, remoteError };
  const slotText = (m) => `${m.slots} slot(s) (limited by ${m.limitedBy}), ${m.availableGB} GB free${m.recentStarts ? `, ${m.recentStarts} still starting` : ''}`;
  const pickHost = (w, reason) => ({ ...base, where: w, reason, slotsAvailable: (w === 'local' ? local : remote).slots > 0 });

  if (where === 'local') return pickHost('local', 'requested --where local');
  if (where === 'remote') {
    if (!remote) throw new Error(`"${cfg.environment}" is not reachable: ${remoteError}`);
    if (remoteBlocked) throw new Error(remoteBlocked);
    return pickHost('remote', 'requested --where remote');
  }
  const remoteUsable = remote && !remoteBlocked;
  const remoteWhyNot = !remote ? `"${cfg.environment}" is unreachable (${remoteError})` : remoteBlocked;
  if (!remoteUsable) return pickHost('local', `${remoteWhyNot}; this PC has ${slotText(local)}`);
  const order = cfg.prefer === 'local' ? ['local', 'remote']
    : cfg.prefer === 'balance' ? (local.slots >= remote.slots ? ['local', 'remote'] : ['remote', 'local'])
      : ['remote', 'local'];
  const both = `this PC ${slotText(local)}; ${cfg.environment} ${slotText(remote)}`;
  const w = order.find((h) => (h === 'local' ? local : remote).slots > 0);
  return w ? pickHost(w, `prefer=${cfg.prefer}; ${both}`) : pickHost(order[0], `both PCs are full (${both})`);
}

// ---------- running a command on the lender (through an Orca terminal) ----------

// Every line a terminal has printed, paging with cursors.
function readTerminalAll(environment, handle) {
  const env = environment ? ['--environment', environment] : [];
  let cursor = '0';
  const lines = [];
  for (let page = 0; page < 200; page++) {
    const t = orca(['terminal', 'read', ...env, '--terminal', handle, '--cursor', cursor, '--limit', '2000']).terminal;
    lines.push(...(t.tail || []));
    if (!t.limited || !t.nextCursor || t.nextCursor === t.latestCursor || t.nextCursor === cursor) break;
    cursor = t.nextCursor;
  }
  return lines;
}

// Runs a PowerShell command in an Orca terminal on `environment` (null = this PC) and returns
// the lines it printed between two markers. The markers are assembled inside PowerShell, so
// the echoed command line never matches them. The terminal is closed afterwards.
function runOnHost(environment, worktree, psCommand, { timeoutMs = 90000, title = 'ram-borrower' } = {}) {
  const env = environment ? ['--environment', environment] : [];
  const command = `Write-Output ('RB_OUT'+'_BEGIN'); ${psCommand}; Write-Output ('RB_OUT'+'_END')`;
  const create = (shell) => orca(['terminal', 'create', ...env, '--worktree', worktree, '--title', title,
    ...(shell ? ['--shell', 'powershell.exe'] : []), '--command', command]).terminal;
  let term;
  try { term = create(true); } catch (e) {
    if (!/shell/i.test(e.message)) throw e;
    term = create(false);
  }
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      sleep(1500);
      const all = readTerminalAll(environment, term.handle);
      const b = all.findIndex((l) => l.trim() === 'RB_OUT_BEGIN');
      const e = all.findIndex((l, i) => i > b && l.trim() === 'RB_OUT_END');
      if (b >= 0 && e > b) return all.slice(b + 1, e);
      if (Date.now() > deadline) throw new Error(`no result from ${environment || 'this PC'} within ${timeoutMs / 1000}s`);
    }
  } finally {
    try { orca(['terminal', 'close', ...env, '--terminal', term.handle]); } catch {}
  }
}

// ---------- lender check: is someone using the lender PC? ----------

function probeVerdict(r, cfg) {
  if (r.locked) return { verdict: 'idle', reasons: ['PC is locked'] };
  if (!r.ok) return { verdict: 'unknown', reasons: [`screenshot failed: ${r.captureError}`] };
  const reasons = [];
  const inputIdleSec = Math.max(Number(cfg.inputIdleSec) || 0, r.intervalSec + 5);
  const recentInput = r.idleSec >= 0 && r.idleSec < inputIdleSec;
  // Agents running in a visible Orca window scroll their own output; that is not a person.
  const selfAnimated = !recentInput && !r.foreground?.fullscreen &&
    (cfg.ignoreScreenChangesFrom || []).some((p) => p.toLowerCase() === String(r.foreground?.process || '').toLowerCase());
  if (r.changedPct > cfg.probeChangePct && !selfAnimated) reasons.push(`${r.changedPct}% of the screen changed in ${r.intervalSec}s`);
  if (r.foregroundChanged) reasons.push('the window in front changed');
  if (recentInput) reasons.push(`keyboard/mouse used ${r.idleSec}s ago`);
  if (r.foreground?.fullscreen) reasons.push(`full-screen app in front: ${r.foreground.process} "${r.foreground.title}"`);
  if (r.blackFrame) return { verdict: 'unknown', reasons: [...reasons, 'screenshot is black (exclusive full-screen game or secure desktop?)'] };
  return reasons.length ? { verdict: 'active', reasons } : { verdict: 'idle', reasons: [`screen unchanged for ${r.intervalSec}s, no input for ${r.idleSec}s`] };
}

// ---------- pausing lender agents (suspend + trim their RAM) ----------

// PowerShell run on the lender: suspends or resumes every process under the given root pids
// (an agent session and its children). On suspend it also empties their working sets, so the
// RAM goes back to whoever is using the PC (Windows pages it back in on resume).
function pausePs(action, rootPids) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class RbPause {
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
  [DllImport("psapi.dll")] public static extern bool EmptyWorkingSet(IntPtr h);
}
"@
$roots = @(${rootPids.map(Number).filter(Boolean).join(',')})
$skip = @('Orca','OpenConsole','conhost','explorer','csrss','wininit','services','svchost','System')
$procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
$kids = @{}; foreach ($p in $procs) { $k = [int]$p.ParentProcessId; if (-not $kids[$k]) { $kids[$k] = @() }; $kids[$k] += [int]$p.ProcessId }
$seen = @{}; $queue = New-Object System.Collections.Queue; foreach ($r in $roots) { $queue.Enqueue([int]$r) }
while ($queue.Count) { $id = $queue.Dequeue(); if ($seen[$id]) { continue }; $seen[$id] = $true; foreach ($c in @($kids[$id])) { if ($c) { $queue.Enqueue($c) } } }
$before = 0; $after = 0; $done = @()
foreach ($id in $seen.Keys) {
  $gp = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $gp -or $skip -contains $gp.ProcessName) { continue }
  $before += $gp.WorkingSet64
  $h = [RbPause]::OpenProcess(0x0D00, $false, $id)
  if ($h -eq [IntPtr]::Zero) { continue }
  try {
    if ('${action}' -eq 'suspend') { [void][RbPause]::NtSuspendProcess($h); [void][RbPause]::EmptyWorkingSet($h) }
    else { [void][RbPause]::NtResumeProcess($h) }
    $done += $gp.ProcessName + ':' + $id
  } finally { [void][RbPause]::CloseHandle($h) }
  $g2 = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($g2) { $after += $g2.WorkingSet64 }
}
[Console]::Out.WriteLine((@{ action = '${action}'; processes = $done; ramBeforeMB = [int]($before / 1MB); ramAfterMB = [int]($after / 1MB) } | ConvertTo-Json -Compress))
`;
  return `powershell -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

// Root pids of each job's agent session on the lender, from the lender's own memory report.
function lenderSessionPids(cfg, jobs) {
  const res = orca(['diagnostics', 'memory', '--environment', cfg.environment], 30000);
  const byWorktree = new Map((res.worktrees || []).map((w) => [String(w.worktreeId).toLowerCase(), (w.sessions || []).map((s) => s.pid).filter(Boolean)]));
  return new Map(jobs.map((j) => [j.id, byWorktree.get(String(j.worktree || '').toLowerCase()) || []]));
}

function pauseOrResume(cfg, jobs, action) {
  const pids = lenderSessionPids(cfg, jobs);
  const all = [...pids.values()].flat();
  if (!all.length) return { action, processes: [], note: 'no agent sessions found for these jobs on the lender' };
  if (!cfg.lenderDir) throw new Error('lenderDir is not configured, so nothing can be run on the lender');
  const lines = runOnHost(cfg.environment, `path:${cfg.lenderDir}`, pausePs(action, all), { title: `ram-borrower ${action}` });
  const text = lines.join('').replace(/\s*\r?\n\s*/g, '');
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  return { ...(json ? JSON.parse(json) : { action }), jobs: jobs.map((j) => j.id) };
}

function probeLender(cfg, { fresh = false } = {}) {
  const cacheFile = path.join(PROBE_DIR, 'last.json');
  const cached = readJson(cacheFile, null);
  if (!fresh && cached && cached.environment === cfg.environment && Date.now() - Date.parse(cached.checkedAt) < cfg.probeCacheMinutes * 60000)
    return { ...cached, ...(cached.probe ? probeVerdict(cached.probe, cfg) : {}), cached: true };
  if (!cfg.lenderDir)
    return { verdict: 'unknown', reasons: ['lenderDir is not configured, so the lender cannot be checked (rerun setup-lender.ps1, then borrow.mjs config --lender-dir <path it prints>)'], images: [] };
  const script = path.win32.join(cfg.lenderDir, cfg.lenderProbe);
  let lines;
  try {
    lines = runOnHost(cfg.environment, `path:${cfg.lenderDir}`,
      `powershell -NoProfile -ExecutionPolicy Bypass -File '${script.replace(/'/g, "''")}' -Interval ${Number(cfg.probeIntervalSec)}`,
      { timeoutMs: (Number(cfg.probeIntervalSec) + 60) * 1000, title: 'ram-borrower probe' });
  } catch (e) {
    return { verdict: 'unknown', reasons: [`could not run the probe on ${cfg.environment}: ${e.message}`], images: [] };
  }
  const s = lines.join('').replace(/\s/g, '');
  const b = s.indexOf('RB_PROBE_BEGIN'), e = s.indexOf('RB_PROBE_END');
  if (b < 0 || e < b) return { verdict: 'unknown', reasons: ['the probe printed no result'], images: [] };
  const [jsonB64, img1, img2] = s.slice(b + 'RB_PROBE_BEGIN'.length, e).split('~');
  const raw = JSON.parse(Buffer.from(jsonB64, 'base64').toString('utf8'));
  fs.mkdirSync(PROBE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const images = [img1, img2].map((b64, i) => {
    if (!b64) return null;
    const file = path.join(PROBE_DIR, `${stamp}-${i + 1}.jpg`);
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    return file;
  }).filter(Boolean);
  // Keep the last 10 screenshot pairs.
  const old = fs.readdirSync(PROBE_DIR).filter((f) => f.endsWith('.jpg')).sort().reverse().slice(20);
  for (const f of old) fs.rmSync(path.join(PROBE_DIR, f), { force: true });
  const result = { environment: cfg.environment, checkedAt: new Date().toISOString(), ...probeVerdict(raw, cfg), images, probe: raw };
  writeJson(cacheFile, result);
  return result;
}

// ---------- remote repo resolution ----------

function localRepo(cwd) {
  const root = git(['rev-parse', '--show-toplevel'], cwd, { allowFail: true });
  if (!root) throw new Error(`${cwd} is not inside a git repo. Run from the repo the agent should work in, or pass --path <repo>.`);
  const url = git(['remote', 'get-url', 'origin'], root, { allowFail: true });
  if (!url) throw new Error(`${root} has no "origin" remote. The lender PC clones from and pushes back to origin, so the repo needs one (e.g. on GitHub).`);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  const originHead = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root, { allowFail: true })
    || (git(['ls-remote', '--symref', 'origin', 'HEAD'], root, { allowFail: true }) || '').match(/refs\/heads\/(\S+)\s+HEAD/)?.[1];
  const defaultBranch = (originHead || 'main').replace(/^origin\//, '');
  return { root, url, key: canonicalRemote(url), branch, defaultBranch, name: path.basename(root) };
}

function findRemoteRepo(environment, key) {
  const repos = orca(['repo', 'list', '--environment', environment]).repos || [];
  return repos.find((r) => r.kind !== 'folder' && (
    canonicalRemote(r.gitRemoteIdentity?.canonicalKey) === key || canonicalRemote(r.gitRemoteIdentity?.remoteUrl) === key));
}

function environmentId(environment) {
  const res = orca(['environment', 'show', '--environment', environment]);
  const id = res.environment?.id ?? res.id ?? deepPick(res, ['environmentId', 'id']);
  if (!id) throw new Error(`could not read the id of environment "${environment}"`);
  return id;
}

function ensureRemoteRepo(cfg, repo, dryRun) {
  const existing = findRemoteRepo(cfg.environment, repo.key);
  if (existing) return { repo: existing, cloned: false };
  if (!cfg.remoteDir)
    throw new Error(`${repo.key} is not set up on "${cfg.environment}" yet and no remote clone folder is configured. Run: borrow.mjs config --remote-dir "C:\\Users\\<you>\\orca\\projects" (a folder on the lender PC).`);
  const projects = orca(['project', 'list']).projects || [];
  const project = projects.find((p) => canonicalRemote(p.gitRemoteIdentity?.canonicalKey) === repo.key)
    || { id: `github:${repo.key.split('/').slice(1).join('/')}` };
  const cloneArgs = ['project', 'setup-clone', '--project', project.id, '--host', `runtime:${environmentId(cfg.environment)}`,
    '--url', repo.url, '--destination', cfg.remoteDir];
  if (dryRun) return { repo: { id: '<cloned-on-start>' }, cloned: true, cloneArgs };
  orca(cloneArgs, 15 * 60000);
  const cloned = findRemoteRepo(cfg.environment, repo.key);
  if (!cloned) throw new Error(`cloned ${repo.url} into ${cfg.remoteDir} on "${cfg.environment}" but Orca there does not list it as a repo`);
  return { repo: cloned, cloned: true };
}

// ---------- terminal-boot: pin devin's model by booting it ourselves ----------
//
// ---------- spec ----------

function readSpec() {
  if (args['spec-file']) return fs.readFileSync(args['spec-file'] === '-' ? 0 : args['spec-file'], 'utf8');
  if (args.spec) return args.spec;
  if (args._.length) return args._.join(' ');
  throw new Error('give the task with --spec "<task>", --spec-file <file|->, or as trailing text');
}

function remoteSpec(task, repo, base, cfg) {
  return `${task.trim()}

---
Notes from ram-borrower (read before starting):
- You are running on the "${cfg.environment}" PC, which lends its RAM to ${os.hostname()}. The person who asked cannot see this machine, so everything you produce has to come back through git or your final report.
- Repo: ${repo.url}. Before you start, run \`git fetch origin\` and then \`git reset --hard origin/${base}\` so you start from the latest pushed code (this worktree is brand new, so nothing is lost).
- When you finish (even with partial work), commit on your current branch and run \`git push -u origin HEAD\`. Never push to ${base}${base === repo.defaultBranch ? '' : ` or ${repo.defaultBranch}`}.
- Your final report must include: the branch name, the final commit SHA, the output of \`git diff --stat origin/${base}...HEAD\`, what you did, how you checked it, and anything unfinished. If the task has no code changes (a question, review or research), put the full answer in the report.`;
}

function localSpec(task) {
  return `${task.trim()}

---
Notes from ram-borrower: commit your changes on your current branch when you finish. Your final report must include the branch name, the final commit SHA, what you did, how you checked it, and anything unfinished.`;
}

// ---------- commands ----------

function printMem(label, m) {
  if (!m) return console.log(`${label.padEnd(12)} unreachable`);
  const commit = m.commitFreeGB != null ? `, commit ${m.commitFreeGB} / ${m.commitLimitGB} GB free` : '';
  const disk = m.diskFreeGB != null ? `, disk ${m.diskFreeGB} GB free` : '';
  console.log(`${label.padEnd(12)} ${String(m.slots ?? '?').padStart(2)} more agent(s) (limited by ${m.limitedBy ?? '?'})   ` +
    `RAM ${m.availableGB} / ${m.totalGB} GB free${commit}${disk}; ${m.agents} agent(s) running${m.recentStarts ? `, ${m.recentStarts} still starting` : ''}`);
  if (m.cost) console.log(`${''.padEnd(12)} one agent counted as ${m.cost.ramGB} GB RAM / ${m.cost.commitGB} GB commit`);
}

function cmdStatus() {
  const cfg = config();
  const d = decide(cfg, 'auto');
  if (args.json) return console.log(JSON.stringify({ ok: true, environment: cfg.environment, ...d }));
  printMem('this PC', d.local);
  printMem(cfg.environment, d.remote);
  if (d.remoteError) console.log(`             (${d.remoteError})`);
  console.log(d.slotsAvailable
    ? `\nnext agent goes to: ${d.where === 'remote' ? cfg.environment : 'this PC'}. ${d.reason}`
    : `\nno room: start will refuse (or queue with --wait <min>, override with --force). ${d.reason}`);
}

function cmdPair() {
  const code = args._[0] || args['pairing-code'];
  const name = args.name || config().environment;
  const patch = { environment: name };
  if (args['remote-dir']) patch.remoteDir = args['remote-dir'];
  if (args['lender-dir']) patch.lenderDir = args['lender-dir'];
  if (code) {
    const saved = (orca(['environment', 'list']).environments || []).some((e) => e.name === name || e.id === name);
    if (saved) console.log(`environment "${name}" is already saved; keeping it (remove it with: orca environment rm --environment ${name})`);
    else { orca(['environment', 'add', '--name', name, '--pairing-code', code]); console.log(`saved Orca environment "${name}"`); }
  }
  saveConfig(patch);
  try {
    const m = hostMemory(name);
    printMem(name, m);
  } catch (e) {
    fail(`saved, but "${name}" did not answer: ${e.message}`);
  }
}

function cmdConfig() {
  const patch = {};
  for (const k of ['environment', 'agent']) if (args[k]) patch[k] = args[k];
  if (args.prefer) {
    if (!['remote', 'local', 'balance'].includes(args.prefer)) fail('--prefer must be remote, local or balance');
    patch.prefer = args.prefer;
  }
  if (args['remote-dir']) patch.remoteDir = args['remote-dir'];
  if (args['lender-dir']) patch.lenderDir = args['lender-dir'];
  if (args['lender-probe']) patch.lenderProbe = args['lender-probe'];
  if (args['lender-check']) patch.lenderCheck = !/^(off|false|no|0)$/i.test(args['lender-check']);
  for (const [flag, key] of Object.entries({ 'probe-interval': 'probeIntervalSec', 'probe-change-pct': 'probeChangePct', 'probe-cache-minutes': 'probeCacheMinutes',
    'input-idle-sec': 'inputIdleSec', 'watch-every': 'watchEverySec', 'watch-probe-interval': 'watchProbeIntervalSec', 'resume-after': 'resumeAfterIdleChecks' }))
    if (args[flag] !== undefined) patch[key] = Number(args[flag]);
  if (args.watch) patch.watch = !/^(off|false|no|0)$/i.test(args.watch);
  const num = (v) => (v === 'auto' ? 'auto' : v === 'none' ? null : Number(v));
  const nums = { 'min-free-gb': 'minFreeGB', 'min-free-pct': 'minFreePct', 'agent-gb': 'agentGB', 'agent-commit-gb': 'agentCommitGB',
    'commit-reserve-gb': 'commitReserveGB', 'max-agents-local': 'maxAgentsLocal', 'max-agents-remote': 'maxAgentsRemote', 'ramp-minutes': 'rampMinutes',
    'min-free-disk-gb': 'minFreeDiskGB', 'disk-cache-minutes': 'diskCacheMinutes' };
  for (const [flag, key] of Object.entries(nums)) if (args[flag] !== undefined) patch[key] = num(args[flag]);
  if (Object.keys(patch).length) saveConfig(patch);
  console.log(JSON.stringify({ file: CONFIG_FILE, ...config() }, null, 2));
}

function cmdStart() {
  const cfg = config();
  const dryRun = !!args['dry-run'];
  const task = readSpec();
  const agent = args.agent || cfg.agent;
  if (agent === 'devin' && args.model && !/^[A-Za-z0-9][\w.:/@+-]*$/.test(args.model))
    fail(`--model for a devin boot must be a plain model id (got ${JSON.stringify(args.model)})`);
  const title = (args.title || task.split('\n').find((l) => l.trim()) || 'borrowed task').trim().slice(0, 70);
  const jobId = Math.random().toString(16).slice(2, 6);
  const name = args.name || `borrow-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'task'}-${jobId}`;
  const warnings = [];
  const job = { id: jobId, agent, title, name, state: 'starting' };
  const saveJob = (patch) => {
    Object.assign(job, patch);
    const jobs = readJson(JOBS_FILE, []).filter((j) => j.id !== job.id);
    writeJson(JOBS_FILE, [job, ...jobs].slice(0, 200));
  };

  // A repo the lender cannot clone from/push to rules the lender out before placement.
  let repoBlocked = null;
  if ((args.where || 'auto') !== 'local') {
    try { localRepo(path.resolve(args.path || process.cwd())); } catch (e) { repoBlocked = e.message; }
  }
  let remoteBlocked = repoBlocked;

  // Placement and slot reservation happen under one lock, so parallel starts cannot take the
  // same last slot. When nothing has room: refuse, or with --wait keep retrying until a slot frees.
  // Before the lender gets work, check nobody is using it (two screenshots, see probe.ps1).
  // The check runs outside the lock (it takes ~15 s) and its result is cached for a few minutes.
  const checkLender = cfg.lenderCheck && !args['lender-ok'] && !args['no-probe'];
  let lender = null;
  const waitUntil = Date.now() + Number(args.wait || 0) * 60000;
  let d;
  for (;;) {
    d = withLock(() => {
      const pick = decide(cfg, args.where || 'auto', { remoteBlocked });
      if (pick.where === 'remote' && pick.slotsAvailable && checkLender && !lender) return { ...pick, needProbe: true };
      if ((pick.slotsAvailable || args.force) && !dryRun)
        saveJob({ where: pick.where, ...(pick.where === 'remote' ? { environment: cfg.environment } : {}), startedAt: new Date().toISOString(), forced: !pick.slotsAvailable || undefined });
      return pick;
    });
    if (d.needProbe) {
      lender = probeLender(cfg);
      if (lender.verdict !== 'idle') {
        if (args.where === 'remote') {
          console.log(JSON.stringify({ ok: false, lenderBusy: true, lender,
            next: `Nothing started. ${cfg.environment} looks in use (${lender.reasons.join('; ')}). Look at the screenshots in lender.images, tell the user what is on that screen, and ask whether to borrow it anyway. If they say yes, rerun with --lender-ok.` }, null, 2));
          process.exit(4);
        }
        remoteBlocked = `${cfg.environment} looks in use (${lender.reasons.join('; ')}); not borrowing it without the user's OK`;
      }
      continue;
    }
    if (d.slotsAvailable || args.force || dryRun || Date.now() >= waitUntil) break;
    lender = null; // re-check the lender (cache permitting) before the next attempt
    remoteBlocked = repoBlocked;
    sleep(Math.min(30000, waitUntil - Date.now()));
  }
  const lenderBusy = lender && lender.verdict !== 'idle';
  if (lenderBusy)
    warnings.push(`${cfg.environment} looks in use (${lender.reasons.join('; ')}), so it was not used. Tell the user; with their OK, rerun with --lender-ok.`);
  if (!d.slotsAvailable && args.force) warnings.push(`forced onto a full ${d.where === 'remote' ? cfg.environment : 'PC'}; it may swap`);
  if (!d.slotsAvailable && !args.force && !dryRun) {
    console.log(JSON.stringify({ ok: false, atCapacity: true, lenderBusy: lenderBusy || undefined, lender: lender || undefined, decision: d,
      next: lenderBusy
        ? `Nothing started. This PC is full and ${cfg.environment} looks in use. Look at the screenshots in lender.images, tell the user what is on that screen, and ask whether to borrow it anyway (rerun with --lender-ok) or wait (--wait <minutes>).`
        : 'Nothing started. Tell the user both PCs are full; offer to wait (start --wait <minutes>), close idle agents (clean skill), or force it (--force).' }, null, 2));
    process.exit(3);
  }

  // Orca's worker-start refuses --model/--effort for devin ("run the model from its own
  // config"), and neither the user config nor the project config changes the boot model
  // (both tested on the real lender). The one thing that works is the documented DEVIN_MODEL
  // env var: devin inherits it from the Orca server that launches it, so pinning the model on
  // the lender is a machine-wide setup step (setx DEVIN_MODEL <id>, then restart Orca there).
  // Anything fancier loses what makes this skill worth using: a dispatch the lender knows
  // nothing about cannot send worker_done back (verified — pairing is one-directional), so
  // self-booting devin with the flag in argv is not a viable substitute.
  if (agent === 'devin' && (args.model || args.effort)) {
    console.error(`devin cannot take a per-job model through Orca. Pin it on the lender once instead:\n` +
      `  on ${cfg.environment}: setx DEVIN_MODEL ${args.model || '<model-id>'}   (then restart Orca there)\n` +
      `Every devin worker started after that boots with the pinned model. Other agents (claude, codex, ...) do take --model per job.`);
    process.exit(2);
  }

  const ws = ['orchestration', 'worker-start', '--agent', agent, '--task-title', title];
  if (args.model) ws.push('--model', args.model);
  if (args.effort) ws.push('--effort', args.effort);
  if (args['keep-open']) ws.push('--keep-open');
  if (args.setup) ws.push('--setup', args.setup);

  let spec;
  const failJob = (e) => { if (!dryRun) saveJob({ state: 'failed', error: e.message }); throw e; };

  const worktreeMode = args['top-level'] ? 'new-top-level' : 'new-child';
  if (d.where === 'remote') {
    try {
      const repo = localRepo(path.resolve(args.path || process.cwd()));
      if (args.push && !dryRun) git(['push', '-u', 'origin', 'HEAD'], repo.root);
      let base = args.base || null;
      if (!base && repo.branch !== 'HEAD' && git(['ls-remote', '--exit-code', '--heads', 'origin', repo.branch], repo.root, { allowFail: true }) !== null)
        base = repo.branch;
      if (base === repo.branch) {
        const ahead = Number(git(['rev-list', '--count', `origin/${base}..HEAD`], repo.root, { allowFail: true }) || 0);
        if (ahead && !args.push) warnings.push(`${ahead} local commit(s) on ${base} are not pushed; ${cfg.environment} will not see them (rerun with --push)`);
      } else if (!args.base) {
        warnings.push(`branch ${repo.branch} is not on origin; ${cfg.environment} starts from ${repo.defaultBranch} (rerun with --push to send it)`);
      }
      base ||= repo.defaultBranch;
      if (git(['status', '--porcelain'], repo.root)) warnings.push(`uncommitted changes in ${repo.root} stay on this PC`);

      const remote = ensureRemoteRepo(cfg, repo, dryRun);
      if (remote.cloned) warnings.push(`${dryRun ? 'would clone' : 'cloned'} ${repo.url} into ${cfg.remoteDir} on ${cfg.environment}`);
      spec = remoteSpec(task, repo, base, cfg);
      // No --base-branch: the lender's clone may not have fetched a new branch yet, so the
      // worker fetches and moves to origin/<base> itself (see remoteSpec).
      // Always top-level on the lender: new-child nests under the caller's workspace, which
      // only exists on this PC, so Orca refuses it ("no workspace on this server").
      ws.push('--on', cfg.environment, '--worktree', 'new-top-level', '--repo', `id:${remote.repo.id}`, '--name', name);
      Object.assign(job, { repo: repo.key, localRepo: repo.root, base, cloneArgs: remote.cloneArgs });
    } catch (e) {
      failJob(e);
    }
  } else {
    spec = localSpec(task);
    ws.push('--worktree', worktreeMode, '--name', name);
  }

  const specFile = path.join(os.tmpdir(), `ram-borrower-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(specFile, spec);
  ws.push('--spec-file', specFile);

  if (dryRun) {
    fs.unlinkSync(specFile);
    const out = { ok: true, dryRun: true, atCapacity: !d.slotsAvailable, lender: lender || undefined, decision: d, warnings, spec, command: [ORCA, ...ws, '--json'] };
    return console.log(args.json ? JSON.stringify(out) : `${JSON.stringify(out, null, 2)}`);
  }

  let receipt;
  try {
    receipt = orca(ws, 20 * 60000);
  } catch (e) {
    saveJob({ state: 'failed', error: e.message });
    const out = { ok: false, decision: d, warnings, error: e.message, receipt: e.orca,
      next: 'Do not rerun start for the same task. Read failedStage in the receipt and load the orchestration skill reference references/recovery-and-cleanup.md.' };
    console.log(JSON.stringify(out, null, 2));
    process.exit(1);
  } finally {
    fs.rmSync(specFile, { force: true });
  }

  saveJob({
    state: 'started',
    dispatchId: deepPick(receipt, ['dispatch_id', 'dispatchId']),
    taskId: deepPick(receipt, ['task_id', 'taskId']),
    runId: deepPick(receipt, ['run_id', 'runId']),
    worktree: deepPick(receipt, ['workspace', 'worktreeId', 'worktree_id', 'worktreePath']),
    branch: deepPick(receipt, ['branch', 'branchName']),
    // Who to tell when the watcher pauses or resumes this job.
    callerTerminal: process.env.ORCA_TERMINAL_HANDLE || undefined,
    callerWorktree: process.env.ORCA_WORKTREE_ID || undefined,
    // The user OK'd borrowing a lender that looked in use, so the watcher must not pause it.
    lenderOk: (d.where === 'remote' && args['lender-ok']) || undefined,
  });
  const watcher = d.where === 'remote' && cfg.watch ? ensureWatcher() : null;

  const out = {
    ok: true,
    ranOn: d.where === 'remote' ? cfg.environment : 'this PC',
    reason: d.reason,
    warnings,
    lender: lender || undefined,
    watcher: watcher || undefined,
    job,
    receipt,
    next: 'End your turn now. Orca wakes you with the worker_done report. ' +
      (d.where === 'remote' && cfg.watch ? `A watcher checks ${cfg.environment} every ${cfg.watchEverySec}s and pauses this agent if someone starts using that PC (resumes when it is idle again); it tells you when it does. ` : '') +
      `Watch it any time with: borrow.mjs peek ${job.id} (add --follow to stream${d.where === 'remote' ? ', borrow.mjs diff ' + job.id + ' for its code so far' : ''}). ` +
      (d.where === 'remote'
        ? `When it reports, bring code changes here with: borrow.mjs fetch <branch from the report>, then free its RAM on ${cfg.environment} with: borrow.mjs release ${job.id}`
        : 'Its branch is already in this repo.'),
  };
  console.log(JSON.stringify(out, null, 2));
}

function cmdProbe() {
  const cfg = config();
  const r = probeLender(cfg, { fresh: !!args.fresh });
  if (args.json) return console.log(JSON.stringify({ ok: true, ...r }, null, 2));
  console.log(`${cfg.environment}: ${r.verdict.toUpperCase()}${r.cached ? ` (cached from ${r.checkedAt}; --fresh to re-check)` : ''}`);
  for (const reason of r.reasons) console.log(`  - ${reason}`);
  if (r.probe?.foreground) console.log(`  in front: ${r.probe.foreground.process} "${r.probe.foreground.title}"${r.probe.foreground.fullscreen ? ' (full screen)' : ''}`);
  for (const img of r.images || []) console.log(`  screenshot: ${img}`);
  console.log(r.verdict === 'idle'
    ? '\nLooks free to borrow. Look at the screenshots to confirm, then start.'
    : '\nLooks in use (or could not tell). Look at the screenshots, tell the user what is on that screen, and only borrow it with their OK (start --lender-ok).');
}

// ---------- watching workers live ----------

function findJob(ref) {
  const jobs = readJson(JOBS_FILE, []);
  if (!ref) return jobs.find((j) => j.dispatchId) || fail('no started jobs yet; pass a job id or dispatch id');
  return jobs.find((j) => j.id === ref || j.dispatchId === ref || j.name === ref) || { dispatchId: ref };
}

// worker-read works from this PC (the Run lives here) for local and lender workers alike;
// fall back to asking the lender directly for older Orca builds.
function workerRead(job, extra = []) {
  try { return orca(['orchestration', 'worker-read', '--dispatch', job.dispatchId, ...extra]); } catch (e) {
    if (!job.environment) throw e;
    return orca(['orchestration', 'worker-read', '--environment', job.environment, '--dispatch', job.dispatchId, ...extra]);
  }
}
const readRows = (r) => r.terminal?.tail ?? (r.entries || r.messages || r.items || []).map((e) => e.text ?? e.content ?? JSON.stringify(e));

function cmdPeek() {
  const job = findJob(args._[0]);
  if (args.open) {
    const show = orca(['orchestration', 'worker-show', '--dispatch', job.dispatchId]);
    orca(['terminal', 'switch', ...(job.environment ? ['--environment', job.environment] : []), '--terminal', show.terminal]);
    console.log(`showing ${job.dispatchId} in Orca${job.environment ? ` (${job.environment}'s terminal)` : ''}`);
  }
  let r = workerRead(job, ['--limit', String(args.limit || 60)]);
  console.log(`--- ${job.title || job.dispatchId} on ${job.environment || 'this PC'}: worker ${r.status?.worker ?? '?'}, ${r.status?.liveness ?? '?'} (${r.source})`);
  console.log(readRows(r).join('\n'));
  if (!args.follow) return;
  const settled = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'abandoned']);
  let cursor = r.cursor;
  while (!settled.has(r.status?.worker)) {
    sleep(3000);
    r = workerRead(job, cursor ? ['--cursor', cursor] : []);
    const rows = readRows(r);
    if (rows.length) console.log(rows.join('\n'));
    cursor = r.cursor || cursor;
  }
  console.log(`--- worker ${r.status.worker}`);
}

// ---------- watcher: keep checking the lender while agents run there ----------

const SETTLED = new Set(['succeeded', 'failed', 'cancelled', 'canceled', 'abandoned', 'released', 'stopped']);
const lenderJobs = (cfg) => readJson(JOBS_FILE, []).filter((j) =>
  j.where === 'remote' && j.environment === cfg.environment && j.dispatchId && ['started', 'paused'].includes(j.state));
function updateJobs(ids, patch) {
  const jobs = readJson(JOBS_FILE, []).map((j) => (ids.includes(j.id) ? { ...j, ...patch } : j));
  writeJson(JOBS_FILE, jobs);
}
function watcherAlive() {
  const w = readJson(WATCH_FILE, null);
  if (!w) return null;
  try { process.kill(w.pid, 0); } catch { return null; }
  const cfg = config();
  return Date.now() - Date.parse(w.heartbeatAt) < Math.max(5 * 60000, 4 * cfg.watchEverySec * 1000) ? w : null;
}

// Starts `borrow.mjs watch` in the background unless one is already running.
function ensureWatcher() {
  const alive = watcherAlive();
  if (alive) return { running: true, pid: alive.pid, started: false };
  fs.mkdirSync(HOME, { recursive: true });
  const log = fs.openSync(WATCH_LOG, 'a');
  const child = spawn(process.execPath, [process.argv[1], 'watch'], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log], env: process.env,
  });
  child.unref();
  fs.closeSync(log);
  // Claim the slot now so a parallel start doesn't launch a second watcher.
  const now = new Date().toISOString();
  writeJson(WATCH_FILE, { pid: child.pid, startedAt: now, heartbeatAt: now });
  return { running: true, pid: child.pid, started: true, log: WATCH_LOG };
}

// Best effort: wake the agent that started the jobs, and flag its workspace for the user.
function notifyCallers(jobs, subject, body) {
  const seen = new Set();
  for (const j of jobs) {
    if (j.callerWorktree && !seen.has(j.callerWorktree)) {
      seen.add(j.callerWorktree);
      try { orca(['worktree', 'set', '--worktree', `id:${j.callerWorktree}`, '--comment', subject, '--unread']); } catch {}
    }
  }
  const terminals = new Set(jobs.map((j) => j.callerTerminal).filter(Boolean));
  for (const t of terminals) {
    try { orca(['orchestration', 'send', '--to', t, '--type', 'status', '--subject', subject, '--body', body]); } catch {}
  }
}

const logLine = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

function cmdWatch() {
  let cfg = config();
  if (watcherAlive() && readJson(WATCH_FILE, {}).pid !== process.pid && !args.force) return console.log('a watcher is already running');
  const started = new Date().toISOString();
  const beat = (extra = {}) => writeJson(WATCH_FILE, { pid: process.pid, startedAt: started, heartbeatAt: new Date().toISOString(), ...extra });
  let idleStreak = 0;
  logLine(`watcher started (pid ${process.pid}), checking ${cfg.environment} every ${cfg.watchEverySec}s`);
  try {
    for (;;) {
      cfg = config(); // pick up config changes without a restart
      const probeCfg = { ...cfg, probeIntervalSec: cfg.watchProbeIntervalSec };
      beat();
      // Drop jobs that finished.
      for (const j of lenderJobs(cfg)) {
        try {
          const s = orca(['orchestration', 'worker-show', '--dispatch', j.dispatchId]).state;
          if (SETTLED.has(s)) { updateJobs([j.id], { state: s === 'released' ? 'released' : 'finished', finishedAt: new Date().toISOString() }); logLine(`${j.id} ${s}`); }
        } catch (e) { logLine(`${j.id}: worker-show failed: ${e.message}`); }
      }
      const active = lenderJobs(cfg);
      const watched = active.filter((j) => !j.lenderOk);
      if (!active.length) { logLine('no lender jobs left; watcher exiting'); break; }
      if (watched.length) {
        const r = probeLender(probeCfg, { fresh: true });
        beat({ lastVerdict: r.verdict, lastReasons: r.reasons, lastCheckAt: new Date().toISOString() });
        const couldNotRun = r.verdict === 'unknown' && !r.images?.length;
        logLine(`check: ${r.verdict} (${r.reasons.join('; ')})`);
        if (couldNotRun) logLine(`could not check ${cfg.environment}; leaving agents as they are`);
        else if (r.verdict !== 'idle') {
          idleStreak = 0;
          const running = watched.filter((j) => j.state === 'started');
          if (running.length) {
            try {
              const res = pauseOrResume(cfg, running, 'suspend');
              updateJobs(running.map((j) => j.id), { state: 'paused', pausedAt: new Date().toISOString(), pausedReason: r.reasons.join('; ') });
              const freed = res.ramBeforeMB != null ? `, freed about ${Math.max(0, res.ramBeforeMB - res.ramAfterMB)} MB of RAM` : '';
              logLine(`paused ${running.map((j) => j.id).join(', ')} (${r.reasons.join('; ')}${freed})`);
              notifyCallers(running, `ram-borrower: paused ${running.length} agent(s) on ${cfg.environment}: someone is using it`,
                `${cfg.environment} looks in use (${r.reasons.join('; ')}), so ram-borrower froze ${running.map((j) => `${j.id} "${j.title}"`).join(', ')} and gave their RAM back${freed}. ` +
                `They resume by themselves once ${cfg.environment} has been idle for ${cfg.resumeAfterIdleChecks} checks in a row. Screenshots: ${r.images.join(', ')}. ` +
                `Tell the user. To resume now anyway: borrow.mjs resume ${running.map((j) => j.id).join(' ')}`);
            } catch (e) { logLine(`pause failed: ${e.message}`); }
          } else logLine(`still in use (${r.reasons.join('; ')})`);
        } else {
          idleStreak++;
          const paused = watched.filter((j) => j.state === 'paused');
          if (paused.length && idleStreak >= cfg.resumeAfterIdleChecks) {
            try {
              pauseOrResume(cfg, paused, 'resume');
              updateJobs(paused.map((j) => j.id), { state: 'started', resumedAt: new Date().toISOString(), pausedReason: undefined });
              logLine(`resumed ${paused.map((j) => j.id).join(', ')}`);
              notifyCallers(paused, `ram-borrower: resumed ${paused.length} agent(s) on ${cfg.environment}`,
                `${cfg.environment} has been idle for ${idleStreak} checks, so ram-borrower resumed ${paused.map((j) => `${j.id} "${j.title}"`).join(', ')}. ` +
                'A request that was cut off by the pause may have failed once; check with borrow.mjs peek <job>.');
            } catch (e) { logLine(`resume failed: ${e.message}`); }
          }
        }
      }
      if (args.once) break;
      sleep(cfg.watchEverySec * 1000);
    }
  } finally {
    const w = readJson(WATCH_FILE, null);
    if (w?.pid === process.pid) fs.rmSync(WATCH_FILE, { force: true });
  }
}

function cmdPauseResume(action) {
  const cfg = config();
  const refs = args._.length ? args._ : null;
  const jobs = lenderJobs(cfg).filter((j) => (refs ? refs.includes(j.id) || refs.includes(j.dispatchId) : true))
    .filter((j) => j.state === (action === 'suspend' ? 'started' : 'paused'));
  if (!jobs.length) return console.log(`no ${action === 'suspend' ? 'running' : 'paused'} lender jobs${refs ? ` matching ${refs.join(', ')}` : ''}`);
  const res = pauseOrResume(cfg, jobs, action);
  updateJobs(jobs.map((j) => j.id), action === 'suspend'
    ? { state: 'paused', pausedAt: new Date().toISOString(), pausedReason: 'paused by hand' }
    : { state: 'started', resumedAt: new Date().toISOString(), pausedReason: undefined });
  console.log(JSON.stringify({ ok: true, ...res }, null, 2));
}

// Lender workers run in a new top-level worktree, which Orca keeps open after worker_done, so
// their agent session would keep holding the lender's RAM. Release closes that terminal.
// With no job refs it releases every job already known to be finished.
function cmdRelease() {
  let refs = args._;
  if (!refs.length) {
    const finished = [];
    for (const j of readJson(JOBS_FILE, [])) {
      if (!j.dispatchId || j.state === 'released') continue;
      if (j.state === 'finished') { finished.push(j); continue; }
      // The watcher may not have noticed this one finish; ask Orca directly.
      try {
        if (SETTLED.has(orca(['orchestration', 'worker-show', '--dispatch', j.dispatchId]).state)) finished.push(j);
      } catch {}
    }
    if (!finished.length) return console.log('no finished jobs to release; pass a job id or dispatch id to release one anyway');
    refs = finished.map((j) => j.id);
    console.log(`releasing ${refs.length} finished job(s): ${refs.join(', ')}`);
  }
  for (const ref of refs) {
    const job = findJob(ref);
    try {
      const r = orca(['orchestration', 'worker-release', '--dispatch', job.dispatchId]);
      if (job.id) {
        const jobs = readJson(JOBS_FILE, []).map((j) => (j.id === job.id ? { ...j, state: 'released' } : j));
        writeJson(JOBS_FILE, jobs);
      }
      console.log(`${job.id || job.dispatchId}: ${r.state}${r.processAction ? ` (${r.processAction})` : ''}`);
    } catch (e) {
      console.log(`${job.id || job.dispatchId}: ${e.message}`);
    }
  }
}

function cmdDiff() {
  const job = findJob(args._[0]);
  const show = orca(['orchestration', 'worker-show', '--dispatch', job.dispatchId]);
  const workspace = show.workspace || job.worktree;
  if (!workspace) fail(`cannot tell which workspace ${job.dispatchId} runs in`);
  const base = job.base ? `origin/${job.base}` : 'HEAD';
  const gitCmds = [`git status --short --branch`, `git --no-pager log --oneline -15 ${base}..HEAD`, `git --no-pager diff --stat ${base}`];
  if (args.full) gitCmds.push(`git --no-pager diff ${base}`);
  if (!job.environment) {
    const dir = workspace.split('::').pop();
    for (const c of gitCmds) console.log(`$ ${c}\n${git(c.split(' ').slice(1), dir, { allowFail: true }) ?? ''}`);
    return;
  }
  const ps = gitCmds.map((c) => `Write-Output '$ ${c}'; ${c} 2>&1 | Out-String -Width 400`).join('; ');
  console.log(runOnHost(job.environment, `id:${workspace}`, ps, { title: 'ram-borrower diff' }).join('\n'));
}

// ---------- doctor: is the link to the lender good enough? ----------

function cmdDoctor() {
  const cfg = config();
  const env = cfg.environment;
  const results = [];
  const check = (name, fn) => {
    const t0 = Date.now();
    try { const detail = fn(); results.push({ name, ok: true, ms: Date.now() - t0, detail }); } catch (e) { results.push({ name, ok: false, ms: Date.now() - t0, detail: e.message }); }
  };
  check('paired', () => {
    const saved = (orca(['environment', 'list']).environments || []).find((e) => e.name === env || e.id === env);
    if (!saved) throw new Error(`no saved environment "${env}" (run borrow.mjs pair)`);
    return `${saved.name || saved.id}`;
  });
  check('round trip (5 x orca status)', () => {
    const times = [];
    for (let i = 0; i < 5; i++) { const t = Date.now(); orca(['status', '--environment', env], 20000); times.push(Date.now() - t); }
    return `min ${Math.min(...times)} ms, max ${Math.max(...times)} ms (includes ~0.3 s of local CLI start-up per call)`;
  });
  check('memory report', () => { const m = hostMemory(env); return `${m.availableGB} / ${m.totalGB} GB free, ${m.agents} agent(s) running`; });
  check('disk free', () => {
    const free = diskFreeGB(cfg, env, { fresh: true });
    if (free == null) throw new Error('could not read the lender disk (lenderDir or terminal broken)');
    if (cfg.minFreeDiskGB != null && free < cfg.minFreeDiskGB) throw new Error(`${free} GB free is under the ${cfg.minFreeDiskGB} GB floor — clean the lender disk before borrowing it`);
    return `${free} GB free on the worktree drive (floor ${cfg.minFreeDiskGB ?? 'off'} GB)`;
  });
  check('disk free (this PC)', () => {
    const free = diskFreeGB(cfg, null, { fresh: true });
    if (free == null) throw new Error('could not read this disk');
    return `${free} GB free on the worktree drive (floor ${cfg.minFreeDiskGB ?? 'off'} GB)`;
  });
  check('repos visible', () => `${(orca(['repo', 'list', '--environment', env]).repos || []).length} repo(s)`);
  if (!cfg.lenderDir) results.push({ name: 'live terminal streaming', ok: false, detail: 'lenderDir not configured (borrow.mjs config --lender-dir <path from setup-lender.ps1>)' });
  else {
    check('live terminal streaming', () => {
      // Print a tick every 0.5 s for 6 s and read the terminal while it runs: ticks should arrive
      // a few at a time, the way you watch a worker live.
      const cmd = `1..12 | ForEach-Object { Write-Output ('RB_TICK ' + $_); Start-Sleep -Milliseconds 500 }`;
      const term = orca(['terminal', 'create', '--environment', env, '--worktree', `path:${cfg.lenderDir}`, '--title', 'ram-borrower doctor', '--shell', 'powershell.exe', '--command', cmd]).terminal;
      const t0 = Date.now();
      const seen = [];
      try {
        while (Date.now() - t0 < 30000) {
          const ticks = readTerminalAll(env, term.handle).filter((l) => /^RB_TICK \d+$/.test(l.trim())).length;
          if (ticks !== seen.at(-1)?.ticks) seen.push({ atMs: Date.now() - t0, ticks });
          if (ticks >= 12) break;
          sleep(400);
        }
      } finally { try { orca(['terminal', 'close', '--environment', env, '--terminal', term.handle]); } catch {} }
      const last = seen.at(-1) || { ticks: 0, atMs: 0 };
      if (last.ticks < 12) throw new Error(`only ${last.ticks}/12 lines arrived in 30 s`);
      const updates = seen.filter((s) => s.ticks > 0).length;
      return `12/12 lines in ${(last.atMs / 1000).toFixed(1)} s (they took 6 s to print), seen in ${updates} separate reads${updates < 3 ? ' (arrived in bursts, not live)' : ' (live)'}`;
    });
    check('lender check (screenshots)', () => {
      const r = probeLender(cfg, { fresh: true });
      if (r.verdict === 'unknown' && !r.images.length) throw new Error(r.reasons.join('; '));
      return `${r.verdict}: ${r.reasons.join('; ')}; ${r.images.join(', ')}`;
    });
  }
  if (args.json) return console.log(JSON.stringify({ ok: results.every((r) => r.ok), environment: env, results }, null, 2));
  for (const r of results) console.log(`${r.ok ? '[ok]  ' : '[FAIL]'} ${r.name.padEnd(28)} ${r.detail}${r.ms != null ? `  (${(r.ms / 1000).toFixed(1)} s)` : ''}`);
}

function cmdFetch() {
  const branch = args._[0] || args.branch;
  if (!branch) fail('usage: borrow.mjs fetch <branch> [--merge] [--path <repo>]');
  const root = localRepo(path.resolve(args.path || process.cwd())).root;
  git(['fetch', 'origin', `${branch}:refs/remotes/origin/${branch}`], root);
  const log = git(['log', '--oneline', `HEAD..origin/${branch}`], root);
  const stat = git(['diff', '--stat', `HEAD...origin/${branch}`], root);
  console.log(`fetched origin/${branch}\n\ncommits not on your branch:\n${log || '(none)'}\n\nchanges:\n${stat || '(none)'}`);
  if (args.merge) console.log('\n' + git(['merge', '--no-edit', `origin/${branch}`], root));
  else console.log(`\nreview: git diff HEAD...origin/${branch}\nmerge:  git merge origin/${branch}   (or rerun with --merge)`);
  // The worker's report names a branch, not a job id; match it here so nobody hunts for it.
  const short = branch.replace(/^refs\/heads\//, '');
  const job = readJson(JOBS_FILE, []).find((j) => (j.branch || '').replace(/^refs\/heads\//, '') === short && j.dispatchId);
  if (job && job.state !== 'released') console.log(`\nthis branch is job ${job.id} "${job.title}" — free its RAM on the lender with: borrow.mjs release ${job.id}`);
  else if (!job) console.log(`\n(no job on record for this branch; if a lender worker made it, free its RAM with: borrow.mjs release <job>)`);
}

function cmdJobs() {
  const jobs = readJson(JOBS_FILE, []).slice(0, Number(args.limit || 10));
  if (args.json) return console.log(JSON.stringify({ ok: true, jobs }));
  if (!jobs.length) return console.log('no jobs started yet');
  for (const j of jobs)
    console.log(`${j.startedAt}  ${(j.where === 'remote' ? j.environment : 'local').padEnd(11)} ${j.agent.padEnd(7)} ${(j.state || '').padEnd(8)} dispatch:${j.dispatchId || '?'}  ${j.title}`);
  console.log('\nlive state: orca orchestration worker-list --include-remote --json');
}

const HELP = `ram-borrower: run Orca agents on a lender PC when this one is low on RAM.

  borrow.mjs status                         agent slots on both PCs and where the next one goes
  borrow.mjs pair "<orca://pair?...>" [--name downstairs] [--remote-dir <abs path on lender>]
  borrow.mjs start --spec "<task>" | --spec-file <file|->
        [--where auto|remote|local] [--wait <minutes>] [--force]
        [--agent devin] [--model <id>] [--effort <lvl>]
        devin+--model boots devin in a terminal with the model in its argv (Orca refuses
        --model for devin); other agents take --model through worker-start
        [--path <repo>] [--base <branch>] [--push] [--name <worktree>] [--top-level]
        [--keep-open] [--setup run|skip|inherit] [--dry-run] [--json]
        exits 3 with atCapacity:true (nothing started) when no PC has room
        [--lender-ok]  the user OK'd borrowing the lender even though it looks in use
        [--no-probe]   skip the lender screenshot check for this start
        exits 4 with lenderBusy:true (nothing started) when --where remote and the lender looks in use
  borrow.mjs probe [--fresh] [--json]       screenshot the lender twice, 10 s apart: is anyone using it?
  borrow.mjs peek [<job>] [--follow] [--open] [--limit 60]   a worker's output, live (--open shows it in Orca)
  borrow.mjs diff [<job>] [--full]          a worker's code changes so far, read from its worktree
  borrow.mjs release [<job>...]             close a finished lender worker's session to free its RAM
  borrow.mjs watch [--once]                 keep checking the lender; pause its agents while someone uses it
                                            (start launches this in the background; log: ${WATCH_LOG})
  borrow.mjs pause [<job>...] / resume [<job>...]   freeze/unfreeze lender agents by hand
  borrow.mjs doctor [--json]                check the link to the lender: latency, live streaming, probe
  borrow.mjs fetch <branch> [--merge] [--path <repo>]
  borrow.mjs jobs [--limit 10] [--json]
  borrow.mjs config [--environment <name>] [--agent <id>] [--remote-dir <path>] [--lender-dir <path>]
        [--prefer remote|local|balance] [--min-free-gb 3] [--min-free-pct 15]
        [--agent-gb auto|<n>] [--agent-commit-gb auto|<n>] [--commit-reserve-gb 4]
        [--max-agents-local none|<n>] [--max-agents-remote none|<n>] [--ramp-minutes 3]
        [--min-free-disk-gb none|<n>] [--disk-cache-minutes 5]
        [--lender-check on|off] [--probe-interval 10] [--probe-change-pct 1] [--probe-cache-minutes 5]

config: ${CONFIG_FILE}`;

try {
  ({ status: cmdStatus, pair: cmdPair, start: cmdStart, run: cmdStart, fetch: cmdFetch, jobs: cmdJobs, config: cmdConfig,
    probe: cmdProbe, peek: cmdPeek, diff: cmdDiff, doctor: cmdDoctor, release: cmdRelease,
    watch: cmdWatch, pause: () => cmdPauseResume('suspend'), resume: () => cmdPauseResume('resume') }[cmd]
    || (() => console.log(HELP)))();
} catch (e) {
  fail(e.message);
}
