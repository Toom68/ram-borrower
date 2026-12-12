---
name: ram-borrower
description: >-
  Run more agents at once by using a second PC's RAM. Starts Orca worker agents on a paired
  "lender" PC (default name "downstairs") or on this PC, whichever has room. Before
  borrowing, it screenshots the lender twice and asks the user if someone is using it
  (gaming, working), and keeps checking while agents run there, freezing them and
  giving the RAM back if someone starts using it. It refuses or queues when both PCs are full, lets you watch lender
  workers live, and gets their results back here: the worker_done report comes to your Orca
  mailbox and code comes back as a pushed git branch. Use when the user says "borrow
  RAM", "run this downstairs", "offload this agent", "this PC is out of memory/RAM", "run
  more agents in parallel", "spread these tasks across both PCs", or asks how much room
  each PC has for agents. Works from any agent in any Orca workspace (devin, claude, codex,
  ...). Needs Node 18+, the orca CLI, and a lender PC paired with setup-lender.ps1.
---

# ram-borrower

Runs each task as a supervised Orca worker on whichever PC has room. By default it uses
the lender first, which keeps this interactive PC responsive (`config --prefer
remote|local|balance`). A PC's room is counted in agent slots, and the tightest of these
limits sets the number:
- **free RAM:** free memory minus a reserve, divided by the RAM a running agent uses;
- **free commit charge:** this PC only;
- **an optional agent cap.**

Per-agent cost is measured from the agents already running (75th percentile). Agents started
in the last 3 minutes are counted as already full size. Placement and the slot reservation
happen under one lock, so parallel starts cannot take the same last slot.

```text
node <skill-dir>/scripts/borrow.mjs <command> [options]
```

`<skill-dir>` is the folder this SKILL.md is in. Run commands from inside the git repo the
agent should work in (or pass `--path <repo>`).

## Commands

```text
borrow.mjs status                         # agent slots on both PCs, what limits them, where the next agent goes
borrow.mjs start --spec "<task>"          # or --spec-file <file|->; starts one worker
      [--where auto|remote|local]         # auto (default) follows config prefer (lender first)
      [--wait <minutes>]                  # when both PCs are full, queue until a slot frees
      [--force]                           # start even though the chosen PC is full (user asked)
      [--agent devin] [--model <id>] [--effort <lvl>]
      [--push]                            # push the current branch first so the lender sees it
      [--base <branch>] [--name <worktree>] [--top-level] [--keep-open] [--setup run|skip|inherit]
      [--dry-run]                         # show placement, warnings, the exact orca command and spec
      [--lender-ok]                       # the user said to borrow the lender even though it looks in use
borrow.mjs probe [--fresh]                # screenshot the lender twice, 10 s apart: is someone using it?
borrow.mjs peek [<job>] [--follow] [--open]  # a worker's output; --follow streams it, --open shows it in Orca
borrow.mjs diff [<job>] [--full]          # a worker's code changes so far, read live from its worktree
borrow.mjs release [<job>...]             # close a finished lender worker's session to free the lender's RAM

Notes:
- devin cannot take --model/--effort per job: Orca refuses launch-time model selection for
  devin, and neither its user config nor a project .devin/config.json overrides the boot model
  (all verified). The working pin is the DEVIN_MODEL env var, which devin inherits from the
  Orca server that launches it: run `setx DEVIN_MODEL swe-2-1-max` on the lender once and
  restart Orca there; every devin worker then boots with that model. Other agents (claude,
  codex, ...) do take --model per job.
- Placement also checks free disk on both PCs (the lender nearly died mid-build with zero
  bytes free). Floor: `borrow.mjs config --min-free-disk-gb 10`; probe results are cached for
  `--disk-cache-minutes` (default 5).
borrow.mjs pause [<job>...] / resume [<job>...]  # freeze / unfreeze lender agents by hand (the watcher does this itself)
borrow.mjs doctor                         # check the link: latency, live streaming, screenshot check
borrow.mjs fetch <branch> [--merge]       # bring a lender worker's pushed branch here
borrow.mjs jobs                           # recent starts and where they went
borrow.mjs pair "<orca://pair?...>" [--name downstairs] [--remote-dir <abs path on lender>]
borrow.mjs config [--prefer remote|local|balance] [--agent-gb auto|<n>] [--max-agents-local none|<n>]
      [--max-agents-remote none|<n>] [--min-free-gb 3] [--min-free-pct 15] [--remote-dir <path>] ...
```

If no PC has room, `start` exits 3 with `atCapacity: true`, and nothing is started.

## Lender check: don't borrow a PC someone is using

The lender is often idle, but someone may be gaming or working on it. Before the lender
gets work, `start` runs `probe` (or reuses one from the last 5 minutes), which:
- takes two screenshots 10 s apart and measures how much of the screen changed;
- reads how long ago the keyboard or mouse was used;
- checks whether a full-screen app is in front.

The verdict is `idle`, `active` or `unknown` (for example, a black screenshot from an
exclusive full-screen game). Anything but `idle` means no borrowing without the user's OK:
`--where remote` exits 4 with `lenderBusy: true`, and auto runs the work on this PC instead
(or reports `atCapacity` if this PC is full too).

Before the first lender `start` of a batch, **run `probe` yourself and look at both
screenshots** (open the image files it prints). You are the second check:
- If the verdict is `idle` but the screenshots show someone using the PC (a game, a video
  playing, a document being edited, a call), treat it as in use.
