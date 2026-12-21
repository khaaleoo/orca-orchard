# Changelog

## 0.1.1

- Worktrees with initialized submodules can now be cleaned. Git refuses them without `--force`,
  so they were suggested but then always kept. Orchard now checks every submodule first (commits
  on any local branch that no remote has, stashes, and precious ignored files). It keeps the
  worktree if any of these exist. Otherwise it removes it with a single `--force`, which still
  refuses a locked worktree.

## 0.1.0

First release.

- One sidebar panel that lists Orca workspaces, external worktrees, agent scratch worktrees,
  missing-folder registrations and stray folders, with size, last activity and Git state.
- Safety rules that keep anything with uncommitted or untracked changes, unpushed commits,
  ignored files that are not build output (such as `.env`), a lock, a running process, or a
  working agent. If the process list or Git state cannot be read, the item is kept as well.
- Each item is checked again right before removal. Orca workspaces are removed by Orca.
  Worktrees are removed with `git worktree remove`, never forced. Stray folders go to the Trash.
- Disk alert: the status bar shows how full the disk is. A desktop notification fires when it
  passes a threshold (80% by default, `0` turns it off), with a daily reminder and another when it
  gets 5 points fuller.
