# ram-borrower

Run more agents at once by borrowing a second PC's RAM. An Orca skill starts each agent on
whichever PC on the LAN has room, by default the other ("lender") PC first, and brings the
results back up. When both PCs are full it refuses or queues instead of overloading one.

```
 upstairs PC (16 GB)                               downstairs PC (32 GB)
 ─────────────────────                             ─────────────────────
 any agent in Orca                                 Orca (app or `orca serve`)
   └─ ram-borrower skill ── orca worker-start --on downstairs ──► devin worker
        ▲                                                           │
        └──── worker_done report (Orca mailbox) ◄───────────────────┤
        └──── code: git branch on origin ◄──────── git push ────────┘
```

It is a thin layer over Orca's own remote support (paired servers +
`orca orchestration worker-start --on`), so there is no extra server or SSH to run.

## How placement works

For each machine, `orca diagnostics memory` reports free RAM and every running agent
session. The skill turns that into **agent slots**, the tightest of:

```
ram    = (free RAM − reserve − starting × agentRAM) / agentRAM      reserve = max(3 GB, 15% of RAM)
commit = (free commit − 4 GB − starting × agentCommit) / agentCommit   (this PC only, via CIM)
cap    = maxAgents − running agents − starting                          (optional)
```

- **Per-agent cost** (`agentRAM`, `agentCommit`) is the 75th percentile of the agents
  already running. On this PC that was about 1.4 GB RAM and 2.8 GB commit per devin
  session. The fallback is 2 GB / 3 GB.
- **`starting`** is agents this skill started in the last 3 minutes, which haven't
  reached full size yet.
- **Atomic placement:** choosing a PC and reserving the slot happen under a lock, so
  parallel starts can't double-book the last slot.
- **Order:** `start` prefers the lender (`config --prefer remote|local|balance`), which
  keeps the interactive PC responsive.
- **When both PCs are full:** `start` exits 3 with `atCapacity: true` and nothing
  starts. `--wait <minutes>` queues instead, and `--force` overrides.

Every number can be changed with `borrow.mjs config`.

## Setup

### 1. Downstairs (the lender), once

Needs Orca, Git, the agent CLI (devin by default, signed in) and GitHub push access
(`gh auth login`).

```powershell
git clone https://github.com/Toom68/ram-borrower
cd ram-borrower
# admin PowerShell recommended (firewall rule); -NoSleep and -Autostart are optional
powershell -ExecutionPolicy Bypass -File downstairs\setup-lender.ps1 -NoSleep -Autostart
```

The script:
- checks the tools and installs Orca's `orca-cli` and `orchestration` skills
- starts a headless Orca if the app is closed
- opens Orca's port on Private networks
- prints a pairing command for the upstairs PC

The pairing link gives control of that PC's Orca, so copy it straight across. Don't
commit or share it.

### 2. Upstairs (the borrower)

```powershell
git clone https://github.com/Toom68/ram-borrower
cd ram-borrower
powershell -ExecutionPolicy Bypass -File upstairs\install.ps1 -PairingCode "orca://pair?..." -RemoteDir "C:\Users\<you>\orca\projects"
```

This copies the skill into `~/.agents/skills` and `~/.claude/skills` (so devin, claude,
codex and other agents in Orca can use it), saves the lender as Orca environment
`downstairs`, and shows `status`.

## Use

Ask any agent in Orca, e.g. *"borrow RAM and run these three tasks in parallel"* or *"run
this downstairs"*. You can also call the script directly:

```text
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs status
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs start --spec "Add tests for the parser" [--where remote] [--push]
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs fetch <branch-from-report>
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs jobs
```

`status` output looks like:

```
this PC       0 more agent(s) (limited by ram)   RAM 4.1 / 15.9 GB free, commit 30.9 / 61.9 GB free; 5 agent(s) running
             one agent counted as 1.4 GB RAM / 2.8 GB commit
downstairs   16 more agent(s) (limited by ram)   RAM 27.5 / 31.9 GB free; 0 agent(s) running
             one agent counted as 1.4 GB RAM / 2.8 GB commit

next agent goes to: downstairs. prefer=remote; this PC 0 slot(s) ...; downstairs 16 slot(s) ...
```

Lender workers clone the repo from `origin` the first time they need it, start from the
latest pushed code on your branch, and push their work to a new branch. Commit and push
(or pass `--push`) before starting if they need your latest commits. Uncommitted changes
stay upstairs.

## Layout

```
skill/ram-borrower/SKILL.md            the skill agents read
skill/ram-borrower/scripts/borrow.mjs  status / start / fetch / jobs / pair / config
downstairs/setup-lender.ps1            one-time lender setup
upstairs/install.ps1                   install the skill + pair
```

Config and the job log live in `~/.config/ram-borrower/`.
