// What Git knows about repositories and their worktrees. Worker only.
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { exists, git, mtimeMs, readText, realPath } from './exec'
import { isRebuildable } from './model'

export type WorktreeEntry = {
  /** Real path (symlinks resolved, NFC), or the resolved path when the folder is gone. */
  path: string
  head: string | null
  /** Short branch name, or null when detached. */
  branch: string | null
  locked: boolean
  prunable: boolean
  bare: boolean
}

/**
 * Parses `git worktree list --porcelain -z`: NUL ends each line and an empty line ends each
 * entry, so paths may hold any character, newlines included. The first entry is the main checkout.
 */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | null = null
  for (const line of output.split('\0')) {
    if (line === '') {
      if (current) {
        entries.push(current)
      }
      current = null
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current) {
        entries.push(current)
      }
      current = { path: line.slice('worktree '.length), head: null, branch: null, locked: false, prunable: false, bare: false }
    } else if (!current) {
      continue
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice(5)
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, '')
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true
    } else if (line === 'bare') {
      current.bare = true
    }
  }
  if (current) {
    entries.push(current)
  }
  return entries
}

export async function listWorktrees(repo: string): Promise<WorktreeEntry[] | null> {
  const result = await git(repo, ['worktree', 'list', '--porcelain', '-z'])
  if (result.code !== 0) {
    return null
  }
  const entries = parseWorktreeList(result.stdout)
  for (const entry of entries) {
    entry.path = await realPath(entry.path)
  }
  return entries
}

/** The admin folder a `.git` file points at (`gitdir: …`), or null when there is no such file. */
export async function gitdirOfLink(folder: string): Promise<string | null> {
  const text = await readText(join(folder, '.git'))
  const match = text?.match(/^gitdir:\s*(.+?)\s*$/m)
  if (!match?.[1]) {
    return null
  }
  return isAbsolute(match[1]) ? match[1] : resolve(folder, match[1])
}

export type LinkTarget =
  /** A linked worktree of `repo` (its admin folder has a `commondir`). */
  | { kind: 'worktree'; repo: string }
  /** A repository whose Git folder lives elsewhere (`git clone --separate-git-dir`): a main checkout. */
  | { kind: 'repository' }
  /** The Git folder it points at is gone. */
  | { kind: 'broken' }

/** What the `.git` file of a folder points at. */
export async function linkTarget(gitdir: string): Promise<LinkTarget> {
  if (!(await exists(gitdir))) {
    return { kind: 'broken' }
  }
  const common = (await readText(join(gitdir, 'commondir')))?.trim()
  if (!common) {
    // Only linked worktrees have a commondir; anything else is a repository's own Git folder.
    return { kind: 'repository' }
  }
  const commonDir = resolve(gitdir, common)
  if (!(await exists(commonDir))) {
    return { kind: 'broken' }
  }
  // `<repo>/.git` belongs to a normal checkout; any other common dir is a bare repository.
  const repo = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir
  return { kind: 'worktree', repo: await realPath(repo) }
}

const baseRefCache = new Map<string, Promise<string | null>>()

/** The branch "merged" is measured against: origin/HEAD, else the first of the usual names. */
export function baseRefOf(repo: string): Promise<string | null> {
  let cached = baseRefCache.get(repo)
  if (!cached) {
    cached = (async () => {
      const head = await git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'])
      if (head.code === 0 && head.stdout.trim()) {
        return head.stdout.trim()
      }
      for (const candidate of ['origin/main', 'origin/master', 'origin/develop', 'main', 'master']) {
        const found = await git(repo, ['rev-parse', '--verify', '-q', `${candidate}^{commit}`])
        if (found.code === 0) {
          return candidate
        }
      }
      return null
    })()
    baseRefCache.set(repo, cached)
  }
  return cached
}

export function clearBaseRefCache(): void {
  baseRefCache.clear()
}

export type CheckoutFacts = {
  dirtyFiles: number | null
  unpushed: number | null
  merged: boolean | null
  baseRef: string | null
  lastCommitAt: number | null
  indexChangedAt: number | null
  preciousIgnored: string[] | null
  /** Initialized submodules, nested ones included. */
  submodules: number
  /** Work inside submodules that removing the worktree would lose; null when Git could not tell. */
  submoduleWork: string[] | null
}

