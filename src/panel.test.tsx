import { assert, mockHost, mount, test } from 'orca/testing'
import { classify, type DockerUsage, type ItemFacts, type ScanResult } from './model'
import * as panel from './panel'

const NOW = Date.now()
const NO_DOCKER = { docker: null, dockerBusy: null, lastDockerClean: null, idleDays: 7, lastSweep: null, lastDepsClean: null }
const GB = 1024 ** 3

function item(overrides: Partial<ItemFacts>) {
  return classify(
    {
      kind: 'external',
      path: '/w/app/x',
      name: 'x',
      repo: '/r/app',
      project: 'app',
      branch: 'x',
      orcaId: null,
      sizeBytes: GB,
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
    },
    NOW
  )
}

const scanResult: ScanResult = {
  scannedAt: NOW,
  roots: ['/w'],
  warnings: [],
  durationMs: 1200,
  items: [
    item({ path: '/w/app/merged', name: 'merged', merged: true, sizeBytes: 2 * GB }),
    item({ path: '/w/app/dirty', name: 'dirty', dirtyFiles: 3 }),
    item({ path: '/w/app/orca', name: 'orca', kind: 'orca', orcaId: 'o1', merged: true }),
    item({ path: '/w/app/empty', name: 'empty', kind: 'stray', strayReason: 'empty', sizeBytes: 0, dirtyFiles: null, unpushed: null }),
    item({ path: '/w/app/fresh', name: 'fresh' })
  ]
}

