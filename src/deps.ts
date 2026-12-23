// Deletes dependency and build folders inside worktrees and keeps the code, uncommitted or not.
// Worker only. Every rule is checked when scanning and again right before deleting.
import { lstat, rm, stat, utimes } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { countInside, diskReadings, diskUsage, diskUsageOf, exists, git, isDirectory, processWorkingDirectories, readText, realPath, run } from './exec'
import { gitdirOfLink, linkTarget, listWorktrees } from './git-facts'
import {
  BLOCKER_LABELS,
  isDependencyFolder,
  isRemovableFolder,
  MAX_DEPS_FOLDERS,
  type CleanOutcome,
  type DepsFacts,
  type DepsReport,
  type DiskReading,
  type Item
} from './model'
import { isSafeTarget } from './scan-paths'

/**
 * Folders Git ignores as a whole that are on the allow-list, relative to the worktree. Git only
 * names a folder here when it tracks nothing inside, and it names a symlink without the slash, so
 * neither a folder with a tracked file nor a linked node_modules is ever in the list.
 */
async function ignoredFolders(worktree: string): Promise<string[] | null> {
  const result = await git(worktree, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z'])
  if (result.code !== 0) {
    return null
  }
  return result.stdout
    .split('\0')
    .filter((entry) => entry.endsWith('/') && isRemovableFolder(entry))
    .map((entry) => entry.slice(0, -1))
}

/** Why a folder must stay, or null. Any check that cannot be answered keeps it. */
export async function folderProblem(worktree: string, folder: string, thorough: boolean): Promise<string | null> {
  const path = join(worktree, folder)
  try {
    const [own, root] = await Promise.all([lstat(path), lstat(worktree)])
    if (!own.isDirectory()) {
      return 'it is not a real folder'
    }
    if (own.dev !== root.dev) {
      return 'it is on another disk'
    }
  } catch {
    return 'it is gone'
  }
  // A symlink anywhere on the way would lead out of the worktree.
  if ((await realPath(path)) !== join(await realPath(worktree), folder).normalize('NFC')) {
    return 'it is behind a symlink'
  }
  const tracked = await git(worktree, ['--literal-pathspecs', 'ls-files', '-z', '--', folder])
  if (tracked.code !== 0 || tracked.stdout.length > 0) {
    return 'it holds a tracked file'
  }
  // Build output can hold an .env someone put there, and any folder can hold a nested checkout.
  // Packages ship their own .env samples, so dependency folders are only searched for checkouts,
  // and, being large, only right before deleting.
  const dependency = isDependencyFolder(folder)
  if (dependency && !thorough) {
    return null
  }
  const wanted = dependency ? ['-name', '.git'] : ['(', '-name', '.git', '-o', '-name', '.env', '-o', '-name', '.env.*', ')']
  const found = await run('find', [path, ...wanted, '-print'], { timeoutMs: 120_000 })
  if (found.code !== 0) {
    return 'it could not be searched'
  }
  return found.stdout.trim() ? `it holds ${basename(found.stdout.trim().split('\n')[0] ?? '')}` : null
}

/**
 * Whether the files are clones or hard links of a store shared with other checkouts (pnpm, bun, uv).
 * Deleting those frees next to nothing: on APFS a 600 MB pnpm or bun node_modules gave back 18 MB.
 */
async function isShared(worktree: string, folder: string): Promise<boolean> {
  const path = join(worktree, folder)
  const has = (...names: string[]) => Promise.all(names.map((name) => exists(join(path, name)))).then((found) => found.some(Boolean))
  if (basename(folder) === 'node_modules') {
    if (await has('.modules.yaml', '.pnpm', '.bun')) {
      return true
    }
    if (await has('.package-lock.json', '.yarn-integrity', '.yarn-state.yml')) {
      return false
    }
    const bunLocks = [worktree, dirname(path)].flatMap((dir) => [join(dir, 'bun.lock'), join(dir, 'bun.lockb')])
    return (await Promise.all(bunLocks.map(exists))).some(Boolean)
  }
  return /^uv\s*=/m.test((await readText(join(path, 'pyvenv.cfg'))) ?? '')
}

/**
 * What a worktree could give back (null when there is nothing or Git could not tell), and the size
 * of the whole worktree, measured in the same walk.
 */
export async function depsFacts(worktree: string): Promise<{ deps: DepsFacts | null; totalBytes: number | null }> {
  const facts: DepsFacts = { folders: [], sizes: [], bytes: 0, sharedBytes: 0 }
  for (const folder of (await ignoredFolders(worktree)) ?? []) {
    if (facts.folders.length < MAX_DEPS_FOLDERS && !(await folderProblem(worktree, folder, false))) {
      facts.folders.push(folder)
    }
  }
  const usage = await diskUsageOf(
    worktree,
    facts.folders.map((folder) => join(worktree, folder))
  )
  for (const folder of facts.folders) {
    const path = join(worktree, folder)
    const size = usage.parts.get(path) ?? (await diskUsage(path)) ?? 0
    const shared = await isShared(worktree, folder)
    facts.sizes.push(shared ? 0 : size)
    facts[shared ? 'sharedBytes' : 'bytes'] += size
  }
  return { deps: facts.folders.length > 0 ? facts : null, totalBytes: usage.total }
}

export type DepsOptions = {
  /** Asks Orca again whether an agent is working or waiting in a workspace. */
  agentActive?: (orcaId: string) => Promise<boolean>
  /** Working directories of running processes, or null when unknown; replaced in tests. */
  processes?: () => Promise<string[] | null>
  readings?: (paths: readonly string[]) => Promise<DiskReading[]>
  wait?: (ms: number) => Promise<unknown>
  onProgress?: (message: string, done: number, total: number) => void
}

/** Why a worktree's folders must stay right now, or null. Changes and unpushed commits do not matter here. */
async function worktreeProblem(item: Item, options: DepsOptions): Promise<string | null> {
  if (!isSafeTarget(item.path) || !item.repo || !['orca', 'external', 'agent'].includes(item.kind)) {
    return 'it is not a worktree'
  }
  const gitdir = (await isDirectory(join(item.path, '.git'))) ? null : await gitdirOfLink(item.path)
  if (!gitdir || (await linkTarget(gitdir)).kind !== 'worktree') {
    return 'it is a main checkout'
  }
  // The first entry is the main checkout.
  const entry = (await listWorktrees(item.repo))?.slice(1).find((candidate) => candidate.path === item.path)
  if (!entry) {
    return 'its repository no longer lists it'
  }
  if (entry.locked) {
    return BLOCKER_LABELS.locked
  }
  if (item.orcaId && options.agentActive ? await options.agentActive(item.orcaId) : item.agentActive) {
    return BLOCKER_LABELS['agent-active']
  }
  const running = countInside(item.path, await (options.processes ?? processWorkingDirectories)())
  return running < 0 ? BLOCKER_LABELS['process-unknown'] : running > 0 ? BLOCKER_LABELS.running : null
}

async function cleanOne(item: Item, options: DepsOptions): Promise<CleanOutcome & { folders: number }> {
  const outcome = (ok: boolean, message: string, folders = 0, freedBytes = 0) => ({ key: item.key, path: item.path, ok, message, folders, freedBytes })
  const now = new Set(await ignoredFolders(item.path))
  const ready: string[] = []
  const kept: string[] = []
  // Only what the person confirmed, and only while it still passes every rule.
  for (const folder of item.deps?.folders ?? []) {
    const problem = now.has(folder) ? await folderProblem(item.path, folder, true) : 'it changed since the scan'
    if (problem) {
      kept.push(`${folder} (${problem})`)
    } else {
      ready.push(folder)
    }
  }
  // Last, because it is what changes fastest.
  const problem = await worktreeProblem(item, options)
  if (problem) {
    return outcome(false, `Kept: ${problem}.`)
  }
  const times = await stat(item.path)
  const deleted: string[] = []
  let estimated = 0
  for (const folder of ready) {
    try {
      // Removes links themselves and never follows them.
      await rm(join(item.path, folder), { recursive: true, maxRetries: 3 })
      deleted.push(folder)
      estimated += item.deps?.sizes[item.deps.folders.indexOf(folder)] ?? 0
    } catch (error) {
      kept.push(`${folder} (${String(error).slice(0, 200)})`)
    }
  }
  // Deleting must not make a long idle worktree look freshly used.
  await utimes(item.path, times.atime, times.mtime).catch(() => undefined)
  const keptText = kept.length > 0 ? ` Kept ${kept.join(', ')}.` : ''
  return deleted.length > 0
    ? outcome(true, `Deleted ${deleted.join(', ')}.${keptText}`, deleted.length, estimated)
    : outcome(false, keptText.trim() || 'Nothing to delete.')
}

const freeBytes = (readings: readonly DiskReading[]) => readings.reduce((sum, reading) => sum + reading.freeBytes, 0)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Free space once it stops moving: APFS gives space back a few seconds after a delete. */
async function settledFree(read: () => Promise<number | null>, wait: (ms: number) => Promise<unknown>): Promise<number | null> {
  let last = await read()
  let steady = 0
  for (let second = 0; second < 20 && steady < 3; second += 1) {
    await wait(1000)
    const next = await read()
    steady = next !== null && last !== null && Math.abs(next - last) < 5 * 1024 ** 2 ? steady + 1 : 0
    last = next
  }
  return last
}

export async function cleanDeps(items: readonly Item[], options: DepsOptions = {}): Promise<DepsReport> {
  const paths = items.map((item) => item.path)
  const read = async () => {
    const readings = await (options.readings ?? diskReadings)(paths)
    return readings.length > 0 ? freeBytes(readings) : null
  }
  const before = await read()
  const outcomes: (CleanOutcome & { folders: number })[] = []
  for (const [index, item] of items.entries()) {
    options.onProgress?.(`Cleaning dependencies of ${item.name}`, index, items.length)
    try {
      outcomes.push(await cleanOne(item, options))
    } catch (error) {
      outcomes.push({ key: item.key, path: item.path, ok: false, message: `Failed: ${String(error)}`, freedBytes: 0, folders: 0 })
    }
  }
  const folders = outcomes.reduce((sum, outcome) => sum + outcome.folders, 0)
  options.onProgress?.('Measuring free space', items.length, items.length)
  const after = folders > 0 ? await settledFree(read, options.wait ?? sleep) : before
  return {
    at: Date.now(),
    total: outcomes.length,
    cleaned: outcomes.filter((outcome) => outcome.ok).length,
    folders,
    estimatedBytes: outcomes.reduce((sum, outcome) => sum + outcome.freedBytes, 0),
    freedBytes: before === null || after === null ? null : after - before,
    // Kept ones first, so a long report trimmed to fit still says why.
    outcomes: [...outcomes].sort((a, b) => Number(a.ok) - Number(b.ok)).map(({ folders: _folders, ...outcome }) => outcome)
  }
}