- When the lender is in use, tell the user what is on its screen, and borrow it only if
  they say yes (`start --lender-ok`).
- Never pass `--lender-ok` or `--no-probe` on your own.

The screenshots are of someone else's screen: describe them only as far as needed to decide.

## While agents run there: the watcher pauses them if the lender gets used

After the first lender `start`, a background watcher (`borrow.mjs watch`) keeps checking the
lender while it has running agents. It runs every 60 s and takes two screenshots 5 s apart,
plus the input and full-screen checks.
- **Someone starts using the PC:** it freezes those agents' processes and empties their
  RAM, so the person gets the memory back. It notes this on the calling workspace in Orca,
  marks it unread, and sends you a `ram-borrower: paused ...` status message.
- **The PC is idle again:** after 2 idle checks in a row it resumes the agents and sends
  `ram-borrower: resumed ...`.
- **Your own agents scrolling output** in a visible Orca window on the lender doesn't count
  as use, as long as nobody touched the keyboard or mouse.
- **Exemptions:** jobs started with `--lender-ok` are never paused. Neither is anything
  while the lender is unreachable.
- **End:** the watcher exits by itself when no lender jobs are left. Its log is
  `~/.config/ram-borrower/watch.log`.

When a paused/resumed message arrives, tell the user briefly. Then end your turn: a
paused worker is not failed, so don't restart or stop it. A request cut off by the pause
may fail once after resume; check with `peek`. `borrow.mjs resume <job>` resumes early,
but only when the user asks. `pause <job>` freezes a job by hand. `jobs` shows each job's
state (`started`, `paused`, `finished`, `released`).

## Watching workers live

Lender workers can be watched from here, as with local ones:
- `peek <job>`: shows the latest output, `--follow` streams it until the worker finishes,
  and `--open` brings its terminal up in this PC's Orca window (only when the user asks).
- `diff <job>`: shows the worker's commits and changed files so far, read straight from
  its worktree on the lender.

Code reaches this PC only when the worker pushes and you `fetch` its branch; the lender's
files are not synced here live.

## Workflow

1. `status` if you need to know how much room there is. For several tasks, you can skip
   it: each `start` picks a machine on its own and counts the agents just started. If the
   lender may be used, run `probe` and look at the screenshots first (see above).
2. One `start` per independent task. Make each spec self-contained: target, change,
   constraints, and what proves it is done. The lender worker cannot see this PC, its
   files, or this chat. To run several, start them all (in parallel if you can), then
   **end your turn**.
3. Read the start receipt's `warnings`. Unpushed commits or a local-only branch mean the
   lender works from older code. If that matters, run `start --push` instead. Uncommitted
   changes never leave this PC.
4. Orca wakes you with each worker's `worker_done` report, exactly as for any
   orchestration worker (see the `orchestration` skill for questions, escalations and
   follow-ups). Do not poll.
5. For a lender job, the report names a branch. Run `fetch <branch>` to get it here and
   review the diff. Merge only when the user wants it (`--merge`). Local jobs are already
   in this repo.
6. Then run `release <job>` for each finished lender job. Orca keeps a lender worker's
   session open after it reports, and it holds about 1.5 GB of the lender's RAM until
   released. Skip this only if the user wants to keep talking to that worker.
7. The report can also arrive as a "Rejected worker_done" message (seen with mismatched
   Orca versions on the two PCs). The body is still the worker's real report. Check
   `orca orchestration worker-show --dispatch <id>`: `succeeded` means the job finished.

If `start` fails, do not rerun it for the same task. Read `failedStage` in the printed
receipt and load the orchestration reference `references/recovery-and-cleanup.md`.

## Rules

- The lender clones the repo from `origin` and pushes results back to it, so the repo
  needs an `origin` the lender can reach (e.g. GitHub). The first lender job in a repo
  clones it into the configured `remoteDir` on the lender.
- `--where local` and `--where remote` override auto. Use `remote` when the user says to
  run something downstairs, and `local` when the user wants it on this PC.
- On `atCapacity`, tell the user both PCs are full. Offer three choices: wait (`start --wait <minutes>`),
  free memory with the `clean` skill, or `--force`. Never add `--force` or `--wait` yourself
  unless the user asked.
- A repo with no `origin` cannot go to the lender. Auto then uses this PC, and the reason says why.
- Address lender workers only by Dispatch ID (`orca orchestration send --to dispatch:<id>`).
  Never use their terminal handles. A finished lender worker refuses `send`, so start new
  work for it with another `start`.
- Default agent is `devin`. Use `--agent` when the user names another agent; it must be
  installed and logged in on the lender too.

## Setup (once)

On the lender PC: `powershell -ExecutionPolicy Bypass -File downstairs\setup-lender.ps1`
from the ram-borrower repo. It checks Orca, devin, git and gh, opens the firewall for the
LAN, sets up the `ram-lender` folder with `probe.ps1`, and prints the pairing command. On
this PC: `upstairs\install.ps1 -PairingCode "<code>" -RemoteDir "<path>" -LenderDir
"<path>"`, which pairs and then runs `doctor`. Config lives in
`~/.config/ram-borrower/config.json`; screenshots go in `~/.config/ram-borrower/probe/`,
which keeps the last 10 pairs.
