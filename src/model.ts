// Shared by the panel and the worker: what a scan finds and the rules that decide what is safe to
// clean. Pure functions only, no node: imports, so the panel can load this file too.

/**
 * Where a folder comes from:
 * - `orca`: a Git worktree Orca manages (its sidebar workspace).
 * - `external`: a Git worktree of a repository, created outside Orca (git worktree add, scripts).
 * - `agent`: an external worktree a coding agent made for itself (.claude/worktrees/agent-*).
 * - `prunable`: Git still registers the worktree, but its folder is gone.
 * - `stray`: a folder inside a worktree root that no repository registers.
 */
export type ItemKind = 'orca' | 'external' | 'agent' | 'prunable' | 'stray'

/** Why a stray folder is stray. */
export type StrayReason = 'empty' | 'no-git' | 'broken-git-link' | 'unregistered'

/** Something that makes cleaning an item unsafe; any blocker keeps the item. */
export type Blocker =
  | 'dirty'
  | 'unpushed'
  | 'locked'
  | 'running'
  | 'agent-active'
  | 'git-error'
  | 'ignored-files'
  | 'process-unknown'
  | 'submodule-work'

/** What a scan learned about one folder, before the rules run. */
export type ItemFacts = {
  kind: ItemKind
  path: string
  name: string
  /** The main checkout of the repository the worktree belongs to, when known. */
  repo: string | null
  project: string | null
  branch: string | null
  /** Orca's workspace id, for `orca` items. */
  orcaId: string | null
  sizeBytes: number | null
  /** Newest of: Orca's last activity, the last commit, the index and the folder itself. */
  lastActiveAt: number | null
  /** Changed or untracked files; null when Git could not tell. */
  dirtyFiles: number | null
  /** Commits on HEAD that no remote branch has; null when Git could not tell. */
  unpushed: number | null
  /** HEAD is already contained in the repository's base branch. */
  merged: boolean | null
  /** The base branch `merged` was checked against, such as origin/main. */
  baseRef: string | null
  locked: boolean
  /** Processes whose working directory is inside the folder; -1 when that could not be checked. */
  running: number
  /**
   * Git-ignored files that are not rebuildable output (such as .env or local config), which
   * git worktree remove would delete without asking; null when Git could not list them.
   */
  preciousIgnored: string[] | null
  /** Initialized submodules; removing such a worktree needs git worktree remove --force. */
  submodules?: number
  /**
   * Work in submodules that removal would lose (unpushed commits on any branch, stashes, precious
   * ignored files); null when Git could not tell. Missing in scans saved by older versions.
   */
  submoduleWork?: string[] | null
  /** Dependency and build folders that can go while the code stays; missing in older scans. */
  deps?: DepsFacts | null
  /** Orca reports an agent working or waiting for permission in this workspace. */
  agentActive: boolean
  strayReason: StrayReason | null
}

export type Item = ItemFacts & {
  /** Stable row key: the folder path. */
  key: string
  blockers: Blocker[]
  /** Safe and worth cleaning now: no blocker, and merged, idle long enough, or already gone. */
  suggested: boolean
}

export type ScanResult = {
  scannedAt: number
  items: Item[]
  /** Folders searched for strays, besides the repositories' own worktree lists. */
  roots: string[]
  /** Problems that did not stop the scan, such as a repository Git could not read. */
  warnings: string[]
  durationMs: number
}

export type CleanOutcome = {
  key: string
  path: string
  ok: boolean
  /** What was done, or why nothing was. */
  message: string
  freedBytes: number
}

export const DAY_MS = 24 * 60 * 60 * 1000

export type Rules = {
  idleDays: number
  /** Keep worktrees holding ignored files that are not rebuildable output. */
  keepIgnored: boolean
}

export const DEFAULT_RULES: Rules = { idleDays: 7, keepIgnored: true }

