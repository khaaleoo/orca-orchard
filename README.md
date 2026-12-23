<p align="center">
  <img src="assets/icon.png" width="96" height="96" alt="Orchard icon">
</p>

<h1 align="center">Orchard</h1>

<p align="center">
  <b>Find and clean Git worktrees: the ones <a href="https://github.com/stablyai/orca">Orca</a> made, and the ones it never saw.</b>
</p>

<p align="center">
  <img alt="Orca plugin" src="https://img.shields.io/badge/Orca-plugin-2ea043">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="No network, no telemetry" src="https://img.shields.io/badge/network-none-lightgrey">
</p>

![Orchard](assets/cover.png)

Parallel coding agents leave a lot behind: Orca workspaces nobody reopened, checkouts made with
`git worktree add` or by scripts, `.claude/worktrees/agent-*` scratch copies, registrations whose
folder is long gone, and folders nothing registers anymore. Each can carry its own
`node_modules` and build output, and together they fill a disk.

Orchard lists them all in one sidebar panel with their size, last activity and Git state,
suggests what is safe to remove, and removes what you pick — keeping anything that could lose work. It
also watches the disk and tells you when it passes 80% full, before a build fails for lack of space. If you
use Docker, a second tab shows what it holds and cleans its build cache and unused images.

## Install

Once listed in Orca's community catalog: **Settings → Plugins**, search for **Orchard**, then
**Install**. Or install straight from this repository:

```sh
orca plugin install khaaleoo/orca-orchard
```

Orchard needs Orca **1.4.259** or newer. It runs as a full-access (`trusted-worker`) plugin
because it runs `git`, `du`, `lsof`, `docker` (if installed) and the Trash command on your machine; Orca shows the access it asks for before
you approve it:

| Capability | Why |
| --- | --- |
| `workspace:read` | Know which worktrees are Orca workspaces, and whether an agent is working in one |
| `storage:own` | Keep the last scan, the last Docker reading and the last clean reports |
| `settings:own` | Read Orchard's own settings |
| `notifications:show` | Tell you when the disk passes the alert threshold |

## Use

1. Open the **Orchard** panel in Orca's right sidebar. It scans on open (about a minute for a
   hundred worktrees; most of it is measuring disk use).
2. Review the **Suggested** list, or switch the filter to see everything, one kind, or what is kept.
   Double-click a row for its path, repository, branch and why it is safe or kept.
3. Press **Select suggested** (or pick rows yourself), then **Clean**, read the confirmation, and
   press **Clean now**. The panel reports what was removed and how much space came back.
4. With Docker installed, open the **Docker** tab, tick what to free, and press **Clean Docker**.

## Clean safe items

The button under the disk bar cleans both tabs at once, after one confirmation. Nobody looks at
each row there, so its rules are stricter than the **Suggested** list. It takes only:

- suggested worktrees and empty stray folders that nobody touched for the idle days (at least one
  day), **even when merged**: a worktree just made from `main` already counts as merged;
- registrations of missing folders, unless the folder was on a removable or network volume, which may
  only be unplugged, or had no branch;
- Docker's build cache.

It never takes Docker images, volumes, the dependencies of worktrees that stay, or a worktree with ignored files such as `.env`, even if you
turned that rule off. Everything is checked again right before removal, including whether it was
used since the scan. What it costs you: a removed worktree must be created and installed again if
you want it back (its branch stays unless you chose to delete merged branches), and the next Docker
builds are slower.

## Dependencies and build output

A worktree Orchard keeps, because it holds unfinished work, can still carry gigabytes of
`node_modules` and build output. Open **Dependencies and build output** at the bottom of the
Worktrees tab to delete only those folders. The code stays, uncommitted and unpushed work included.
Reinstall and rebuild before using the worktree again: the folders are deleted, not moved to the Trash.

Only worktrees idle for the idle days start ticked. Before deleting, Orchard lists every folder.

**What it deletes:** folders that Git ignores, that hold no tracked file, and whose name is on the list
Orchard already treats as build output (`node_modules`, `dist`, `build`, `.next`, `target`, `.venv`,
`coverage` and similar). At most 100 folders per worktree at a time.

**What it never deletes:** `.env` and any other ignored file, `tmp`, `logs` and `.husky/_` (no install
brings the old content back, or its loss goes unnoticed), a symlinked folder or anything behind one, a
folder holding a Git checkout, build output holding an `.env`, and a repository's main checkout.

