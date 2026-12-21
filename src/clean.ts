// Removes what the person picked, one item at a time, after checking each one again. Worker only.
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { countInside, entryCount, exists, git, isDirectory, processWorkingDirectories, readText, realPath, run, type RunResult } from './exec'
import { checkoutFacts, gitdirOfLink, linkTarget, listWorktrees } from './git-facts'
import { BLOCKER_LABELS, classify, DEFAULT_RULES, type CleanOutcome, type Item, type Rules } from './model'
import { isSafeTarget } from './scan'

export type CleanOptions = {
  deleteMergedBranches: boolean
  rules?: Rules
  /** Runs the orca CLI; replaced in tests. */
  orcaCli?: (args: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>
  /** Moves a folder to the OS trash; replaced in tests. */
  trash?: (path: string) => Promise<{ code: number; stderr: string }>
  /** Asks Orca again whether an agent is working in a workspace; replaced in tests. */
  agentActive?: (orcaId: string) => Promise<boolean>
  /** Working directories of running processes, or null when unknown; replaced in tests. */
  processes?: () => Promise<string[] | null>
  onProgress?: (message: string, done: number, total: number) => void
}

const ORCA_CLI_CANDIDATES = ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca']

async function defaultOrcaCli(args: readonly string[]) {
  let last: RunResult = { code: -1, stdout: '', stderr: 'orca CLI not found', spawnFailed: true }
  for (const candidate of ORCA_CLI_CANDIDATES) {
    last = await run(candidate, args, { timeoutMs: 120_000 })
    // Only a CLI that could not start is worth another try; a timeout may already have removed it.
    if (!last.spawnFailed) {
      return last
    }
  }
  return last
}

async function defaultTrash(path: string) {
  if (process.platform === 'darwin') {
    return run('/usr/bin/trash', [path], { timeoutMs: 120_000 })
  }
  if (process.platform === 'linux') {
    return run('gio', ['trash', path], { timeoutMs: 120_000 })
  }
  return { code: -1, stdout: '', stderr: 'Moving to the trash is only supported on macOS and Linux.' }
}

/** Checks one item again right before removal; returns why it must stay, or null. */
export async function recheck(item: Item, options: CleanOptions): Promise<string | null> {
  if (!isSafeTarget(item.path)) {
    return 'path is too broad to remove'
  }
  if (item.kind === 'prunable') {
    if (await exists(item.path)) {
      return 'its folder exists again'
    }
    const entry = item.repo ? (await listWorktrees(item.repo))?.find((candidate) => candidate.path === item.path) : undefined
    if (!entry) {
      return 'its repository no longer lists it'
    }
    return entry.locked ? BLOCKER_LABELS.locked : null
  }
  const cwdList = await (options.processes ?? processWorkingDirectories)()
  const running = countInside(item.path, cwdList)
  if (running < 0) {
    return BLOCKER_LABELS['process-unknown']
  }
  if (item.kind === 'stray') {
    if (await isDirectory(join(item.path, '.git'))) {
      return 'it is a Git repository'
    }
    const gitdir = await gitdirOfLink(item.path)
    if (gitdir) {
      const target = await linkTarget(gitdir)
      if (target.kind === 'repository') {
        return 'it is a Git repository'
      }
      if (target.kind === 'worktree' && (await listWorktrees(target.repo))?.some((entry) => entry.path === item.path)) {
        return 'its repository lists it again'
      }
    }
    if (item.strayReason === 'empty' && (await entryCount(item.path)) > 0) {
      return 'it is no longer empty'
    }
    return running > 0 ? BLOCKER_LABELS.running : null
  }
  if (!item.repo) {
    return 'repository unknown'
  }
  const entry = (await listWorktrees(item.repo))?.find((candidate) => candidate.path === item.path)
  if (!entry) {
    return 'its repository no longer lists it'
  }
  const checkout = await checkoutFacts(item.path, item.repo)
  const agentActive = item.orcaId && options.agentActive ? await options.agentActive(item.orcaId) : item.agentActive
  const fresh = classify(
    { ...item, ...checkout, locked: entry.locked, running, agentActive },
    Date.now(),
    options.rules ?? DEFAULT_RULES
  )
  return fresh.blockers.length > 0 ? fresh.blockers.map((blocker) => BLOCKER_LABELS[blocker]).join(', ') : null
}

async function removeOne(item: Item, options: CleanOptions): Promise<CleanOutcome> {
  const kept = (message: string): CleanOutcome => ({ key: item.key, path: item.path, ok: false, message, freedBytes: 0 })
  const done = (message: string): CleanOutcome => ({ key: item.key, path: item.path, ok: true, message, freedBytes: item.sizeBytes ?? 0 })

  const reason = await recheck(item, options)
  if (reason) {
    return kept(`Kept: ${reason}.`)
  }

  switch (item.kind) {
    case 'orca': {
      // Orca removes its own workspace: terminals, archive hooks, sidebar state and branch rules.
      const cli = options.orcaCli ?? defaultOrcaCli
      // Orca's workspace ids are selectors already (identity:…); others go through id:. The repo's
      // archive hook runs as it does for Delete in the sidebar, and a failed hook keeps it.
      const id = item.orcaId ?? ''
      const selector = id.startsWith('identity:') ? id : id ? `id:${id}` : `path:${item.path}`
      const args = ['worktree', 'rm', '--worktree', selector, '--run-hooks', '--json']
      if (options.deleteMergedBranches) {
        args.push('--delete-branch')
      }
      const result = await cli(args)
      return result.code === 0 ? done('Removed by Orca.') : kept(`Orca kept it: ${firstLine(result.stderr || result.stdout)}`)
    }
    case 'external':
    case 'agent': {
      const repo = item.repo as string
      // No --force: Git refuses a worktree with changes or a lock, as a last line of defence.
      const removed = await git(repo, ['worktree', 'remove', item.path], 120_000)
      if (removed.code !== 0) {
        return kept(`Git kept it: ${firstLine(removed.stderr)}`)
      }
      if (options.deleteMergedBranches && item.branch && item.merged) {
        // -d (not -D) deletes the branch only when Git agrees it is merged.
        const branch = await git(repo, ['branch', '-d', item.branch])
        return done(branch.code === 0 ? `Removed; deleted merged branch ${item.branch}.` : `Removed; kept branch ${item.branch}.`)
      }
      return done('Removed with git worktree remove.')
    }
    case 'prunable': {
      const admin = await adminFolderFor(item)
      if (!admin) {
        return kept('Kept: could not find its registration.')
      }
      if (await exists(join(admin, 'locked'))) {
        return kept(`Kept: ${BLOCKER_LABELS.locked}.`)
      }
      await rm(admin, { recursive: true, force: true })
      return done('Removed the registration of the missing folder.')
    }
    case 'stray': {
      const trash = options.trash ?? defaultTrash
      const moved = await trash(item.path)
      return moved.code === 0 ? done('Moved to the Trash.') : kept(`Could not move it to the Trash: ${firstLine(moved.stderr)}`)
    }
  }
}

/** The repository's admin folder for a worktree whose folder is gone (…/.git/worktrees/<id>). */
async function adminFolderFor(item: Item): Promise<string | null> {
  if (!item.repo) {
    return null
  }
  const common = await git(item.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (common.code !== 0) {
    return null
  }
  const worktreesDir = join(common.stdout.trim(), 'worktrees')
  let names: string[] = []
  try {
    names = await readdir(worktreesDir)
  } catch {
    return null
  }
  for (const name of names) {
    const pointer = (await readText(join(worktreesDir, name, 'gitdir')))?.trim()
    if (!pointer) {
      continue
    }
    const folder = pointer.endsWith('/.git') ? pointer.slice(0, -'/.git'.length) : pointer
    if ((await realPath(folder)) === item.path) {
      return join(worktreesDir, name)
    }
  }
  return null
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.slice(0, 300) || 'no reason given'
}

export async function clean(items: readonly Item[], options: CleanOptions): Promise<CleanOutcome[]> {
  const outcomes: CleanOutcome[] = []
  for (const [index, item] of items.entries()) {
    options.onProgress?.(`Cleaning ${item.name}`, index, items.length)
    try {
      outcomes.push(await removeOne(item, options))
    } catch (error) {
      outcomes.push({ key: item.key, path: item.path, ok: false, message: `Failed: ${String(error)}`, freedBytes: 0 })
    }
  }
  options.onProgress?.('Done', items.length, items.length)
  return outcomes
}
