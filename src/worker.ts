// Orchard's worker: scans for worktrees and leftover folders, cleans the ones the person picks, and
// watches how full the disk is. Orca keeps it running while the plugin is enabled (it owns a status
// bar item); long work runs in the background and reports through orca.panels.post, so no request
// waits past its timeout.
import { homedir } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { clean } from './clean'
import { diskReadings } from './exec'
import {
  decideDiskAlert,
  diskTone,
  formatBytes,
  NO_DISK_ALERT,
  totalBytes,
  type DiskAlertState,
  type DiskReading,
  type Rules,
  type ScanResult
} from './model'
import type { BusyTask, CleanReport } from './protocol'
import { scan, type OrcaView } from './scan'

const LAST_SCAN = 'lastScan'
const LAST_CLEAN = 'lastClean'
const DISK_ALERT = 'diskAlert'
const DISK_CHECK_MS = 5 * 60 * 1000

type Settings = {
  extraRoots: string[]
  extraRepos: string[]
  rules: Rules
  includeOrca: boolean
  deleteMergedBranches: boolean
  /** Alert when a watched disk is this full, in percent; 0 turns alerts off. */
  diskAlertPercent: number
}

function lines(value: unknown): string[] {
  return String(value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

async function readSettings(orca: OrcaWorkerApi): Promise<Settings> {
  const all = (await orca.settings.get()) as Record<string, unknown>
  const idle = Number(all.idleDays)
  return {
    extraRoots: lines(all.extraRoots),
    extraRepos: lines(all.extraRepos),
    rules: { idleDays: Number.isFinite(idle) && idle >= 0 ? idle : 7, keepIgnored: all.keepIgnored !== false },
    includeOrca: all.includeOrca !== false,
    deleteMergedBranches: all.deleteMergedBranches === true,
    diskAlertPercent: diskThreshold(all.diskAlertPercent)
  }
}

export function diskThreshold(value: unknown): number {
  const percent = Number(value ?? 80)
  return Number.isFinite(percent) ? Math.min(Math.max(Math.round(percent), 0), 99) : 80
}

/** The text of the disk notification, pointing at what Orchard could free. */
export function diskAlertMessage(reading: DiskReading, last: ScanResult | null): { title: string; body: string } {
  const suggested = last?.items.filter((item) => item.suggested) ?? []
  const free = `${formatBytes(reading.freeBytes)} free of ${formatBytes(reading.totalBytes)}`
  const action =
    suggested.length > 0
      ? `Orchard suggests ${suggested.length} item(s), about ${formatBytes(totalBytes(suggested))}: open Orchard in the right sidebar.`
      : 'Open Orchard in the right sidebar to see what can be cleaned.'
  return { title: `Disk ${reading.percent}% full`, body: `${free}. ${action}` }
}

let diskTimer: ReturnType<typeof setInterval> | null = null

export function deactivate(): void {
  if (diskTimer) {
    clearInterval(diskTimer)
    diskTimer = null
  }
}

const isLocal = (hostId: string | null | undefined) => hostId === 'local' || hostId === null || hostId === undefined

/** Orca's local workspaces and Git projects; other hosts (SSH, WSL, paired) are left out. */
export async function readOrcaView(orca: OrcaWorkerApi): Promise<OrcaView> {
  const [workspaces, projects] = await Promise.all([
    orca.host.call('workspace.list', { includeStatus: true }),
    orca.host.call('project.list', {})
  ])
  const repoById = new Map(projects.projects.map((project) => [project.id, project.path]))
  return {
    workspaces: workspaces.workspaces
      .filter((workspace) => workspace.kind === 'worktree' && isLocal(workspace.hostId))
      .map((workspace) => ({
        id: workspace.id,
        path: workspace.path,
        name: workspace.name,
        project: workspace.project ?? null,
        repoPath: workspace.projectId ? (repoById.get(workspace.projectId) ?? null) : null,
        branch: workspace.branch,
        lastActivityAt: workspace.status?.lastActivityAt ?? null,
        // A status Orca left out may hide a working agent, so a missing one counts as busy.
        agentActive: workspace.status
          ? workspace.status.state === 'working' || workspace.status.state === 'permission'
          : workspaces.statusTruncated === true
      })),
    projectRepos: projects.projects
      .filter((project) => project.kind === 'git' && isLocal(project.hostId))
      .map((project) => ({ path: project.path, name: project.name })),
    truncated: workspaces.truncated || projects.truncated
  }
}

/** Asks Orca right now whether an agent is working in one workspace. */
async function agentActiveNow(orca: OrcaWorkerApi, id: string): Promise<boolean> {
  const view = await readOrcaView(orca)
  const workspace = view.workspaces.find((candidate) => candidate.id === id)
  // Gone from a complete list: Orca no longer runs anything there. Otherwise trust its status.
  return workspace ? workspace.agentActive : view.truncated
}

/** At most one post per interval (Orca drops posts past 200 per 10 s); the last step always goes. */
export function throttle<A extends unknown[]>(send: (...args: A) => void, isFinal: (...args: A) => boolean, ms = 400) {
  let last = 0
  return (...args: A) => {
    const now = Date.now()
    if (isFinal(...args) || now - last >= ms) {
      last = now
      send(...args)
    }
  }
}

/** The stored clean report; one saved by an older version (outcomes only) is filled in. */
export function readReport(stored: unknown): CleanReport | null {
  const value = stored as Partial<CleanReport> | null
  if (!value || typeof value.at !== 'number' || !Array.isArray(value.outcomes)) {
    return null
  }
  const removed = value.outcomes.filter((outcome) => outcome.ok)
  return {
    at: value.at,
    outcomes: value.outcomes,
    total: typeof value.total === 'number' ? value.total : value.outcomes.length,
    removed: typeof value.removed === 'number' ? value.removed : removed.length,
    freedBytes: typeof value.freedBytes === 'number' ? value.freedBytes : removed.reduce((sum, outcome) => sum + outcome.freedBytes, 0)
  }
}

const MAX_ITEMS = 2500
const MAX_OUTCOMES = 500

const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

/**
 * A request answer can be at most 1 MiB and 10,000 objects: keep the largest items and say what
 * was left out.
 */
export function fitAnswer(result: ScanResult, limitBytes = 900 * 1024, maxItems = MAX_ITEMS): ScanResult {
  if (result.items.length <= maxItems && byteSize(result) <= limitBytes) {
    return result
  }
  const items = [...result.items].sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
  let kept = Math.min(items.length, maxItems)
  while (kept > 0 && byteSize({ ...result, items: items.slice(0, kept) }) > limitBytes) {
    kept = Math.floor(kept * 0.9)
  }
  return {
    ...result,
    items: items.slice(0, kept),
    warnings: [...result.warnings, `Showing the ${kept} largest of ${items.length} items; clean some and scan again for the rest.`]
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let busy: BusyTask = null
  let disk: DiskReading | null = null
  let checking = false

  /**
   * Reads how full the disks holding your home folder and the worktree roots are, shows the fullest
   * in the status bar, and notifies when it passes the threshold. Never throws: an unhandled
   * rejection would end the worker.
   */
  const checkDisk = async (): Promise<void> => {
    if (checking) {
      return
    }
    checking = true
    try {
      const settings = await readSettings(orca)
      const last = ((await orca.storage.get(LAST_SCAN)) as ScanResult | null) ?? null
      const readings = await diskReadings([homedir(), ...(last?.roots ?? [])])
      const fullest = readings.sort((a, b) => b.percent - a.percent)[0]
      if (!fullest) {
        return
      }
      disk = fullest
      const threshold = settings.diskAlertPercent
      await orca.host
        .call('statusBar.update', {
          id: 'disk',
          text: `Disk ${fullest.percent}%`,
          tone: diskTone(fullest.percent, threshold),
          tooltip: `${formatBytes(fullest.freeBytes)} free of ${formatBytes(fullest.totalBytes)} on ${fullest.mount}. ${
            threshold > 0 ? `Orchard alerts at ${threshold}%.` : 'Disk alerts are off.'
          } Press to show the right sidebar.`
        })
        .catch(() => undefined)
      const state = ((await orca.storage.get(DISK_ALERT)) as DiskAlertState | null) ?? NO_DISK_ALERT
      const decision = decideDiskAlert(fullest, threshold, state, Date.now())
      if (decision.notify) {
        const shown = await orca.host.call('notifications.show', diskAlertMessage(fullest, last)).catch(() => ({ delivered: false }))
        orca.log(`disk ${fullest.percent}% on ${fullest.mount}: alert ${shown.delivered ? 'shown' : 'not delivered'}`)
      }
      if (decision.state.alertedAt !== state.alertedAt || decision.state.alertedPercent !== state.alertedPercent) {
        await orca.storage.set(DISK_ALERT, decision.state)
      }
    } catch (error) {
      orca.log(`disk check failed: ${String(error)}`)
    } finally {
      checking = false
    }
  }

  deactivate()
  diskTimer = setInterval(() => void checkDisk(), DISK_CHECK_MS)
  diskTimer.unref?.()
  void checkDisk()
  // A new worktree is what usually fills the disk, and a changed threshold should show at once.
  orca.events.on('workspace.created', () => void checkDisk())
  orca.settings.onDidChange(() => void checkDisk())

  const runScan = async (): Promise<ScanResult | null> => {
    busy = 'scan'
    try {
      const settings = await readSettings(orca)
      const result = await scan({
        orca: await readOrcaView(orca),
        extraRoots: settings.extraRoots,
        extraRepos: settings.extraRepos,
        rules: settings.rules,
        includeOrca: settings.includeOrca,
        onProgress: throttle(
          (message: string, done: number, total: number) => orca.panels.post('orchard.progress', { task: 'scan', message, done, total }),
          (_message, done, total) => done >= total
        )
      })
      const fitted = fitAnswer(result)
      await orca.storage.set(LAST_SCAN, fitted)
      orca.panels.post('orchard.scanned', { scannedAt: fitted.scannedAt, count: fitted.items.length })
      orca.log(`scan: ${result.items.length} items in ${result.durationMs} ms`)
      return result
    } catch (error) {
      orca.log(`scan failed: ${String(error)}`)
      orca.panels.post('orchard.failed', { task: 'scan', message: String(error) })
      return null
    } finally {
      busy = null
    }
  }

  orca.panels.handle('orchard.state', async () => ({
    busy,
    last: ((await orca.storage.get(LAST_SCAN)) as ScanResult | null) ?? null,
    lastClean: readReport(await orca.storage.get(LAST_CLEAN)),
    disk,
    diskAlertPercent: (await readSettings(orca)).diskAlertPercent
  }))

  orca.panels.handle('orchard.scan', async () => {
    if (busy) {
      return { started: false }
    }
    void runScan()
    return { started: true }
  })

  orca.panels.handle('orchard.clean', async ({ keys }) => {
    const last = (await orca.storage.get(LAST_SCAN)) as ScanResult | null
    const wanted = new Set(keys)
    const items = (last?.items ?? []).filter((item) => wanted.has(item.key) && item.blockers.length === 0)
    if (busy || items.length === 0) {
      return { started: false, count: items.length }
    }
    busy = 'clean'
    void (async () => {
      try {
        const settings = await readSettings(orca)
        const outcomes = await clean(items, {
          deleteMergedBranches: settings.deleteMergedBranches,
          rules: settings.rules,
          agentActive: (id) => agentActiveNow(orca, id),
          onProgress: throttle(
            (message: string, done: number, total: number) => orca.panels.post('orchard.progress', { task: 'clean', message, done, total }),
            (_message, done, total) => done >= total
          )
        })
        const removed = outcomes.filter((outcome) => outcome.ok)
        // Failures first, so a long report trimmed to fit still shows what was kept and why.
        const listed = [...outcomes.filter((outcome) => !outcome.ok), ...removed].slice(0, MAX_OUTCOMES)
        const report = {
          at: Date.now(),
          outcomes: listed,
          total: outcomes.length,
          removed: removed.length,
          freedBytes: removed.reduce((sum, outcome) => sum + outcome.freedBytes, 0)
        }
        await orca.storage.set(LAST_CLEAN, report)
        // Only a small notice: the report itself is read with orchard.state.
        orca.panels.post('orchard.cleaned', { at: report.at, removed: report.removed, total: report.total })
        orca.log(`clean: ${outcomes.filter((outcome) => outcome.ok).length}/${outcomes.length} removed`)
        void checkDisk()
      } catch (error) {
        orca.panels.post('orchard.failed', { task: 'clean', message: String(error) })
      } finally {
        busy = null
      }
      // Show what is left.
      await runScan()
    })()
    return { started: true, count: items.length }
  })
}