**When it skips a worktree:** it is locked, a process runs inside, an agent works or waits there, or
the process list cannot be read. All of this is checked again right before deleting.

**How much it frees** depends on the package manager. Measured on APFS with the same packages:

| | Size (`du`) | Free space gained |
| --- | --- | --- |
| npm | 616 MB | 633 MB |
| pnpm | 593 MB | 17 MB |
| bun | 597 MB | 18 MB |

pnpm and bun share files with their own store (uv does so by default too), so Orchard shows
"little" for them. Afterwards it reports the change in free disk space, which other programs
writing at the same time also move.

## Disk alert

Orchard shows how full your disk is in Orca's status bar (**Disk 82%**), yellow from the alert
threshold and red 10 points above it. Press it to open the right sidebar, where the Orchard panel
lives. When the disk passes the threshold (80% by default), Orchard sends a desktop notification
that says how much is free and how much Orchard can clean, Docker included.

It checks the disks holding your home folder and the worktree roots every 5 minutes, after each
new Orca workspace, and after a clean. It alerts once when the disk crosses the threshold, again
if it gets 5 points fuller or a day later, and stays quiet once the disk drops 2 points below.
Set **Disk alert threshold** to `0` to turn alerts off. "Full" counts everything not available to
you, so on macOS it includes the other volumes sharing the disk, as Finder does.

## Docker

The Docker tab appears when the `docker` CLI is installed, and works with any Docker on this
machine (Docker Desktop, OrbStack, Colima, Docker Engine).

| | What Orchard does |
| --- | --- |
| **Build cache** | `docker builder prune`. Ticked at first: the next build makes it again, only slower |
| **Unused images** | `docker image prune --all` for images no container uses. Not ticked at first: you pull or build them again, and one you built here and never pushed exists nowhere else |
| **Volumes** | Shown with their size, never deleted. They often hold databases, and there is no Trash for them |

- Docker skips whatever a container (running or stopped) or a running build uses at that moment.
- Images built or pulled in the last 24 hours stay, in case a build is about to start a container.
  Docker's classic image store only knows the build date, so there an old image pulled today can go.
- If the current Docker context points at another machine, Orchard neither reads nor cleans it. If
  the context changed since you looked, the clean is refused.
- Orchard never starts Docker. Sizes are estimates, since images and cache share layers.
- Docker Desktop keeps its data in one disk image, so your disk may show the freed space only after
  a while or after Docker Desktop restarts.

## What it finds

| Kind | What it is | How Orchard removes it |
| --- | --- | --- |
| **Orca** | A workspace in Orca's sidebar | Asks Orca to remove it (`orca worktree rm --run-hooks`), exactly like Delete in the sidebar: archive hook, terminals and sidebar state included |
| **External** | A worktree of any of your repositories that Orca does not manage | `git worktree remove`; `--force` only for a worktree with submodules, which Git refuses otherwise, after the checks below |
| **Agent scratch** | A worktree an agent made for itself (`.claude/worktrees/*`, `.codex/worktrees/*`, `.gsd-workspaces/*`) | Same as External |
| **Missing folder** | Git still registers it, but the folder is gone | Removes that one registration, never a repo-wide `git worktree prune` |
| **Stray folder** | A folder in a worktree root that no repository registers | Moved to the **Trash**, so it can be restored |

**Where it looks:** every Git project in Orca, every repository a folder in Orca's worktree
roots points at, and any repositories and folders you add in settings. Stray folders are only
looked for in Orca's worktree roots (the `<root>/<project>/<name>` folders it uses) and the
folders you add.

Orca's worktree roots are only used when the layout is certain: the workspace sits outside its
repository, in a folder named after its project. A flat or custom layout is still covered through
the repositories, but its folders are not searched for strays; add the folder in settings if you
want that.

**Where it never looks or touches:** your home folder itself, any path shallower than three
levels, a repository's main checkout (including clones made with `--separate-git-dir`), any
folder that holds a Git checkout further down, and symlinks. Paths are compared after resolving
symlinks, so a symlinked root never lists the same folder twice.

## Safety model

An item is **kept** — its row cannot even be selected — when any of these hold:

- uncommitted or untracked changes (checked with `--untracked-files=all`, whatever your
  `status.showUntrackedFiles` says);
