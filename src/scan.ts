// Finds the worktrees and leftover folders Orchard can clean: every worktree of the repositories
// it knows (Orca's projects, extra repositories, and any repository a worktree root points at),
// plus unregistered folders inside those worktree roots. Worker only.
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import {
  childDirectories,
  containsGit,
  countInside,
  diskUsage,
  entryCount,
  exists,
  isDirectory,
  isInside,
  mapLimit,
  mtimeMs,
  processWorkingDirectories,
  realPath
} from './exec'
import { checkoutFacts, clearBaseRefCache, gitdirOfLink, isAgentScratchPath, linkTarget, listWorktrees } from './git-facts'
import { classify, DEFAULT_RULES, type Item, type ItemFacts, type Rules, type ScanResult, type StrayReason } from './model'

/** What Orca told the worker about its workspaces and projects (local host only). */
export type OrcaView = {
  workspaces: {
    id: string
    path: string
    name: string
    project: string | null
    /** Main checkout of the workspace's project, when Orca knows it. */
    repoPath: string | null
    branch: string | null
    lastActivityAt: number | null
    agentActive: boolean
  }[]
  /** Main checkouts of Orca's Git projects. */
  projectRepos: { path: string; name: string }[]
  /** Orca returned only part of its workspace list. */
  truncated: boolean
}

export type ScanOptions = {
  orca: OrcaView
  /** Extra folders to search for worktrees and strays, besides the ones Orca uses. */
  extraRoots: readonly string[]
  extraRepos: readonly string[]
  rules?: Rules
  includeOrca: boolean
  now?: number
  onProgress?: (message: string, done: number, total: number) => void
}

export function expandHome(path: string): string {
  const trimmed = path.trim()
  return trimmed === '~' ? homedir() : trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed
}

/** Refuses folders Orchard must never treat as a root or delete: /, your home, or shallow paths. */
export function isSafeTarget(path: string): boolean {
  const normalized = resolve(path)
  const home = homedir()
  if (normalized === home || home.startsWith(`${normalized}${sep}`)) {
    return false
  }
  return normalized.split(sep).filter(Boolean).length >= 3
}

/**
 * Orca keeps worktrees at <root>/<project>/<name>. A workspace's grandparent counts as a root only
 * when that layout is certain: the workspace lives outside its repository and its parent folder is
 * named after the project or the repository. Anything else (a flat layout, a custom path) would make
 * a guessed root swallow folders that are not worktrees, so it is left out.
 */
export function orcaWorktreeRoots(orca: OrcaView): string[] {
  const repos = orca.projectRepos.map((repo) => repo.path)
  const roots = new Set<string>()
  for (const workspace of orca.workspaces) {
    if (repos.some((repo) => isInside(workspace.path, repo))) {
      continue
    }
    const parent = dirname(workspace.path)
    const names = [workspace.project, workspace.repoPath ? basename(workspace.repoPath) : null].filter(Boolean)
    if (!names.includes(basename(parent))) {
      continue
    }
    roots.add(dirname(parent))
  }
  return [...roots].filter(isSafeTarget)
}

type Candidate = { path: string; reason: StrayReason | 'link'; repo?: string }

/** Folders directly under a root, or one level down (<root>/<project>/<name>). */
async function candidatesUnder(root: string): Promise<Candidate[]> {
  const found: Candidate[] = []
  for (const first of await childDirectories(root)) {
    const level1 = join(root, first)
    if (await exists(join(level1, '.git'))) {
      found.push(await describeFolder(level1))
      continue
    }
    const children = await childDirectories(level1)
    if (children.length === 0) {
      found.push({ path: level1, reason: (await entryCount(level1)) === 0 ? 'empty' : 'no-git' })
      continue
    }
    for (const second of children) {
      found.push(await describeFolder(join(level1, second)))
    }
  }
  return found
}