/** Applies the safety rules to what a scan found. */
export function classify(facts: ItemFacts, now: number, rules: Rules = DEFAULT_RULES): Item {
  const { idleDays } = rules
  const blockers: Blocker[] = []
  if (facts.kind === 'orca' || facts.kind === 'external' || facts.kind === 'agent') {
    if (facts.dirtyFiles === null || facts.unpushed === null || facts.preciousIgnored === null || facts.submoduleWork === null) {
      blockers.push('git-error')
    }
    if (rules.keepIgnored && (facts.preciousIgnored?.length ?? 0) > 0) {
      blockers.push('ignored-files')
    }
    if ((facts.submoduleWork?.length ?? 0) > 0) {
      blockers.push('submodule-work')
    }
    if ((facts.dirtyFiles ?? 0) > 0) {
      blockers.push('dirty')
    }
    // Commits only this checkout has are lost on removal, unless the base branch already has them.
    if ((facts.unpushed ?? 0) > 0 && facts.merged !== true) {
      blockers.push('unpushed')
    }
  }
  if (facts.locked) {
    blockers.push('locked')
  }
  if (facts.running > 0) {
    blockers.push('running')
  } else if (facts.running < 0 && facts.kind !== 'prunable') {
    blockers.push('process-unknown')
  }
  if (facts.agentActive) {
    blockers.push('agent-active')
  }
  const idle = facts.lastActiveAt !== null && now - facts.lastActiveAt >= idleDays * DAY_MS
  // A stray folder with content may hold anything, so only an empty one is suggested; the rest can
  // still be picked by hand and go to the Trash.
  const worthIt =
    facts.kind === 'stray'
      ? facts.strayReason === 'empty'
      : facts.kind === 'prunable' || facts.merged === true || idle
  return { ...facts, key: facts.path, blockers, suggested: blockers.length === 0 && worthIt }
}

export const KIND_LABELS: Record<ItemKind, string> = {
  orca: 'Orca',
  external: 'External',
  agent: 'Agent scratch',
  prunable: 'Missing folder',
  stray: 'Stray folder'
}

export const BLOCKER_LABELS: Record<Blocker, string> = {
  dirty: 'uncommitted changes',
  unpushed: 'unpushed commits',
  locked: 'locked',
  running: 'process running inside',
  'agent-active': 'agent working',
  'git-error': 'Git state unknown',
  'ignored-files': 'ignored files such as .env',
  'process-unknown': 'could not check running processes',
  'submodule-work': 'unpushed work in a submodule'
}

export const STRAY_LABELS: Record<StrayReason, string> = {
  empty: 'empty',
  'no-git': 'not a Git checkout',
  'broken-git-link': 'its repository is gone',
  unregistered: 'repository no longer lists it'
}

/** One short line on why an item is kept or what it is. */
export function describeItem(item: Item): string {
  if (item.blockers.length > 0) {
    return item.blockers
      .map((blocker) =>
        blocker === 'dirty' && item.dirtyFiles
          ? `${item.dirtyFiles} uncommitted`
          : blocker === 'unpushed' && item.unpushed
            ? `${item.unpushed} unpushed`
            : blocker === 'submodule-work' && item.submoduleWork?.length
              ? item.submoduleWork.slice(0, 2).join('; ') + (item.submoduleWork.length > 2 ? '…' : '')
            : blocker === 'ignored-files' && item.preciousIgnored?.length
              ? `ignored: ${item.preciousIgnored.slice(0, 2).join(', ')}${item.preciousIgnored.length > 2 ? '…' : ''}`
              : BLOCKER_LABELS[blocker]
      )
      .join(', ')
  }
  if (item.kind === 'prunable') {
    return 'folder already deleted'
  }
  if (item.kind === 'stray') {
    return item.strayReason ? STRAY_LABELS[item.strayReason] : 'stray'
  }
  const parts: string[] = []
  parts.push(item.merged ? `in ${item.baseRef ?? 'base'}` : 'pushed')
  parts.push('clean')
  return parts.join(' · ')
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return '…'
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

export function totalBytes(items: readonly Item[]): number {
  return items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0)
}

/**
 * Ignored output any build or install recreates. Anything else ignored (.env, local settings,
 * notes) counts as precious, because git worktree remove deletes ignored files without asking.
 */
