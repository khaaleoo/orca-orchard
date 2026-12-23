// The panel ↔ worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { CleanOutcome, DepsReport, DiskReading, DockerCleanReport, DockerTarget, DockerUsage, ScanResult, SweepReport } from './model'

export type BusyTask = 'scan' | 'clean' | null

/** Docker work runs beside scans and cleans, so it has its own state. */
export type DockerTask = 'read' | 'clean' | null

export type CleanReport = {
  at: number
  /** Kept items first; at most 500 are listed. */
  outcomes: CleanOutcome[]
  total: number
  removed: number
  freedBytes: number
}

export type OrchardState = {
  busy: BusyTask
  last: ScanResult | null
  lastClean: CleanReport | null
  /** The fullest watched disk at the last check, or null before the first one. */
  disk: DiskReading | null
  /** The alert threshold in percent; 0 when alerts are off. */
  diskAlertPercent: number
  /** Docker's disk use at the last look, or null before the first one. */
  docker: DockerUsage | null
  dockerBusy: DockerTask
  lastDockerClean: DockerCleanReport | null
  /** The idle days setting, which "Clean safe items" goes by. */
  idleDays: number
  lastSweep: SweepReport | null
  lastDepsClean: DepsReport | null
}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    /** The last scan, the last clean, and what the worker is doing now. */
    'orchard.state': { input: Record<string, never>; output: OrchardState }
    /** Starts a scan in the background; false when one is already running. */
    'orchard.scan': { input: Record<string, never>; output: { started: boolean } }
    /** Starts cleaning the items with these keys from the last scan, each checked again first. */
    'orchard.clean': { input: { keys: string[] }; output: { started: boolean; count: number } }
    /**
     * "Clean safe items": the picked keys that pass the stricter one-press rules, plus the build
     * cache when asked. Never images or volumes.
     */
    'orchard.sweep': { input: { keys: string[]; cache: boolean }; output: { started: boolean } }
    /**
     * Deletes the dependency and build folders of these worktrees, as the scan with this time listed
     * them; refused when another scan has replaced it.
     */
    'orchard.cleanDeps': { input: { keys: string[]; scannedAt: number }; output: { started: boolean } }
    /** Reads Docker's disk use again in the background. */
    'orchard.docker': { input: Record<string, never>; output: { started: boolean } }
    /** Prunes build cache and/or unused images in the background; volumes cannot be asked for. */
    'orchard.dockerClean': { input: { targets: DockerTarget[] }; output: { started: boolean } }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    'orchard.progress': { task: 'scan' | 'clean'; message: string; done: number; total: number }
    /** A scan finished; ask orchard.state for the result. */
    'orchard.scanned': { scannedAt: number; count: number }
    /** A clean finished; ask orchard.state for the report. */
    'orchard.cleaned': { at: number; removed: number; total: number }
    /** Docker's numbers changed or a Docker clean finished; ask orchard.state. */
    'orchard.dockerChanged': { at: number }
    'orchard.failed': { task: 'scan' | 'clean'; message: string }
  }
}
