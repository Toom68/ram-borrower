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
const DEFAULTS = {
  environment: 'downstairs', // saved Orca environment name of the lender PC
  remoteDir: null, // absolute folder on the lender where repos get cloned
  agent: 'devin',
  minFreeGB: 3, // keep at least this much RAM free on a machine after an agent starts...
  minFreePct: 15, // ...and at least this percentage of its total RAM
  agentGB: 2, // RAM one agent session is expected to grow to
  rampMinutes: 3, // agents started this recently may not show their full RAM yet, so reserve agentGB for them
};

// ---------- args ----------

const BOOL = new Set(['json', 'dry-run', 'push', 'keep-open', 'top-level', 'merge', 'help']);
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
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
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

function hostMemory(environment) {
  const res = orca(['diagnostics', 'memory', ...(environment ? ['--environment', environment] : [])], environment ? 30000 : 20000);
  const h = res.host || {};
  const total = h.totalMemory || 0;
  const available = h.availableMemory ?? h.freeMemory ?? 0;
  return {
    totalGB: +(total / GB).toFixed(1),
    availableGB: +(available / GB).toFixed(1),
    usedPct: Math.round(h.memoryUsagePercent ?? (total ? 100 * (1 - available / total) : 0)),
    availablePct: total ? Math.round((100 * available) / total) : 0,
    orcaAgentsGB: +((res.totalMemory || 0) / GB).toFixed(1),
  };
}

// How many more agents a machine can take: RAM that is free now, minus what recently
// started agents are still growing into, minus the floor we keep free, in agentGB steps.
function withSlots(m, cfg, recentStarts) {
  if (!m) return m;
  const reservedGB = recentStarts * cfg.agentGB;
  const floorGB = Math.max(cfg.minFreeGB, (cfg.minFreePct / 100) * m.totalGB);
  const slots = Math.max(0, Math.floor((m.availableGB - reservedGB - floorGB) / cfg.agentGB));
  return { ...m, recentStarts, reservedGB, floorGB: +floorGB.toFixed(1), slots };
}

function recentStarts(cfg) {
  const since = Date.now() - cfg.rampMinutes * 60000;
  const recent = readJson(JOBS_FILE, []).filter((j) => j.state !== 'failed' && Date.parse(j.startedAt) >= since);
  return {
    local: recent.filter((j) => j.where === 'local').length,
    remote: recent.filter((j) => j.where === 'remote' && j.environment === cfg.environment).length,
  };
}

function decide(cfg, where = 'auto') {
  const recent = recentStarts(cfg);
  const local = withSlots(hostMemory(), cfg, recent.local);
  if (where === 'local') return { where: 'local', local, reason: 'requested --where local' };

  let remote = null, remoteError = null;
  try { remote = withSlots(hostMemory(cfg.environment), cfg, recent.remote); } catch (e) {
    remoteError = /Unknown Orca server/i.test(e.message)
      ? `not paired yet; run setup-lender.ps1 on that PC, then borrow.mjs pair "<code>"`
      : e.message.replace(/^orca diagnostics memory --environment:\s*/, '');
  }

  if (where === 'remote') {
    if (!remote) throw new Error(`"${cfg.environment}" is not reachable: ${remoteError}`);
    return { where: 'remote', local, remote, reason: 'requested --where remote' };
  }
  const slotText = (m) => `${m.slots} slot(s), ${m.availableGB} GB free${m.recentStarts ? `, ${m.recentStarts} agent(s) still starting` : ''}`;
  if (!remote)
    return { where: 'local', local, remote, remoteError,
      reason: `"${cfg.environment}" is unreachable (${remoteError}); this PC has ${slotText(local)}`,
      warning: local.slots ? undefined : 'this PC is also full; another agent here may make it swap' };
  if (local.slots === 0 && remote.slots === 0)
    return { where: remote.availableGB - remote.reservedGB > local.availableGB - local.reservedGB ? 'remote' : 'local', local, remote,
      reason: `both PCs are full (this PC ${slotText(local)}; ${cfg.environment} ${slotText(remote)}); picked the one with more headroom`,
      warning: 'both PCs are at capacity; consider waiting for an agent to finish or closing idle ones (clean skill)' };
  // Fill this PC first (no clone/push round trip), then send the overflow downstairs.
  if (local.slots > 0)
    return { where: 'local', local, remote, reason: `this PC still has ${slotText(local)}` };
  return { where: 'remote', local, remote, reason: `this PC is full (${slotText(local)}); ${cfg.environment} has ${slotText(remote)}` };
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
  console.log(`${label.padEnd(12)} ${String(m.slots ?? '?').padStart(2)} more agent(s)   ${m.availableGB} / ${m.totalGB} GB free (${m.availablePct}%), Orca + agents using ${m.orcaAgentsGB} GB${m.recentStarts ? `, ${m.recentStarts} still starting` : ''}`);
}

