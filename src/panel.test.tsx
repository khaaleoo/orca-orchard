import { assert, mockHost, mount, test } from 'orca/testing'
import { classify, type ItemFacts, type ScanResult } from './model'
import * as panel from './panel'

const NOW = Date.now()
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
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80 }),
      'orchard.scan': () => ({ started: true })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /5 found · 5\.0 GB/ }))
  assert.ok(view.find({ text: /3 suggested · 3\.0 GB/ }))
  assert.ok(view.find({ text: /1 kept/ }))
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
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80 }),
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
      'orchard.state': () => ({ busy: null, last: scanResult, lastClean: null, disk: null, diskAlertPercent: 80 }),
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
      'orchard.state': () => ({ busy: null, last: stored, lastClean: null, disk: null, diskAlertPercent: 80 }),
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
  assert.ok(view.find({ text: /5 found/ }))
  await view.unmount()
})
