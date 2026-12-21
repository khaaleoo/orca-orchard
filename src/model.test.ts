import { assert, test } from 'orca/testing'
import { classify, DAY_MS, decideDiskAlert, describeItem, diskTone, formatBytes, NO_DISK_ALERT, type DiskReading, type ItemFacts } from './model'

const NOW = 1_800_000_000_000

function facts(overrides: Partial<ItemFacts>): ItemFacts {
  return {
    kind: 'external',
    path: '/tmp/x/y/wt',
    name: 'wt',
    repo: '/tmp/x/repo',
    project: 'repo',
    branch: 'feature',
    orcaId: null,
    sizeBytes: 1024,
    lastActiveAt: NOW,
    dirtyFiles: 0,
    unpushed: 0,
    merged: false,
    baseRef: 'origin/main',
    locked: false,
    running: 0,
    preciousIgnored: [],
    agentActive: false,
    strayReason: null,
    ...overrides
  }
}

test('a clean, pushed, recently used worktree is safe but not suggested', () => {
  const item = classify(facts({}), NOW)
  assert.deepEqual(item.blockers, [])
  assert.equal(item.suggested, false)
})

test('merged worktrees are suggested at once; idle ones after the threshold', () => {
  assert.equal(classify(facts({ merged: true }), NOW).suggested, true)
  assert.equal(classify(facts({ lastActiveAt: NOW - 8 * DAY_MS }), NOW).suggested, true)
  assert.equal(classify(facts({ lastActiveAt: NOW - 6 * DAY_MS }), NOW).suggested, false)
})

test('changes, unpushed commits, locks, processes and agents each block', () => {
  assert.deepEqual(classify(facts({ dirtyFiles: 3, merged: true }), NOW).blockers, ['dirty'])
  assert.deepEqual(classify(facts({ unpushed: 2 }), NOW).blockers, ['unpushed'])
  assert.deepEqual(classify(facts({ locked: true }), NOW).blockers, ['locked'])
  assert.deepEqual(classify(facts({ running: 1 }), NOW).blockers, ['running'])
  assert.deepEqual(classify(facts({ agentActive: true }), NOW).blockers, ['agent-active'])
  assert.equal(classify(facts({ dirtyFiles: 1, lastActiveAt: 0 }), NOW).suggested, false)
})

test('unpushed commits the base branch already has do not block', () => {
  assert.deepEqual(classify(facts({ unpushed: 4, merged: true }), NOW).blockers, [])
})

test('unknown Git state blocks', () => {
  assert.deepEqual(classify(facts({ dirtyFiles: null }), NOW).blockers, ['git-error'])
})

test('missing folders are suggested; only empty strays are suggested', () => {
  assert.equal(classify(facts({ kind: 'prunable', dirtyFiles: null, unpushed: null }), NOW).suggested, true)
  const stray = (strayReason: ItemFacts['strayReason']) =>
    classify(facts({ kind: 'stray', strayReason, dirtyFiles: null, unpushed: null, lastActiveAt: 0 }), NOW)
  assert.equal(stray('empty').suggested, true)
  assert.equal(stray('no-git').suggested, false)
  assert.equal(stray('broken-git-link').suggested, false)
  assert.deepEqual(stray('no-git').blockers, [])
})

test('describes why an item stays or what it is', () => {
  assert.equal(describeItem(classify(facts({ dirtyFiles: 3 }), NOW)), '3 uncommitted')
  assert.equal(describeItem(classify(facts({ merged: true }), NOW)), 'in origin/main · clean')
  assert.equal(describeItem(classify(facts({ kind: 'stray', strayReason: 'empty', dirtyFiles: null, unpushed: null }), NOW)), 'empty')
})

test('formats sizes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(1.8 * 1024 ** 3), '1.8 GB')
  assert.equal(formatBytes(null), '…')
})

test('disk alerts: once on crossing, again when 5 points worse or a day later, re-armed below', () => {
  const at = (percent: number): DiskReading => ({ mount: '/', totalBytes: 100, freeBytes: 100 - percent, percent, checkedAt: NOW })
  const below = decideDiskAlert(at(79), 80, NO_DISK_ALERT, NOW)
  assert.equal(below.notify, false)
  const first = decideDiskAlert(at(80), 80, NO_DISK_ALERT, NOW)
  assert.equal(first.notify, true)
  assert.equal(decideDiskAlert(at(82), 80, first.state, NOW + 60_000).notify, false, 'no repeat a minute later')
  assert.equal(decideDiskAlert(at(85), 80, first.state, NOW + 60_000).notify, true, '5 points worse')
  assert.equal(decideDiskAlert(at(81), 80, first.state, NOW + DAY_MS).notify, true, 'daily reminder')
  // Hovering just under the threshold keeps the alert armed-off; 2 points under re-arms it.
  assert.deepEqual(decideDiskAlert(at(79), 80, first.state, NOW).state, first.state)
  assert.deepEqual(decideDiskAlert(at(77), 80, first.state, NOW).state, NO_DISK_ALERT)
  assert.equal(decideDiskAlert(at(99), 0, NO_DISK_ALERT, NOW).notify, false, '0 turns alerts off')
})

test('disk tone in the status bar', () => {
  assert.equal(diskTone(70, 80), 'neutral')
  assert.equal(diskTone(80, 80), 'warning')
  assert.equal(diskTone(90, 80), 'danger')
  assert.equal(diskTone(95, 90), 'danger')
  assert.equal(diskTone(99, 0), 'neutral')
})
