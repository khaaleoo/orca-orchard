# Changelog

## Unreleased

- **Dependencies and build output**: a new section in the Worktrees tab deletes `node_modules`,
  `dist` and similar folders and keeps the worktree, its uncommitted and unpushed work included.
  It shows what each worktree would free, starts with only idle worktrees ticked, lists every folder
  before deleting, and reports the change in free disk space afterwards.
- It says when deleting frees little: pnpm, bun and uv share files with their own store.
- It is not part of **Clean safe items**.

## 0.2.0

- New Docker tab: shows build cache, images no container uses, and volumes, and cleans the first two
  with Docker's own prune commands. Images built or pulled in the last 24 hours stay. Volumes are
  only shown, never deleted. A Docker context on another machine is left alone, and Orchard never
  starts Docker.
- **Clean safe items**: one button for both tabs. It takes worktree items nobody touched for the idle
  days (merged or not) and Docker's build cache, after one confirmation. It never takes images,
  volumes, a worktree with ignored files such as `.env`, or a missing folder that may sit on an
  unplugged disk, and it checks again right before removing that nothing was used since the scan.
- The disk alert also says how much Docker can give back.
- New layout: the disk and how much can be cleaned come first, each tab shows its own share (the panel
  opens on the larger one), and the filter shows the count and size of each kind instead of a row of badges.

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
