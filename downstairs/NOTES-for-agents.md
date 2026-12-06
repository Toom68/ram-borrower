# Notes for agents: setup-lender.ps1 stderr handling

Context: this file was patched while running lender setup on a Windows 11 PC
(PowerShell 5.1, orca CLI 1.4.292). If you are an agent editing or debugging
`downstairs/setup-lender.ps1`, read this first.

## What changed and why

PowerShell 5.1 wraps every native-command stderr line in an `ErrorRecord`
(`FullyQualifiedErrorId: NativeCommandError`). Because the script sets
`$ErrorActionPreference = 'Stop'`, a single stderr line from any external tool
terminates the script — even when the stderr line is redirected to `$null`.

Two tools emit stderr on every run in this environment:

- `orca` 1.4.292 prints a benign crashpad line
  (`ERROR:...crashpad...CreateFile: The system cannot find the file specified`)
  to stderr on *every* invocation, including `--version` and `--json` calls.
- `gh auth status` writes "You are not logged into any GitHub hosts" to stderr
  when signed out (the script intends that case to warn and continue).

`try/catch` alone is NOT a fix: when the `NativeCommandError` throws, the
pipeline's captured stdout is discarded, so e.g. `OrcaJson` would return `$null`
and the script would wrongly decide Orca is down and try to start `orca serve`.

## The pattern now used

An `IgnoreErr` helper near the top of the script locally lowers
`$ErrorActionPreference` to `'Continue'`, runs a scriptblock, and restores it:

```powershell
IgnoreErr { & orca @a --json 2>$null | Out-String }
```

Under `'Continue'` the stderr `ErrorRecord`s are discarded by the redirection
instead of throwing, stdout still flows, and `$LASTEXITCODE` still reflects the
native command (it's a global, so callers can check it after `IgnoreErr`
returns). All six native-with-stderr call sites use it: `orca --version`,
`gh auth status` / `gh auth setup-git`, `orca skills install`, `OrcaJson`,
the probe.ps1 run, and the `orca @pairArgs` fallback.

If you add another call to an external tool, wrap it in `IgnoreErr` the same
way. Do not "simplify" it back to `try/catch` — see above.

## Version notes

- `orca pair` exists again in 1.4.292 ("Pair a phone or another Orca with the
  Orca already running here"). It did not exist in 1.4.233, where this script
  fails at the pairing step — update Orca, don't work around it.
- `repo add --kind folder` works in 1.4.292 even though `orca repo add --help`
  doesn't list `--kind`; the bundled `orca skills get orca-cli` guide documents
  it. In 1.4.233 the flag is rejected.
- The firewall step needs elevation; without admin it prints the
  `New-NetFirewallRule` command to run manually and continues.