const REBUILDABLE = new Set([
  'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.angular', '.expo', '.turbo',
  '.parcel-cache', '.cache', 'coverage', '.nyc_output', 'target', '__pycache__', '.pytest_cache', '.mypy_cache',
  '.ruff_cache', '.tox', '.venv', 'venv', '.gradle', 'Pods', 'DerivedData', 'test-results', 'playwright-report',
  'blob-report', 'generated', 'tmp', '.tmp', 'logs', '.DS_Store', '.eslintcache', '.vite', 'storybook-static', '_'
])

export function isRebuildable(ignoredPath: string): boolean {
  const parts = ignoredPath.replace(/\/+$/, '').split('/')
  const last = parts[parts.length - 1] ?? ''
  return parts.some((part) => REBUILDABLE.has(part)) || /\.(log|tsbuildinfo|pyc)$/.test(last)
}

/** How full one volume is. */
export type DiskReading = {
  /** Where the volume is mounted, as df names it. */
  mount: string
  totalBytes: number
  freeBytes: number
  /** Share of the volume not available to you, 0–100, rounded down. */
  percent: number
  checkedAt: number
}

/** What Orchard remembers about the last disk alert, so it does not repeat itself. */
export type DiskAlertState = { alertedAt: number | null; alertedPercent: number | null }

export const NO_DISK_ALERT: DiskAlertState = { alertedAt: null, alertedPercent: null }

/** Below the threshold by this much, the alert re-arms; it keeps a disk hovering at 80% from alerting on every check. */
const REARM_MARGIN = 2
/** While still full, remind once a day, or sooner when it gets this much fuller. */
const REMIND_AFTER_MS = DAY_MS
const WORSE_BY = 5

/**
 * Decides whether a reading deserves a notification. A threshold of 0 turns alerts off. Alerts once
 * when the disk crosses the threshold, again when it gets 5 points fuller or after a day, and re-arms
 * once the disk drops back under the threshold.
 */
export function decideDiskAlert(
  reading: DiskReading,
  threshold: number,
  state: DiskAlertState,
  now: number
): { notify: boolean; state: DiskAlertState } {
  if (threshold <= 0) {
    return { notify: false, state: NO_DISK_ALERT }
  }
  if (reading.percent < threshold) {
    return { notify: false, state: reading.percent < threshold - REARM_MARGIN ? NO_DISK_ALERT : state }
  }
  const notify =
    state.alertedAt === null ||
    now - state.alertedAt >= REMIND_AFTER_MS ||
    reading.percent >= (state.alertedPercent ?? 0) + WORSE_BY
  return { notify, state: notify ? { alertedAt: now, alertedPercent: reading.percent } : state }
}

/** The status bar tone for a reading: warning from the threshold, danger 10 points above it or at 95%. */
export function diskTone(percent: number, threshold: number): 'neutral' | 'warning' | 'danger' {
  if (threshold > 0 && percent >= Math.min(threshold + 10, 95)) {
    return 'danger'
  }
  return threshold > 0 && percent >= threshold ? 'warning' : 'neutral'
}

/** What Orchard can free in Docker. Volumes are deliberately not a target. */
export type DockerTarget = 'cache' | 'images'

export type DockerEntry = { name: string; sizeBytes: number; createdAt: number | null; inUse: boolean }

/**
 * - `ready`: a local Docker answered.
 * - `missing`: no docker CLI on this machine.
 * - `stopped`: Docker is installed but its daemon does not answer.
 * - `remote`: the current context points at another machine, which Orchard leaves alone.
 * - `error`: Docker answered something Orchard could not read.
 */
export type DockerUsage = {
  status: 'ready' | 'missing' | 'stopped' | 'remote' | 'error'
  checkedAt: number
  /** The Docker context that was read; cleaning refuses when it has changed since. */
  context: string | null
  message: string | null
  cache: { count: number; totalBytes: number; freeBytes: number }
  /** `free*` covers images no container uses, apart from ones built, pulled or tagged in the last day (`recent`). */
  images: { count: number; freeCount: number; freeBytes: number; recent: number; free: DockerEntry[] }
  volumes: { count: number; totalBytes: number; unusedCount: number; unusedBytes: number; largest: DockerEntry[] }
}

