// The panel ↔ worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { CleanOutcome, DiskReading, ScanResult } from './model'

export type BusyTask = 'scan' | 'clean' | null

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
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    'orchard.progress': { task: 'scan' | 'clean'; message: string; done: number; total: number }
    /** A scan finished; ask orchard.state for the result. */
    'orchard.scanned': { scannedAt: number; count: number }
    /** A clean finished; ask orchard.state for the report. */
    'orchard.cleaned': { at: number; removed: number; total: number }
    'orchard.failed': { task: 'scan' | 'clean'; message: string }
  }
}