test('shows what it found and suggests only safe, worthwhile items', async () => {
  const host = mockHost({
    requests: {
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER }),
      'orchard.scan': () => ({ started: true })
    }
  })
  const view = await mount(panel, { host })
  const labels = (view.find({ label: 'Show' })?.props.options as { label: string }[]).map((option) => option.label)
  assert.deepEqual(labels.slice(0, 2), ['Suggested · 3 · 3.0 GB', 'Everything · 5 · 5.0 GB'])
  assert.ok(labels.includes('Kept (unsafe) · 1 · 1.0 GB'))
  assert.equal(labels.some((label) => label.startsWith('Agent scratch')), false, 'empty kinds are left out')
  const table = view.find({ type: 'Table' })
  assert.ok(table)
  assert.deepEqual(view.rowsOf(table), ['/w/app/merged', '/w/app/orca', '/w/app/empty'])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('selects the suggestions, asks to confirm, then sends exactly those keys', async () => {
  const sent: string[][] = []
  const host = mockHost({
    requests: {
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER }),
      'orchard.scan': () => ({ started: true }),
      'orchard.clean': ({ keys }) => {
        sent.push(keys)
        return { started: true, count: keys.length }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.press({ text: 'Select suggested' })
  await view.press({ text: /^Clean 3 · 3\.0 GB$/ })
  assert.ok(view.find({ text: /Clean 3 item\(s\), 3\.0 GB\?/ }), 'confirmation shown')
  assert.ok(view.find({ text: /Orca workspace\(s\): removed by Orca/ }))
  assert.ok(view.find({ text: /stray folder\(s\): moved to the Trash/ }))
  assert.deepEqual(sent, [], 'nothing sent before confirming')
  await view.press({ text: 'Clean now' })
  assert.deepEqual(sent, [['/w/app/merged', '/w/app/orca', '/w/app/empty']])
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a blocked row cannot be selected or cleaned', async () => {
  const sent: string[][] = []
  const host = mockHost({
    requests: {
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER }),
      'orchard.clean': ({ keys }) => {
        sent.push(keys)
        return { started: true, count: keys.length }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'Show' }, 'blocked')
  const table = view.find({ type: 'Table' })
  assert.ok(table)
  assert.deepEqual(view.rowsOf(table), ['/w/app/dirty'])
  await assert.rejects(async () => view.selectRows(table, ['/w/app/dirty']), /no enabled row/)
  const button = view.find({ role: 'button', text: 'Clean' })
  assert.ok(button, 'the clean button has no count')
  assert.equal(button.props.disabled, true)
  assert.deepEqual(sent, [])
  await view.unmount()
})

test('scans on open when there is no earlier scan, and shows progress', async () => {
  let scans = 0
  let stored: ScanResult | null = null
  const host = mockHost({
    requests: {
      'orchard.state': () => ({ busy: null, last: stored, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER }),
      'orchard.scan': () => {
        scans += 1
        return { started: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.equal(scans, 1)
  await view.post('orchard.progress', { task: 'scan', message: 'Measuring disk use', done: 3, total: 6 })
  assert.ok(view.find({ label: 'Measuring disk use' }))
  stored = scanResult
  await view.post('orchard.scanned', { scannedAt: scanResult.scannedAt, count: scanResult.items.length })
  assert.ok(view.find({ type: 'Table' }))
  await view.unmount()
})

const usage: DockerUsage = {
  status: 'ready',
  checkedAt: NOW,
  context: 'desktop-linux',
  message: null,
  cache: { count: 9, totalBytes: 12 * GB, freeBytes: 7 * GB },
  images: {
    count: 35,
    freeCount: 2,
    freeBytes: 18 * GB,
    recent: 1,
    free: [
      { name: 'app:old', sizeBytes: 15 * GB, createdAt: NOW - 9e8, inUse: false },
      { name: 'node:20', sizeBytes: 3 * GB, createdAt: NOW - 9e9, inUse: false }
    ]
  },
  volumes: { count: 2, totalBytes: 20 * GB, unusedCount: 1, unusedBytes: 5 * GB, largest: [{ name: 'pgdata', sizeBytes: 15 * GB, createdAt: null, inUse: true }] }
}

function dockerHost(docker: DockerUsage, sent: string[][] = []) {
  return mockHost({
    requests: {
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER, docker }),
      'orchard.docker': () => ({ started: true }),
      'orchard.dockerClean': ({ targets }) => {
        sent.push(targets)
        return { started: true }
      }
    }
  })
}

test('the Docker tab starts with build cache only, and cleans what is ticked after confirming', async () => {
  const sent: string[][] = []
  const view = await mount(panel, { host: dockerHost(usage, sent) })
  assert.ok(view.find({ label: 'Docker · 25 GB' }), 'the tab says how much it can free')
  assert.ok(view.find({ text: 'Clean Docker · 7.0 GB' }), 'opens on the tab with the most to clean')
  await view.toggle({ label: /^Unused images/ })
  await view.press({ text: 'Clean Docker · 25 GB' })
  assert.deepEqual(sent, [], 'nothing sent before confirming')
  assert.ok(view.find({ text: /Volumes are not touched/ }))
  await view.press({ text: 'Clean Docker now' })
  assert.deepEqual(sent, [['cache', 'images']])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('no Docker tab without Docker, and a calm note when it is stopped', async () => {
  const missing = await mount(panel, { host: dockerHost({ ...usage, status: 'missing' }) })
  assert.equal(missing.find({ type: 'Tabs' }), null)
  assert.ok(missing.find({ type: 'Table' }))
  await missing.unmount()
  const stopped = await mount(panel, { host: dockerHost({ ...usage, status: 'stopped' }) })
  assert.ok(stopped.find({ type: 'Table' }), 'opens on worktrees')
  await stopped.select({ label: 'What to clean' }, 'docker')
  assert.ok(stopped.find({ label: 'Docker is not running' }))
  assert.equal(stopped.find({ text: /Clean Docker/ }), null)
  await stopped.unmount()
})

test('one press covers both tabs, shows what goes and what stays, and sends only that', async () => {
  const sent: unknown[] = []
  const old = item({ path: '/w/app/old', name: 'old-one', merged: true, sizeBytes: 2 * GB, lastActiveAt: NOW - 9 * 86_400_000 })
  let started = true
  const host = mockHost({
    requests: {
      'orchard.state': () => ({
        busy: null, last: { ...scanResult, items: [...scanResult.items, old] }, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER, docker: usage
      }),
      'orchard.docker': () => ({ started: true }),
      'orchard.sweep': (input) => {
        sent.push(input)
        return { started }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.post('orchard.dockerChanged', { at: NOW })
  // 2 GB old worktree + 7 GB cache; the merged ones touched today and the 18 GB of images are left out.
  await view.press({ text: 'Clean safe items · 9.0 GB' })
  assert.deepEqual(sent, [], 'nothing sent before confirming')
  assert.ok(view.find({ text: /1 worktree item untouched for 7 days, 2\.0 GB: old-one/ }))
  assert.ok(view.find({ text: /images, volumes, and anything changed, unpushed, recent or in use stay/ }))
  started = false
  await view.press({ text: 'Clean safe items now' })
  assert.deepEqual(sent, [{ keys: ['/w/app/old'], cache: true }])
  assert.ok(view.find({ text: /Nothing was cleaned/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('no one-press button when nothing qualifies', async () => {
  const view = await mount(panel, { host: dockerHost({ ...usage, status: 'stopped' }) })
  assert.equal(view.find({ text: /Clean safe items/ }), null)
  await view.unmount()
})

test('dependencies: kept worktrees are offered, only idle ones start ticked, and it asks first', async () => {
  const sent: unknown[] = []
  const deps = (bytes: number) => ({ folders: ['node_modules', 'dist'], sizes: [bytes, 0], bytes, sharedBytes: 0 })
  const idle = item({ path: '/w/app/idle', name: 'idle', dirtyFiles: 2, lastActiveAt: NOW - 9 * 86_400_000, deps: deps(GB) })
  const today = item({ path: '/w/app/today', name: 'today', unpushed: 1, deps: deps(2 * GB) })
  const inUse = item({ path: '/w/app/in-use', name: 'in-use', running: 1, lastActiveAt: NOW - 9 * 86_400_000, deps: deps(4 * GB) })
  const last = { ...scanResult, items: [idle, today, inUse] }
  const host = mockHost({
    requests: {
      'orchard.state': () => ({ busy: null, last, lastClean: null, disk: null, diskAlertPercent: 80, ...NO_DOCKER }),
      'orchard.docker': () => ({ started: true }),
      'orchard.cleanDeps': (input) => {
        sent.push(input)
        return { started: true }
      }
    }
  })
  const view = await mount(panel, { host })
  try {
    assert.equal(view.find({ text: /Clean safe items/ }), null, 'not part of the one-press clean')
    assert.ok(view.find({ label: 'Dependencies and builds · 3.0 GB' }) ?? view.find({ text: /Dependencies and builds · 3\.0 GB/ }))
    await view.toggle({ type: 'Collapsible' })
    const table = view.find({ label: 'Worktrees with dependencies' })
    assert.ok(table)
    assert.deepEqual(table.props.selected, ['/w/app/idle'])
    await assert.rejects(async () => view.selectRows(table, ['/w/app/in-use']), /no enabled row/)
    assert.deepEqual(view.rowsOf(table), ['/w/app/idle', '/w/app/in-use', '/w/app/today'], 'the ticked one is on top')
    await view.press({ text: 'Delete in 1 worktree · 1.0 GB' })
    assert.equal(view.find({ label: 'Worktrees with dependencies' }), null, 'the question takes the place of the list')
    assert.deepEqual(sent, [])
    assert.deepEqual(view.rowsOf(view.find({ label: 'Folders to delete' })!), ['/w/app/idle/node_modules', '/w/app/idle/dist'])
    assert.ok(view.find({ text: /Reinstall and rebuild/ }))
    await view.press({ text: 'Delete folders now' })
    assert.deepEqual(sent, [{ keys: ['/w/app/idle'], scannedAt: last.scannedAt }])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    // Its timer would keep the test run alive after a failure.
    await view.unmount()
  }
})
