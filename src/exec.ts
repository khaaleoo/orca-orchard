// Small wrappers over child processes and the file system for the worker. Never imported by the panel.
import { execFile } from 'node:child_process'
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import type { DiskReading } from './model'

export type RunResult = {
  code: number
  stdout: string
  stderr: string
  /** The program could not be started at all (not installed, not on PATH). */
  spawnFailed?: boolean
  /** Killed after its timeout. */
  timedOut?: boolean
}

/** Runs a program without a shell; never throws, a failure to start or a timeout reads as code -1. */
export function run(
  file: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 32 * 1024 * 1024,
        env: options.env ?? process.env
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
          return
        }
        const failure = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null }
        const spawnFailed = failure.code === 'ENOENT' || failure.code === 'EACCES'
        const timedOut = failure.killed === true || Boolean(failure.signal)
        const code = typeof failure.code === 'number' ? failure.code : -1
        resolve({
          code: spawnFailed || timedOut ? -1 : code,
          stdout: String(stdout),
          stderr: String(stderr) || (timedOut ? 'timed out' : failure.message),
          spawnFailed,
          timedOut
        })
      }
    )
  })
}

// GIT_OPTIONAL_LOCKS=0 keeps `git status` from taking the index lock, so a scan never blocks a
// checkout someone is working in.
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }

export function git(dir: string, args: readonly string[], timeoutMs = 30_000): Promise<RunResult> {
  return run('git', ['-C', dir, ...args], { timeoutMs, env: GIT_ENV })
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export async function mtimeMs(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return null
  }
}

export async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** Subfolder names, hidden ones left out; [] when the folder cannot be read. */
export async function childDirectories(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name)
  } catch {
    return []
  }
}

export async function entryCount(path: string): Promise<number> {
  try {
    return (await readdir(path)).length
  } catch {
    return 0
  }
}

/** Disk use of a folder in bytes (du -sk), or null when du fails or times out. */
export async function diskUsage(path: string): Promise<number | null> {
  const result = await run('du', ['-sk', path], { timeoutMs: 180_000 })
  const kb = Number.parseInt(result.stdout.trim().split(/\s+/)[0] ?? '', 10)
  return Number.isFinite(kb) ? kb * 1024 : null
}

/**
 * Disk use of a folder and of some folders below it (absolute paths) in one walk: du prints every
 * folder it passes. A folder du named differently is missing from `parts`.
 */
export async function diskUsageOf(root: string, folders: readonly string[]): Promise<{ total: number | null; parts: Map<string, number> }> {
  const parts = new Map<string, number>()
  if (folders.length === 0) {
    return { total: await diskUsage(root), parts }
  }
  const wanted = new Set([root, ...folders])
  const result = await run('du', ['-k', root], { timeoutMs: 180_000 })
  for (const line of result.stdout.split('\n')) {
    const tab = line.indexOf('\t')
    const path = line.slice(tab + 1)
    if (tab > 0 && wanted.has(path)) {
      parts.set(path, Number.parseInt(line, 10) * 1024)
    }
  }
  // The root is printed last, so it is missing when du was cut short.
  return { total: parts.get(root) ?? (await diskUsage(root)), parts }
}

/** Runs `task` over `items` with at most `limit` at a time, keeping order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await task(items[index] as T, index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Working directories of every process the current user can see (lsof), or null when lsof is
 * missing or fails: callers must then treat every folder as possibly in use.
 */
export async function processWorkingDirectories(): Promise<string[] | null> {
  const result = await run('lsof', ['-w', '-d', 'cwd', '-Fn'], { timeoutMs: 20_000 })
  const directories = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1).normalize('NFC'))
  // lsof exits 1 when some processes cannot be read but still lists the rest.
  if (result.spawnFailed || result.timedOut || directories.length === 0) {
    return null
  }
  return directories
}

/** The real path (symlinks resolved, Unicode NFC) used for every comparison; the resolved path when it does not exist. */
export async function realPath(path: string): Promise<string> {
  try {
    return (await realpath(path)).normalize('NFC')
  } catch {
    return resolvePath(path).normalize('NFC')
  }
}

/** True when `path` is `parent` itself or inside it. */
export function isInside(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent.endsWith('/') ? parent : `${parent}/`)
}

const SKIP_WHEN_SEARCHING = new Set(['node_modules', '.venv', 'venv', 'target', 'dist', 'build', 'Pods', 'DerivedData'])

/** Whether a `.git` file or folder sits anywhere within `maxDepth` levels below `dir` (symlinks not followed). */
export async function containsGit(dir: string, maxDepth = 4): Promise<boolean> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  if (entries.some((entry) => entry.name === '.git')) {
    return true
  }
  if (maxDepth <= 0) {
    return false
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !SKIP_WHEN_SEARCHING.has(entry.name) && (await containsGit(join(dir, entry.name), maxDepth - 1))) {
      return true
    }
  }
  return false
}

/** Processes working inside `path`; -1 when the process list is unknown. */
export function countInside(path: string, directories: readonly string[] | null): number {
  if (directories === null) {
    return -1
  }
  return directories.filter((dir) => isInside(dir, path)).length
}

/**
 * How full the volumes holding these folders are (df -kP), one reading per volume; folders that do
 * not exist are skipped. "Full" counts everything not available to you, so on APFS it includes the
 * other volumes sharing the disk, as Finder does.
 */
export async function diskReadings(paths: readonly string[], now = Date.now()): Promise<DiskReading[]> {
  const existing: string[] = []
  for (const path of paths) {
    if (await exists(path)) {
      existing.push(path)
    }
  }
  if (existing.length === 0) {
    return []
  }
  const result = await run('df', ['-kP', ...existing], { timeoutMs: 20_000 })
  const byMount = new Map<string, DiskReading>()
  for (const line of result.stdout.split('\n').slice(1)) {
    // Filesystem, 1024-blocks, Used, Available, Capacity, Mounted on (the mount may hold spaces).
    const match = line.match(/^.+?\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/)
    if (!match) {
      continue
    }
    const total = Number(match[1]) * 1024
    const free = Number(match[3]) * 1024
    if (total <= 0) {
      continue
    }
    const mount = match[4] as string
    byMount.set(mount, { mount, totalBytes: total, freeBytes: free, percent: Math.floor(((total - free) / total) * 100), checkedAt: now })
  }
  return [...byMount.values()]
}
