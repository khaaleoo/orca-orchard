// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
import { defineCheck } from 'orca/testing'

const NOW = Date.now()
const GB = 1024 ** 3

const item = (path: string, extra: Record<string, unknown>) => ({
  kind: 'external',
  path,
  key: path,
  name: path.split('/').pop() ?? path,
  repo: '/r/app',
  project: 'app',
  branch: 'feature',
  orcaId: null,
  sizeBytes: GB,
  lastActiveAt: NOW - 10 * 86_400_000,
  dirtyFiles: 0,
  unpushed: 0,
  merged: true,
  baseRef: 'origin/main',
  locked: false,
  running: 0,
  preciousIgnored: [],
  agentActive: false,
  strayReason: null,
  blockers: [],
  suggested: true,
  ...extra
})

export default defineCheck({
  fresh: {},
  scanned: {
    storage: {
      lastScan: {
        scannedAt: NOW,
        roots: ['/Users/me/orca/workspaces'],
        warnings: [],
        durationMs: 4200,
        items: [
          item('/Users/me/orca/workspaces/app/merged', {}),
          item('/Users/me/orca/workspaces/app/dirty', { dirtyFiles: 2, blockers: ['dirty'], suggested: false }),
          item('/Users/me/orca/workspaces/app/empty', { kind: 'stray', strayReason: 'empty', sizeBytes: 0 })
        ]
      }
    }
  }
})
