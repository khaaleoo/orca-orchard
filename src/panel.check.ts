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

const scan = {
  scannedAt: NOW,
  roots: ['/Users/me/orca/workspaces'],
  warnings: [],
  durationMs: 4200,
  items: [
    item('/Users/me/orca/workspaces/app/merged', {}),
    item('/Users/me/orca/workspaces/app/dirty', {
      dirtyFiles: 2,
      blockers: ['dirty'],
      suggested: false,
      deps: { folders: ['node_modules', 'dist'], sizes: [GB, GB / 4], bytes: 1.25 * GB, sharedBytes: 0 }
    }),
    item('/Users/me/orca/workspaces/app/empty', { kind: 'stray', strayReason: 'empty', sizeBytes: 0 })
  ]
}

const docker = {
  status: 'ready',
  checkedAt: NOW,
  context: 'desktop-linux',
  message: null,
  cache: { count: 277, totalBytes: 13 * GB, freeBytes: 7 * GB },
  images: {
    count: 35,
    freeCount: 2,
    freeBytes: 18 * GB,
    recent: 1,
    free: [
      { name: 'web-app:old', sizeBytes: 15 * GB, createdAt: NOW - 9 * 86_400_000, inUse: false },
      { name: 'node:20', sizeBytes: 3 * GB, createdAt: NOW - 90 * 86_400_000, inUse: false }
    ]
  },
  volumes: {
    count: 2,
    totalBytes: 21 * GB,
    unusedCount: 1,
    unusedBytes: 6 * GB,
    largest: [
      { name: 'app_pgdata', sizeBytes: 15 * GB, createdAt: null, inUse: true },
      { name: 'old_pgdata', sizeBytes: 6 * GB, createdAt: null, inUse: false }
    ]
  }
}

export default defineCheck({
  fresh: {},
  scanned: { storage: { lastScan: scan, docker: { ...docker, status: 'missing' } } },
  worktrees: { storage: { lastScan: scan, docker: { ...docker, cache: { ...docker.cache, freeBytes: 0 }, images: { ...docker.images, freeBytes: 0 } } } },
  docker: {
    storage: { lastScan: scan, docker, lastDockerClean: { at: NOW, ok: true, freedBytes: GB, lines: ['Build cache: cleaned'] } }
  },
  dockerStopped: { storage: { lastScan: scan, docker: { ...docker, status: 'stopped' } } }
})