async function describeFolder(path: string): Promise<Candidate> {
  if (await isDirectory(join(path, '.git'))) {
    // A full repository: never a cleanup candidate. Its own worktrees are listed through it.
    return { path, reason: 'link', repo: path }
  }
  const gitdir = await gitdirOfLink(path)
  if (gitdir) {
    const target = await linkTarget(gitdir)
    if (target.kind === 'repository') {
      // git clone --separate-git-dir: a real repository whose Git folder lives elsewhere.
      return { path, reason: 'link', repo: path }
    }
    return target.kind === 'worktree' ? { path, reason: 'link', repo: target.repo } : { path, reason: 'broken-git-link' }
  }
  return { path, reason: (await entryCount(path)) === 0 ? 'empty' : 'no-git' }
}

/** A Git checkout (a `.git` file or folder) anywhere below the folder's own top level. */
async function holdsCheckout(path: string): Promise<boolean> {
  for (const child of await childDirectories(path)) {
    if (await containsGit(join(path, child), 3)) {
      return true
    }
  }
  return false
}

export async function scan(options: ScanOptions): Promise<ScanResult> {
  const started = Date.now()
  const now = options.now ?? started
  const rules = options.rules ?? DEFAULT_RULES
  const warnings: string[] = []
  const progress = options.onProgress ?? (() => undefined)
  clearBaseRefCache()

  // Every path is compared in its real form, so a symlinked root or /tmp vs /private/tmp never
  // makes the same folder look like two.
  const orca: OrcaView = {
    truncated: options.orca.truncated,
    projectRepos: await Promise.all(options.orca.projectRepos.map(async (repo) => ({ ...repo, path: await realPath(repo.path) }))),
    workspaces: await Promise.all(
      options.orca.workspaces.map(async (workspace) => ({
        ...workspace,
        path: await realPath(workspace.path),
        repoPath: workspace.repoPath ? await realPath(workspace.repoPath) : null
      }))
    )
  }
  if (orca.truncated) {
    warnings.push("Orca returned only part of its workspace list, so other worktrees of Orca's projects were left out.")
  }

  const extraRoots = await Promise.all(options.extraRoots.map(expandHome).filter(Boolean).map(realPath))
  const roots = [...new Set([...orcaWorktreeRoots(orca), ...extraRoots])]
  for (const root of roots) {
    if (!isSafeTarget(root)) {
      warnings.push(`Skipped root ${root}: too broad to search.`)
    }
  }
  const safeRoots = roots.filter(isSafeTarget)

  progress('Looking through worktree folders', 0, 1)
  const candidates = (await Promise.all(safeRoots.map(candidatesUnder))).flat()

  // Every repository worth asking: Orca's projects, the ones folders point at, and extra ones.
  const repoNames = new Map<string, string | null>()
  for (const repo of orca.projectRepos) {
    repoNames.set(repo.path, repo.name)
  }
  for (const candidate of candidates) {
    if (candidate.repo && !repoNames.has(candidate.repo)) {
      repoNames.set(candidate.repo, null)
    }
  }
  for (const repo of await Promise.all(options.extraRepos.map(expandHome).filter(Boolean).map(realPath))) {
    if (!repoNames.has(repo)) {
      repoNames.set(repo, null)
    }
  }
  const orcaRepos = new Set(orca.projectRepos.map((repo) => repo.path))

  const orcaByPath = new Map(orca.workspaces.map((workspace) => [workspace.path, workspace]))
  const cwdList = await processWorkingDirectories()
  if (cwdList === null) {
    warnings.push('Could not list running processes (lsof), so every worktree is kept.')
  }
  const facts: ItemFacts[] = []
  const registered = new Set<string>()
  const unreadableRepos = new Set<string>()
  const repos = [...repoNames.keys()]

  await mapLimit(repos, 4, async (repo, index) => {
    progress(`Reading ${basename(repo)}`, index, repos.length)
    const entries = await listWorktrees(repo)
    if (!entries) {
      unreadableRepos.add(repo)
      warnings.push(`Could not list worktrees of ${repo}.`)
      return
    }
    // The first entry is the main checkout: never a candidate.
    for (const entry of entries.slice(1)) {
      registered.add(entry.path)
      if (entry.bare) {
        continue
      }
      const orcaWorkspace = orcaByPath.get(entry.path)
      if (orcaWorkspace && !options.includeOrca) {
        continue
      }
      // With a partial list, a worktree of an Orca project might be an Orca workspace Orca did not
      // return; removing it with plain Git would bypass Orca, so it is left alone.
      if (!orcaWorkspace && orca.truncated && orcaRepos.has(repo)) {
        continue
      }
      const base: ItemFacts = {
        kind: orcaWorkspace ? 'orca' : isAgentScratchPath(entry.path) ? 'agent' : 'external',
        path: entry.path,
        name: orcaWorkspace?.name ?? basename(entry.path),
        repo,
        project: orcaWorkspace?.project ?? repoNames.get(repo) ?? basename(repo),
        branch: entry.branch,
        orcaId: orcaWorkspace?.id ?? null,
        sizeBytes: null,
        lastActiveAt: orcaWorkspace?.lastActivityAt ?? null,
        dirtyFiles: null,
        unpushed: null,
        merged: null,
        baseRef: null,
        locked: entry.locked,
        running: 0,
        preciousIgnored: [],
        agentActive: orcaWorkspace?.agentActive ?? false,
        strayReason: null
      }
      if (entry.prunable || !(await exists(entry.path))) {
        facts.push({ ...base, kind: 'prunable', sizeBytes: 0 })
        continue
      }
      const checkout = await checkoutFacts(entry.path, repo)
      facts.push({
        ...base,
        dirtyFiles: checkout.dirtyFiles,
        unpushed: checkout.unpushed,
        merged: checkout.merged,
        baseRef: checkout.baseRef,
        preciousIgnored: checkout.preciousIgnored,
        submodules: checkout.submodules,
        submoduleWork: checkout.submoduleWork,
        running: countInside(entry.path, cwdList),
        lastActiveAt: newest([base.lastActiveAt, checkout.lastCommitAt, checkout.indexChangedAt, await mtimeMs(entry.path)])
      })
    }
  })

  // Anything a repository owns, so a stray that holds one of them is never offered.
  const owned = [...registered, ...repoNames.keys()]
  for (const candidate of candidates) {
    if (candidate.reason === 'link' && (registered.has(candidate.path) || candidate.repo === candidate.path)) {
      continue
    }
    // Git could not answer for its repository, so there is no evidence it is unregistered.
    if (candidate.repo && unreadableRepos.has(candidate.repo)) {
      continue
    }
    if (!isSafeTarget(candidate.path)) {
      continue
    }
    if (owned.some((path) => path !== candidate.path && isInside(path, candidate.path)) || (await holdsCheckout(candidate.path))) {
      warnings.push(`Skipped ${candidate.path}: it holds a Git checkout.`)
      continue
    }
    const reason: StrayReason = candidate.reason === 'link' ? 'unregistered' : candidate.reason
    facts.push({
      kind: 'stray',
      path: candidate.path,
      name: basename(candidate.path),
      repo: candidate.repo ?? null,
      project: basename(dirname(candidate.path)),
      branch: null,
      orcaId: null,
      sizeBytes: null,
      lastActiveAt: await mtimeMs(candidate.path),
      dirtyFiles: null,
      unpushed: null,
      merged: null,
      baseRef: null,
      locked: false,
      running: countInside(candidate.path, cwdList),
      preciousIgnored: [],
      agentActive: false,
      strayReason: reason
    })
  }

  let measured = 0
  await mapLimit(facts, 6, async (item) => {
    if (item.sizeBytes === null) {
      item.sizeBytes = await diskUsage(item.path)
    }
    measured += 1
    progress('Measuring disk use', measured, facts.length)
  })

  const items: Item[] = facts.map((fact) => classify(fact, now, rules)).sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
  return { scannedAt: now, items, roots: safeRoots, warnings, durationMs: Date.now() - started }
}

function newest(times: readonly (number | null)[]): number | null {
  const known = times.filter((time): time is number => typeof time === 'number' && Number.isFinite(time))
  return known.length > 0 ? Math.max(...known) : null
}
