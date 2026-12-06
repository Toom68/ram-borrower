---
name: ram-borrower
description: >-
  Run more agents at once by using a second PC's RAM. Starts Orca worker agents on this PC
  while it has room, then on a paired "lender" PC (default name "downstairs") once this
  one is full, and gets their results back here: the worker_done report comes to your Orca
  mailbox and code comes back as a pushed git branch. Use when the user says "borrow
  RAM", "run this downstairs", "offload this agent", "this PC is out of memory/RAM", "run
  more agents in parallel", "spread these tasks across both PCs", or asks how much room
  each PC has for agents. Works from any agent in any Orca workspace (devin, claude, codex,
  ...). Needs Node 18+, the orca CLI, and a lender PC paired with setup-lender.ps1.
---

# ram-borrower

Runs each task as a supervised Orca worker on whichever PC has room. Fills this PC first,
then sends the rest to the lender PC. Placement uses the free RAM Orca reports for each
machine, minus about 2 GB for each agent started in the last 3 minutes (those have not
reached full size yet), minus a reserve that is always kept free.

```text
node <skill-dir>/scripts/borrow.mjs <command> [options]
```

`<skill-dir>` is the folder this SKILL.md is in. Run commands from inside the git repo the
agent should work in (or pass `--path <repo>`).

## Commands

```text
borrow.mjs status                         # agent slots + free RAM on both PCs, where the next agent goes
borrow.mjs start --spec "<task>"          # or --spec-file <file|->; starts one worker
      [--where auto|remote|local]         # auto (default) fills this PC, then the lender
      [--agent devin] [--model <id>] [--effort <lvl>]
      [--push]                            # push the current branch first so the lender sees it
      [--base <branch>] [--name <worktree>] [--top-level] [--keep-open] [--setup run|skip|inherit]
      [--dry-run]                         # show placement, warnings, the exact orca command and spec
borrow.mjs fetch <branch> [--merge]       # bring a lender worker's pushed branch here
borrow.mjs jobs                           # recent starts and where they went
borrow.mjs pair "<orca://pair?...>" [--name downstairs] [--remote-dir <abs path on lender>]
borrow.mjs config [--agent-gb 2] [--min-free-gb 3] [--min-free-pct 15] [--remote-dir <path>] ...
```

## Workflow

1. `status` if you need to know how much room there is. For several tasks, you can skip
   it: each `start` picks a machine on its own and counts the agents just started.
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

If `start` fails, do not rerun it for the same task. Read `failedStage` in the printed
receipt and load the orchestration reference `references/recovery-and-cleanup.md`.

## Rules

- The lender clones the repo from `origin` and pushes results back to it, so the repo
  needs an `origin` the lender can reach (e.g. GitHub). The first lender job in a repo
  clones it into the configured `remoteDir` on the lender.
- `--where local` and `--where remote` override auto. Use `remote` when the user says to
  run something downstairs, and `local` when the user wants it on this PC.
- When `status` says both PCs are full, tell the user before starting more. Offer to wait,
  or to free memory with the `clean` skill.
- Address lender workers only by Dispatch ID (`orca orchestration send --to dispatch:<id>`).
  Never use their terminal handles. A finished lender worker refuses `send`, so start new
  work for it with another `start`.
- Default agent is `devin`. Use `--agent` when the user names another agent; it must be
  installed and logged in on the lender too.

## Setup (once)

On the lender PC: `powershell -ExecutionPolicy Bypass -File downstairs\setup-lender.ps1`
from the ram-borrower repo. It checks Orca, devin, git and gh, opens the firewall for the
LAN, and prints the pairing command. On this PC: `upstairs\install.ps1 -PairingCode
"<code>" -RemoteDir "<path>"`, or `borrow.mjs pair` directly. Config lives in
`~/.config/ram-borrower/config.json`.