/**
 * Initialized submodules of a worktree and anything in them that removal would lose. Their
 * repositories live in the worktree's admin folder, so they go with it: commits on any local branch
 * that no remote has, stashes, and ignored files that are not build output. Changed or untracked
 * files already show in the worktree's own status (--ignore-submodules=none).
 */
export async function submoduleFacts(path: string): Promise<{ submodules: number; submoduleWork: string[] | null }> {
  const status = await git(path, ['submodule', 'status', '--recursive'])
  if (status.code !== 0) {
    // No .gitmodules: Git answers 0 with no output, so a failure here is a real one.
    return { submodules: 0, submoduleWork: null }
  }
  // Each line: a state character ('-' not initialized), the commit, the path, then (describe).
  const paths = status.stdout
    .split('\n')
    .filter((line) => line.length > 0 && !line.startsWith('-'))
    .map((line) => line.slice(1).trim().split(' ').slice(1).join(' ').replace(/ \([^)]*\)$/, ''))
    .filter(Boolean)
  const work: string[] = []
  for (const sub of paths) {
    const dir = join(path, sub)
    const [unpushed, stash, ignored] = await Promise.all([
      git(dir, ['rev-list', '--count', 'HEAD', '--branches', '--not', '--remotes']),
      git(dir, ['stash', 'list']),
      git(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z'])
    ])
    if (unpushed.code !== 0 || stash.code !== 0 || ignored.code !== 0) {
      return { submodules: paths.length, submoduleWork: null }
    }
    const count = Number.parseInt(unpushed.stdout.trim(), 10)
    if (count > 0) {
      work.push(`${sub}: ${count} unpushed`)
    }
    if (stash.stdout.trim()) {
      work.push(`${sub}: stash`)
    }
    const precious = ignored.stdout.split('\0').filter(Boolean).filter((entry) => !isRebuildable(entry))
    if (precious.length > 0) {
      work.push(`${sub}: ignored ${precious.slice(0, 2).join(', ')}`)
    }
  }
  return { submodules: paths.length, submoduleWork: work }
}

/** Git state of one existing worktree folder. */
export async function checkoutFacts(path: string, repo: string): Promise<CheckoutFacts> {
  const [status, ignored, unpushed, lastCommit, baseRef, gitdir, subs] = await Promise.all([
    // Explicit flags: a user's status.showUntrackedFiles=no or submodule settings must not hide
    // files that git worktree remove would then delete.
    git(path, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']),
    git(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z']),
    git(path, ['rev-list', '--count', 'HEAD', '--not', '--remotes']),
    git(path, ['log', '-1', '--format=%ct']),
    baseRefOf(repo),
    gitdirOfLink(path),
    submoduleFacts(path)
  ])
  let merged: boolean | null = null
  if (baseRef) {
    const ancestor = await git(path, ['merge-base', '--is-ancestor', 'HEAD', baseRef])
    merged = ancestor.code === 0 ? true : ancestor.code === 1 ? false : null
  }
  const seconds = Number.parseInt(lastCommit.stdout.trim(), 10)
  return {
    dirtyFiles: status.code === 0 ? status.stdout.split('\n').filter(Boolean).length : null,
    unpushed: unpushed.code === 0 ? Number.parseInt(unpushed.stdout.trim(), 10) : null,
    merged,
    baseRef,
    lastCommitAt: Number.isFinite(seconds) ? seconds * 1000 : null,
    indexChangedAt: gitdir ? await mtimeMs(join(gitdir, 'index')) : null,
    preciousIgnored:
      ignored.code === 0
        ? ignored.stdout
            .split('\0')
            .filter(Boolean)
            .filter((entry) => !isRebuildable(entry))
            .slice(0, 50)
        : null,
    ...subs
  }
}

/** Matches the scratch worktrees coding agents create for themselves. */
export function isAgentScratchPath(path: string): boolean {
  return /\/\.claude\/worktrees\/[^/]+$/.test(path) || /\/\.gsd-workspaces\/[^/]+$/.test(path) || /\/\.codex\/worktrees\/[^/]+$/.test(path)
}
