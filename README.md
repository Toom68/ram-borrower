# ram-borrower

Run more agents at once by borrowing a second PC's RAM. An Orca skill starts agents on this
PC while it has room. Once this PC is full, it starts them on another PC on the LAN and
brings their results back up.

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

For each machine, `orca diagnostics memory` reports free RAM. The skill turns that into
**agent slots**:

```
slots = (free RAM − 2 GB × agents started in the last 3 min − reserve) / 2 GB
reserve = max(3 GB, 15% of total RAM)
```

`start` uses this PC while it has a slot, then the lender. Agents started a moment ago are
counted before their RAM shows up, so firing off several tasks at once spreads them
correctly. Every number can be changed with `borrow.mjs config`.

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
this PC       0 more agent(s)   2.6 / 15.9 GB free (16%), Orca + agents using 4.7 GB
downstairs    9 more agent(s)   26.0 / 31.9 GB free (81%), Orca + agents using 1.2 GB

next agent goes to: downstairs. this PC is full (0 slot(s), 2.6 GB free); downstairs has 9 slot(s), 26.0 GB free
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