export type DockerCleanReport = { at: number; ok: boolean; freedBytes: number; lines: string[] }

/** Unused images younger than this stay: a build may be about to start a container from one. */
export const IMAGE_MIN_AGE_HOURS = 24

export function dockerFreeBytes(usage: DockerUsage | null): number {
  return usage?.status === 'ready' ? usage.cache.freeBytes + usage.images.freeBytes : 0
}

/** Where removable and network volumes mount; a folder missing there may only be unplugged. */
const DETACHABLE = /^\/(Volumes|media|mnt|run\/media)\//

/**
 * Whether the one-press "Clean safe items" may take an item. Stricter than `suggested`, because
 * nobody looks at each row: a worktree just made from main has no commits of its own and so counts
 * as merged, and a missing folder may sit on an unplugged disk.
 */
export function sweepable(item: Item, now: number, idleDays: number): boolean {
  if (!item.suggested || item.blockers.length > 0 || item.preciousIgnored?.length !== 0) {
    return false
  }
  if (item.kind === 'prunable') {
    // Without a branch, the registration may be all that still points at its commits.
    return item.branch !== null && !DETACHABLE.test(item.path)
  }
  return isQuiet(item.lastActiveAt, now, idleDays)
}

/** Untouched for the idle days, and never less than one day; an unknown time is not quiet. */
export function isQuiet(lastActiveAt: number | null, now: number, idleDays: number): boolean {
  return lastActiveAt !== null && now - lastActiveAt >= Math.max(idleDays, 1) * DAY_MS
}

/** What one press of "Clean safe items" did, across worktrees and Docker. */
export type SweepReport = {
  at: number
  removed: number
  total: number
  freedBytes: number
  /** Whether the build cache was cleaned; null when it was not part of it. */
  cacheOk: boolean | null
}

/** Dependency and build folders of one worktree, relative to it. */
export type DepsFacts = {
  folders: string[]
  /** What deleting each folder should free, in the order of `folders`; 0 for a shared one. */
  sizes: number[]
  /** The sum of `sizes`. */
  bytes: number
  /** Size of files shared with a package store (pnpm, bun, uv), which deleting barely frees. */
  sharedBytes: number
}

/** Folders listed and deleted per worktree at a time; a later scan finds the rest. */
export const MAX_DEPS_FOLDERS = 100

/**
 * Allow-listed names whose old content no install or build brings back (notes in tmp, logs), or
 * whose loss goes unnoticed (.husky/_ silently turns Git hooks off).
 */
const NOT_REINSTALLED = new Set(['tmp', '.tmp', 'logs', '_'])

const lastPart = (folder: string) => folder.replace(/\/+$/, '').split('/').at(-1) ?? ''

/** Whether an ignored folder is itself (not just inside) build output or dependencies. */
export function isRemovableFolder(folder: string): boolean {
  const name = lastPart(folder)
  return REBUILDABLE.has(name) && !NOT_REINSTALLED.has(name)
}

export function isDependencyFolder(folder: string): boolean {
  return ['node_modules', '.venv', 'venv', 'Pods'].includes(lastPart(folder))
}

/** Why a worktree's dependencies must stay. Uncommitted or unpushed work is no reason: code is not touched. */
export function depsBlockers(item: Item): Blocker[] {
  return item.blockers.filter((blocker) => ['locked', 'running', 'process-unknown', 'agent-active'].includes(blocker))
}

/** Ticked at first: idle worktrees that would really give space back. */
export function depsPreselected(item: Item, now: number, idleDays: number): boolean {
  return (item.deps?.bytes ?? 0) > 0 && depsBlockers(item).length === 0 && isQuiet(item.lastActiveAt, now, idleDays)
}

export type DepsReport = {
  at: number
  total: number
  cleaned: number
  folders: number
  estimatedBytes: number
  /** Change in free disk space, which other programs also move; null when it could not be read. */
  freedBytes: number | null
  outcomes: CleanOutcome[]
}
