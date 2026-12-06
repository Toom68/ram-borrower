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

import { spawnSync } from 'node:child_process';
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
};
const AGENT_SESSION_MIN_GB = 0.3; // Orca sessions using less than this are plain shells, not agents

// ---------- args ----------

const BOOL = new Set(['json', 'dry-run', 'push', 'keep-open', 'top-level', 'merge', 'help', 'force']);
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

function orca(orcaArgs, timeout = 60000) {
  const r = spawnSync(ORCA, [...orcaArgs, '--json'], { encoding: 'utf8', timeout, maxBuffer: 64 << 20 });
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
  const r = spawnSync('git', gitArgs, { cwd, encoding: 'utf8', maxBuffer: 64 << 20 });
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
  const r = spawnSync('powershell', ['-NoProfile', '-Command',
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
    agentRamP75GB: agents.length ? r1(p75(agents.map((s) => s.memory)) / GB) : null,
    agentCommitP75GB: agents.length ? r1(p75(agents.map((s) => s.privateMemory || s.memory)) / GB) : null,
    ...(environment ? {} : localCommit()),
  };
}

// Per-agent cost: configured number, else measured from running agents (this host, then the
// other host), else a default.
function agentCost(cfg, m, other) {
  const pick = (setting, key, dflt) => (typeof setting === 'number' ? setting : m?.[key] ?? other?.[key] ?? dflt);
  return { ramGB: Math.max(0.5, pick(cfg.agentGB, 'agentRamP75GB', 2)), commitGB: Math.max(0.5, pick(cfg.agentCommitGB, 'agentCommitP75GB', 3)) };
}

// How many more agents a host can take: the tightest of free RAM, free commit (when known)
// and the optional agent cap, after reserving for agents that are still starting.
function withSlots(m, cfg, recentStarts, cost, maxAgents) {
  if (!m) return m;
  const floorGB = Math.max(cfg.minFreeGB, (cfg.minFreePct / 100) * m.totalGB);
  const limits = { ram: Math.floor((m.availableGB - recentStarts * cost.ramGB - floorGB) / cost.ramGB) };
  if (m.commitFreeGB != null) limits.commit = Math.floor((m.commitFreeGB - recentStarts * cost.commitGB - cfg.commitReserveGB) / cost.commitGB);
  if (maxAgents != null) limits.cap = maxAgents - m.agents - recentStarts;
  const [limitedBy, n] = Object.entries(limits).sort((a, b) => a[1] - b[1])[0];
  return { ...m, recentStarts, floorGB: r1(floorGB), cost, limits, limitedBy, slots: Math.max(0, n) };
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
  const local = withSlots(localRaw, cfg, recent.local, agentCost(cfg, localRaw, remoteRaw), cfg.maxAgentsLocal);
  const remote = withSlots(remoteRaw, cfg, recent.remote, agentCost(cfg, remoteRaw, localRaw), cfg.maxAgentsRemote);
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
  console.log(`${label.padEnd(12)} ${String(m.slots ?? '?').padStart(2)} more agent(s) (limited by ${m.limitedBy ?? '?'})   ` +
    `RAM ${m.availableGB} / ${m.totalGB} GB free${commit}; ${m.agents} agent(s) running${m.recentStarts ? `, ${m.recentStarts} still starting` : ''}`);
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
  const num = (v) => (v === 'auto' ? 'auto' : v === 'none' ? null : Number(v));
  const nums = { 'min-free-gb': 'minFreeGB', 'min-free-pct': 'minFreePct', 'agent-gb': 'agentGB', 'agent-commit-gb': 'agentCommitGB',
    'commit-reserve-gb': 'commitReserveGB', 'max-agents-local': 'maxAgentsLocal', 'max-agents-remote': 'maxAgentsRemote', 'ramp-minutes': 'rampMinutes' };
  for (const [flag, key] of Object.entries(nums)) if (args[flag] !== undefined) patch[key] = num(args[flag]);
  if (Object.keys(patch).length) saveConfig(patch);
  console.log(JSON.stringify({ file: CONFIG_FILE, ...config() }, null, 2));
}

function cmdStart() {
  const cfg = config();
  const dryRun = !!args['dry-run'];
  const task = readSpec();
  const agent = args.agent || cfg.agent;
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
  let remoteBlocked = null;
  if ((args.where || 'auto') !== 'local') {
    try { localRepo(path.resolve(args.path || process.cwd())); } catch (e) { remoteBlocked = e.message; }
  }

  // Placement and slot reservation happen under one lock, so parallel starts cannot take the
  // same last slot. When nothing has room: refuse, or with --wait keep retrying until a slot frees.
  const waitUntil = Date.now() + Number(args.wait || 0) * 60000;
  let d;
  for (;;) {
    d = withLock(() => {
      const pick = decide(cfg, args.where || 'auto', { remoteBlocked });
      if ((pick.slotsAvailable || args.force) && !dryRun)
        saveJob({ where: pick.where, ...(pick.where === 'remote' ? { environment: cfg.environment } : {}), startedAt: new Date().toISOString(), forced: !pick.slotsAvailable || undefined });
      return pick;
    });
    if (d.slotsAvailable || args.force || dryRun || Date.now() >= waitUntil) break;
    sleep(Math.min(30000, waitUntil - Date.now()));
  }
  if (!d.slotsAvailable && args.force) warnings.push(`forced onto a full ${d.where === 'remote' ? cfg.environment : 'PC'}; it may swap`);
  if (!d.slotsAvailable && !args.force && !dryRun) {
    console.log(JSON.stringify({ ok: false, atCapacity: true, decision: d,
      next: 'Nothing started. Tell the user both PCs are full; offer to wait (start --wait <minutes>), close idle agents (clean skill), or force it (--force).' }, null, 2));
    process.exit(3);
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
      ws.push('--on', cfg.environment, '--worktree', worktreeMode, '--repo', `id:${remote.repo.id}`, '--name', name);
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
    const out = { ok: true, dryRun: true, atCapacity: !d.slotsAvailable, decision: d, warnings, command: [ORCA, ...ws, '--json'], spec };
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
    worktree: deepPick(receipt, ['worktreeId', 'worktree_id', 'worktreePath']),
    branch: deepPick(receipt, ['branch', 'branchName']),
  });

  const out = {
    ok: true,
    ranOn: d.where === 'remote' ? cfg.environment : 'this PC',
    reason: d.reason,
    warnings,
    job,
    receipt,
    next: 'End your turn now. Orca wakes you with the worker_done report. ' +
      (d.where === 'remote' ? 'Then bring code changes here with: borrow.mjs fetch <branch from the report>' : 'Its branch is already in this repo.'),
  };
  console.log(JSON.stringify(out, null, 2));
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
        [--path <repo>] [--base <branch>] [--push] [--name <worktree>] [--top-level]
        [--keep-open] [--setup run|skip|inherit] [--dry-run] [--json]
        exits 3 with atCapacity:true (nothing started) when no PC has room
  borrow.mjs fetch <branch> [--merge] [--path <repo>]
  borrow.mjs jobs [--limit 10] [--json]
  borrow.mjs config [--environment <name>] [--agent <id>] [--remote-dir <path>]
        [--prefer remote|local|balance] [--min-free-gb 3] [--min-free-pct 15]
        [--agent-gb auto|<n>] [--agent-commit-gb auto|<n>] [--commit-reserve-gb 4]
        [--max-agents-local none|<n>] [--max-agents-remote none|<n>] [--ramp-minutes 3]

config: ${CONFIG_FILE}`;

try {
  ({ status: cmdStatus, pair: cmdPair, start: cmdStart, run: cmdStart, fetch: cmdFetch, jobs: cmdJobs, config: cmdConfig }[cmd]
    || (() => console.log(HELP)))();
} catch (e) {
  fail(e.message);
}