- Git-ignored files that are not build output, such as `.env` or local settings, which
  `git worktree remove` would delete without asking (`node_modules`, `dist`, `build`, caches and
  similar never count; turn this off with **Keep worktrees with ignored files**);
- commits that no remote branch has, unless the base branch already contains them;
- work inside a submodule that removal would lose: commits on any local branch that no remote
  has, a stash, or precious ignored files (submodule repositories live inside the worktree's Git
  folder, so they go with it);
- a locked worktree;
- a process whose working directory is inside it (an open shell, a dev server), or the process
  list could not be read at all;
- an agent that Orca reports as working or waiting for permission;
- Git cannot answer for it.

If Orca returns only part of its workspace list (it caps very long lists), worktrees of Orca's
projects that it did not return are left out, since one of them might be an Orca workspace.

A safe item is **suggested** when it is merged into its base branch (`origin/HEAD`, else
`origin/main`, `origin/master`, …), has been idle longer than the threshold (7 days by default),
or is a missing-folder registration. Only *empty* stray folders are suggested; other strays can
be picked by hand and go to the Trash.

Right before removing, **every item is checked again** (Git state, ignored files, locks, running
processes, and whether Orca's agent started working), so a worktree someone started using after
the scan stays, and an empty folder that gained files stays. Git's and Orca's own refusals are the last line of defence. Local branches stay
unless you turn on **Delete merged local branches**, which only uses `git branch -d` (and Orca's
`--delete-branch`), so an unmerged branch is never deleted.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Idle days before suggesting | `7` | A safe worktree untouched this long is suggested |
| Disk alert threshold (%) | `80` | Notify when a watched disk is this full; `0` turns alerts off |
| Extra folders to search | — | One per line, such as `~/worktrees` |
| Extra repositories | — | Repositories outside Orca whose worktrees should be listed |
| Include Orca workspaces | on | Turn off to manage only worktrees outside Orca |
| Keep worktrees with ignored files | on | Keeps worktrees holding `.env` and other ignored files that are not build output |
| Delete merged local branches | off | Uses `git branch -d`; an unmerged branch is never deleted |

## Limits

- Only this machine is scanned. Workspaces on SSH, WSL or paired Orca servers are left out.
- Moving stray folders to the Trash is supported on macOS (`/usr/bin/trash`, included in recent macOS)
  and Linux (`gio trash`). On Windows stray folders are kept; worktrees still work.
- The disk is only watched while Orca is open, on this machine's disks.
- Running processes are found with `lsof`. Without it, every worktree and stray folder is kept.
- An Orca workspace with an open terminal is kept, as Orca's own cleanup does; close its
  terminals first.
- "Merged" means HEAD is contained in the base branch. A squash-merged branch shows as pushed,
  not merged, and is suggested once it has been idle long enough.

## Privacy

Orchard makes no network requests and collects nothing. Everything it learns stays in the
plugin's own Orca storage on your machine.

## Develop

```sh
git clone https://github.com/khaaleoo/orca-orchard && cd orca-orchard
npm install            # typings for tsc only; the plugin has no runtime dependencies
orca plugin dev load . # then approve the fingerprint it prints
npm run typecheck
npm test               # orca plugin test: rules, scan, clean, safety, worker and panel tests
npm run check          # orca plugin check
```

The scan and clean tests build throwaway repositories with every kind of item under a temp
folder and run the real Git commands against them; `safety.test.ts` sets up each known way to
lose work (hidden untracked files, an ignored `.env`, nested checkouts, symlinked roots, locks and
changes after the scan) and checks that Orchard keeps the folder. `src/` holds everything:

| File | Role |
| --- | --- |
| `model.ts` | Item types and the safety rules (pure, shared by panel and worker) |
| `scan.ts`, `git-facts.ts` | Finding repositories, worktrees and strays, and reading their Git state |
| `clean.ts` | Re-checking and removing each item the right way for its kind |
| `deps.ts` | Finding and deleting dependency and build folders while the worktree stays |
| `docker.ts` | Reading Docker's disk use and pruning cache and images |
| `worker.ts` | Background scan and clean jobs behind the panel's requests, and the disk watch |
| `panel.tsx` | The sidebar panel |

Issues and pull requests are welcome. For a possible data-loss bug, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Orchard is a community plugin, not made or endorsed by Stably.
