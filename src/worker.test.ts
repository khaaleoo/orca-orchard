import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildFixture } from './test-fixture'
import type { ScanResult } from './model'
import * as main from './worker'

// No test here may reach the real Docker of the machine it runs on.
process.env.ORCHARD_DOCKER = '/nonexistent/docker'

async function waitFor<T>(read: () => T | undefined, ms = 60_000): Promise<T> {
  const until = Date.now() + ms
  for (;;) {
    const value = read()
    if (value !== undefined) {
      return value
    }
    if (Date.now() > until) {
      throw new Error('timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

test('scans Orca local workspaces in the background and stores the result', async () => {
  const fx = buildFixture()
  try {
    const host = mockHost({
      settings: { idleDays: 7, includeOrca: true, extraRoots: '', extraRepos: '', deleteMergedBranches: false },
      results: {
        'workspace.list': {
          workspaces: [
            {
              id: 'identity:wt2:local:test-orca-ws',
              kind: 'worktree',
              name: 'orca-ws',
              project: 'app',
              projectId: 'repo-1',
              path: fx.paths.orca,
              branch: 'orca-ws',
              hostId: 'local',
              status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: null }
            },
            // Workspaces on other hosts are left out.
            { id: 'ssh-1', kind: 'worktree', name: 'remote', project: 'app', projectId: 'x', path: '/srv/remote', branch: 'r', hostId: 'ssh:box' }
          ],
          truncated: false
        },
        'project.list': {
          projects: [
            { id: 'repo-1', name: 'app', kind: 'git', hostId: 'local', path: fx.repo },
            { id: 'x', name: 'remote', kind: 'git', hostId: 'ssh:box', path: '/srv/repo' }
          ],
          truncated: false
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const first = await worker.request('orchard.state', {})
    assert.deepEqual([first.busy, first.last, first.lastClean, first.diskAlertPercent], [null, null, null, 80])
    assert.deepEqual(await worker.request('orchard.scan', {}), { started: true })
    assert.deepEqual(await worker.request('orchard.scan', {}), { started: false }, 'one scan at a time')

    const scanned = await waitFor(() => worker.posts.find((post) => post.event === 'orchard.scanned'))
    const state0 = await worker.request('orchard.state', {})
    const result = state0.last as ScanResult
    assert.equal((scanned.payload as { count: number }).count, result.items.length, 'the post is only a small notice')
    assert.equal(result.items.find((item) => item.path === fx.paths.orca)?.kind, 'orca')
    assert.equal(result.items.some((item) => item.path.startsWith('/srv')), false)
    assert.ok(worker.posts.some((post) => post.event === 'orchard.progress'))
    const state = await worker.request('orchard.state', {})
    assert.equal(state.last?.items.length, result.items.length)

    // Clean ignores keys that are blocked in the stored scan.
    const dirty = result.items.find((item) => item.path === fx.paths.dirty)
    assert.ok(dirty && dirty.blockers.length > 0)
    assert.deepEqual(await worker.request('orchard.clean', { keys: [dirty.key] }), { started: false, count: 0 })
    assert.equal(existsSync(fx.paths.dirty), true)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fx.cleanup()
  }
})

test('trims an answer that would pass the 1 MiB request limit, keeping the largest items', () => {
  const big = {
    scannedAt: 1,
    roots: [],
    warnings: [],
    durationMs: 1,
    items: Array.from({ length: 3000 }, (_, index) => ({ key: `/w/${index}`, path: `/w/${index}`, sizeBytes: index, pad: 'x'.repeat(400) }))
  } as unknown as ScanResult
  const fitted = main.fitAnswer(big)
  assert.ok(JSON.stringify(fitted).length <= 900 * 1024)
  assert.ok(fitted.items.length > 1000 && fitted.items.length < 3000)
  assert.equal(fitted.items[0]?.sizeBytes, 2999)
  assert.match(fitted.warnings.at(-1) ?? '', /largest of 3000/)
})

test('watches the disk: shows it in the status bar and notifies once past the threshold', async () => {
  // A 1% threshold is passed by any real disk, so the alert must fire on the first check.
  const host = mockHost({ settings: { diskAlertPercent: 1 } })
  const worker = await mountWorker(main, { host })
  await waitFor(() => (host.callsOf('notifications.show').length > 0 ? true : undefined), 20_000)
  const bar = host.callsOf('statusBar.update')[0] as { id: string; text: string; tone: string }
  assert.equal(bar.id, 'disk')
  assert.match(bar.text, /^Disk \d+%$/)
  const note = host.callsOf('notifications.show')[0] as { title: string; body: string }
  assert.match(note.title, /^Disk \d+% full$/)
  assert.match(note.body, /free of .* Open Orchard in the right sidebar/)
  const state = await worker.request('orchard.state', {})
  assert.ok(state.disk && state.disk.totalBytes > 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('the disk alert threshold is read safely', () => {
  assert.equal(main.diskThreshold(undefined), 80)
  assert.equal(main.diskThreshold('abc'), 80)
  assert.equal(main.diskThreshold(0), 0)
  assert.equal(main.diskThreshold(150), 99)
  assert.equal(main.diskThreshold(-5), 0)
})

test('cleans Docker through its own prune commands and never asks for volumes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchard-docker-'))
  const fake = join(dir, 'docker')
  const log = join(dir, 'log')
  const df = JSON.stringify({ Images: [], Volumes: [], BuildCache: [{ ID: 'a', InUse: 'false', Shared: 'false', Size: '2GB' }] })
  writeFileSync(
    fake,
    `#!/bin/sh
echo "$BUILDX_BUILDER|$*" >> '${log}'
case "$*" in
  'context show') echo here ;;
  'context inspect'*) echo unix:///var/run/docker.sock ;;
  *'system df'*) echo '${df}' ;;
  *'builder prune'*) printf 'ID\\nTotal:\\t2GB\\n' ;;
esac
`
  )
  chmodSync(fake, 0o755)
  process.env.ORCHARD_DOCKER = fake
  try {
    const worker = await mountWorker(main, { host: mockHost({ settings: { diskAlertPercent: 0 } }) })
    assert.deepEqual(await worker.request('orchard.dockerClean', { targets: ['cache'] }), { started: false }, 'nothing read yet')
    assert.deepEqual(await worker.request('orchard.docker', {}), { started: true })
    await waitFor(() => worker.posts.find((post) => post.event === 'orchard.dockerChanged'))
    assert.deepEqual(await worker.request('orchard.dockerClean', { targets: ['volumes'] as never }), { started: false })
    assert.deepEqual(await worker.request('orchard.dockerClean', { targets: ['cache'] }), { started: true })
    await waitFor(() => (worker.posts.filter((post) => post.event === 'orchard.dockerChanged').length > 1 ? true : undefined))
    const state = await worker.request('orchard.state', {})
    assert.equal(state.lastDockerClean?.freedBytes, 2e9)
    const calls = readFileSync(log, 'utf8')
    assert.match(calls, /^here\|--context here builder prune --force$/m)
    assert.equal(/volume|image prune/.test(calls), false)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    process.env.ORCHARD_DOCKER = '/nonexistent/docker'
    rmSync(dir, { recursive: true, force: true })
  }
})