function cmdStatus() {
  const cfg = config();
  const d = decide(cfg, 'auto');
  if (args.json) return console.log(JSON.stringify({ ok: true, environment: cfg.environment, agentGB: cfg.agentGB, ...d }));
  printMem('this PC', d.local);
  printMem(cfg.environment, d.remote);
  if (d.remoteError) console.log(`             (${d.remoteError})`);
  console.log(`\nnext agent goes to: ${d.where === 'remote' ? cfg.environment : 'this PC'}. ${d.reason}`);
  if (d.warning) console.log(`warning: ${d.warning}`);
  console.log(`(one agent counted as ${cfg.agentGB} GB; change with: borrow.mjs config --agent-gb <n>)`);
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
  if (args['remote-dir']) patch.remoteDir = args['remote-dir'];
  if (args['min-free-gb']) patch.minFreeGB = Number(args['min-free-gb']);
  if (args['min-free-pct']) patch.minFreePct = Number(args['min-free-pct']);
  if (args['agent-gb']) patch.agentGB = Number(args['agent-gb']);
  if (args['ramp-minutes']) patch.rampMinutes = Number(args['ramp-minutes']);
  if (Object.keys(patch).length) saveConfig(patch);
  console.log(JSON.stringify({ file: CONFIG_FILE, ...config() }, null, 2));
}

function cmdStart() {
  const cfg = config();
  const dryRun = !!args['dry-run'];
  const task = readSpec();
  const agent = args.agent || cfg.agent;
  const d = decide(cfg, args.where || 'auto');
  const title = (args.title || task.split('\n').find((l) => l.trim()) || 'borrowed task').trim().slice(0, 70);
  const jobId = Math.random().toString(16).slice(2, 6);
  const name = args.name || `borrow-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'task'}-${jobId}`;
  const warnings = [];

  const ws = ['orchestration', 'worker-start', '--agent', agent, '--task-title', title];
  if (args.model) ws.push('--model', args.model);
  if (args.effort) ws.push('--effort', args.effort);
  if (args['keep-open']) ws.push('--keep-open');
  if (args.setup) ws.push('--setup', args.setup);

  let spec, job = { id: jobId, where: d.where, agent, title, name, startedAt: new Date().toISOString(), state: 'starting' };
  if (d.where === 'remote') job.environment = cfg.environment;
  // Record the job right after placement so parallel starts already count it against this host.
  const saveJob = (patch) => {
    Object.assign(job, patch);
    const jobs = readJson(JOBS_FILE, []).filter((j) => j.id !== job.id);
    writeJson(JOBS_FILE, [job, ...jobs].slice(0, 200));
  };
  if (!dryRun) saveJob({});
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
    const out = { ok: true, dryRun: true, decision: d, warnings, command: [ORCA, ...ws, '--json'], spec };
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

  borrow.mjs status                         free RAM on both PCs and where auto would run
  borrow.mjs pair "<orca://pair?...>" [--name downstairs] [--remote-dir <abs path on lender>]
  borrow.mjs start --spec "<task>" | --spec-file <file|->
        [--where auto|remote|local] [--agent devin] [--model <id>] [--effort <lvl>]
        [--path <repo>] [--base <branch>] [--push] [--name <worktree>] [--top-level]
        [--keep-open] [--setup run|skip|inherit] [--dry-run] [--json]
  borrow.mjs fetch <branch> [--merge] [--path <repo>]
  borrow.mjs jobs [--limit 10] [--json]
  borrow.mjs config [--environment <name>] [--agent <id>] [--remote-dir <path>]
        [--min-free-gb 3] [--min-free-pct 15] [--agent-gb 2] [--ramp-minutes 3]

config: ${CONFIG_FILE}`;

try {
  ({ status: cmdStatus, pair: cmdPair, start: cmdStart, run: cmdStart, fetch: cmdFetch, jobs: cmdJobs, config: cmdConfig }[cmd]
    || (() => console.log(HELP)))();
} catch (e) {
  fail(e.message);
}
