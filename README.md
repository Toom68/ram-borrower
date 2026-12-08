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

## Lender check: is someone using the downstairs PC?

Before an agent goes downstairs, the skill runs `downstairs/probe.ps1` on that PC through
an Orca terminal (`borrow.mjs probe`). The probe:
- takes two screenshots 10 s apart;
- measures how much of the screen changed;
- reads how long since the last keyboard or mouse input;
- checks whether a full-screen app is in front.

It sends small JPEGs of both screenshots back up, and the calling agent looks at them as
well.

| What it sees | What happens |
|---|---|
| Screen unchanged, no recent input, nothing full screen (or PC locked) | borrow it |
| Screen changed, recent input, or a full-screen app | ask you first; auto runs the agent upstairs meanwhile |
| Black screenshot (exclusive full-screen games can't be captured) | ask you first |

A result is reused for 5 minutes, so a batch of starts takes one pair of screenshots. You
give permission with `start --lender-ok`. Screenshots stay on the upstairs PC in
`~/.config/ram-borrower/probe/`, which keeps the last 10 pairs.

### While agents are running downstairs

`start` also launches a background watcher that keeps checking downstairs every minute
while agents run there, using two screenshots 5 s apart plus input and full-screen checks.

| What it sees | What happens |
|---|---|
| Someone starts using the PC | the downstairs agents are frozen (suspended) and their RAM is emptied out, so the game or app gets it back; you get a note and an unread mark on the calling workspace |
| Idle for 2 checks in a row | the agents resume where they were |
| Only the agents' own output scrolling in a downstairs Orca window, nobody touching input | ignored |

- **No lost work:** a request that was in flight when an agent froze may fail once after
  resume; the agent carries on.
- **Exemptions:** jobs you started with `--lender-ok` are never paused.
- **End:** the watcher exits when no downstairs jobs are left. Its log is
  `~/.config/ram-borrower/watch.log`.
- **Manual control:** `borrow.mjs pause` / `resume <job>`. Turn the watcher off with
  `config --watch off`; change the interval with `config --watch-every <s>`.

## Watching lender workers live

- Lender workers are normal Orca workers whose Run lives upstairs. Their `worker_done`
  report wakes the calling agent here, and `orca orchestration worker-read` streams their
  output over the paired connection.
- `borrow.mjs peek <job> --follow` shows the output live, and `peek <job> --open` brings
  the worker's terminal up in this PC's Orca window.
- `borrow.mjs diff <job>` shows a worker's commits and changed files so far, read from its
  worktree downstairs.
- `borrow.mjs release <job>` closes a finished lender worker's session. Orca keeps it open
  after it reports, and it holds RAM downstairs until released.
- Code arrives upstairs when the worker pushes and you `fetch` the branch. There is no
  live file sync.
- `borrow.mjs doctor` checks the link: round-trip time, whether a remote terminal's output
  streams live (12 lines printed over 6 s should show up in several reads, not one burst),
  and the screenshot check.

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
- creates `~\orca\ram-lender` with `probe.ps1` and adds it to Orca as a folder workspace,
  then takes a test screenshot
- prints a pairing command for the upstairs PC

Screenshots need Orca running in your logged-in desktop session: the Orca app, or
`-Autostart`, which starts at logon. Orca running as a Windows service can't see the
screen.

The pairing link gives control of that PC's Orca, so copy it straight across. Don't
commit or share it.

### 2. Upstairs (the borrower)

```powershell
git clone https://github.com/Toom68/ram-borrower
cd ram-borrower
powershell -ExecutionPolicy Bypass -File upstairs\install.ps1 -PairingCode "orca://pair?..." -RemoteDir "C:\Users\<you>\orca\projects" -LenderDir "C:\Users\<you>\orca\ram-lender"
```

This copies the skill into `~/.agents/skills` and `~/.claude/skills` (so devin, claude,
codex and other agents in Orca can use it), saves the lender as Orca environment
`downstairs`, shows `status`, and runs `doctor` to check the link.

## Use

Ask any agent in Orca, e.g. *"borrow RAM and run these three tasks in parallel"* or *"run
this downstairs"*. You can also call the script directly:

```text
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs status
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs start --spec "Add tests for the parser" [--where remote] [--push]
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs probe
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs peek --follow
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs diff
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs fetch <branch-from-report>
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs jobs
node ~/.agents/skills/ram-borrower/scripts/borrow.mjs doctor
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
skill/ram-borrower/scripts/borrow.mjs  status / start / probe / peek / diff / doctor / fetch / jobs / pair / config
downstairs/setup-lender.ps1            one-time lender setup
downstairs/NOTES-for-agents.md         why the script wraps native calls in IgnoreErr (PS 5.1 stderr)
downstairs/probe.ps1                   two screenshots + input/full-screen check, run on the lender
upstairs/install.ps1                   install the skill + pair
```

Config and the job log live in `~/.config/ram-borrower/`.
