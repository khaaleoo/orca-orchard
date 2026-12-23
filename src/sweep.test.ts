// "Clean safe items" removes things nobody looked at one by one, so these tests are about what stays.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { clean } from './clean'
import { classify, DAY_MS, sweepable, type Item, type ItemFacts } from './model'
import { scan } from './scan'
import * as worker from './worker'

process.env.ORCHARD_DOCKER = '/nonexistent/docker'

const NOW = Date.now()
const LONG_AGO = new Date(NOW - 30 * DAY_MS)

const item = (extra: Partial<ItemFacts> = {}, idleDays = 7) =>
  classify(
    {
      kind: 'external', path: '/w/app/x', name: 'x', repo: '/r/app', project: 'app', branch: 'x', orcaId: null, sizeBytes: 1,
      lastActiveAt: NOW - 8 * DAY_MS, dirtyFiles: 0, unpushed: 0, merged: true, baseRef: 'origin/main', locked: false, running: 0,
      preciousIgnored: [], agentActive: false, strayReason: null, ...extra
    },
    NOW,
    { idleDays, keepIgnored: false }
  )

test('one press takes only what has been quiet for the idle days, merged or not', () => {
  assert.equal(sweepable(item(), NOW, 7), true)
  const fresh = item({ lastActiveAt: NOW - DAY_MS })
  assert.equal(fresh.suggested, true, 'a merged one is suggested at once')
  assert.equal(sweepable(fresh, NOW, 7), false, 'but it may be a worktree just made to start work in')
  assert.equal(sweepable(item({ lastActiveAt: null }), NOW, 7), false)
  // Idle days of 0 still leaves today's work alone.
  assert.equal(sweepable(item({ lastActiveAt: NOW - 1000 }, 0), NOW, 0), false)
})

test('one press never takes blocked items, ignored files, or folders that may be unplugged', () => {
  for (const extra of [{ dirtyFiles: 1 }, { unpushed: 1, merged: false }, { running: 1 }, { running: -1 }, { locked: true }, { agentActive: true }, { submoduleWork: ['lib: stash'] }]) {
    assert.equal(sweepable(item(extra), NOW, 7), false, JSON.stringify(extra))
  }
  const env = item({ preciousIgnored: ['.env'] })
  assert.equal(env.suggested, true, 'the setting is off here')
  assert.equal(sweepable(env, NOW, 7), false)
  assert.equal(sweepable({ ...item(), preciousIgnored: undefined } as unknown as Item, NOW, 7), false, 'an old scan without the field')
  assert.equal(sweepable(item({ kind: 'stray', strayReason: 'no-git' }), NOW, 7), false)
  assert.equal(sweepable(item({ kind: 'prunable' }), NOW, 7), true)
  assert.equal(sweepable(item({ kind: 'prunable', path: '/Volumes/SSD/app/x' }), NOW, 7), false)
  assert.equal(sweepable(item({ kind: 'prunable', branch: null }), NOW, 7), false)
})

/** A repository from a month ago: `old` and `env` untouched since, `fresh` made just now. */
function agedRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orchard-sweep-')))
  const repo = join(base, 'repos', 'app')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: LONG_AGO.toISOString(), GIT_COMMITTER_DATE: LONG_AGO.toISOString() }
    })
  mkdirSync(repo, { recursive: true })
  git(base, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', join(base, 'origin.git'))
  git(repo, 'push', '-q', '-u', 'origin', 'main')
  const paths = { old: join(base, 'wt', 'old'), env: join(base, 'wt', 'env'), fresh: join(base, 'wt', 'fresh') }
  for (const [name, path] of Object.entries(paths)) {
    git(repo, 'worktree', 'add', '-q', '-b', name, path, 'main')
  }
  writeFileSync(join(paths.env, '.env'), 'SECRET=1\n')
  const age = (name: 'old' | 'env') => {
    utimesSync(join(repo, '.git', 'worktrees', name, 'index'), LONG_AGO, LONG_AGO)
    utimesSync(paths[name], LONG_AGO, LONG_AGO)
  }
  age('old')
  age('env')
  const find = async () => {
    const result = await scan({
      orca: { workspaces: [], projectRepos: [{ path: repo, name: 'app' }], truncated: false },
      extraRoots: [], extraRepos: [], includeOrca: true
    })
    return (path: string) => result.items.find((one) => one.path === path) as Item
  }
  return { repo, paths, find, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

test('a worktree used again after the scan stays, though a normal clean would take it', async () => {
  const fx = agedRepo()
  try {
    const old = (await fx.find())(fx.paths.old)
    assert.equal(sweepable(old, Date.now(), 7), true, 'scanning must not make it look used')
    const now = new Date()
    utimesSync(join(fx.repo, '.git', 'worktrees', 'old', 'index'), now, now)
    const [kept] = await clean([old], { deleteMergedBranches: false, onlyQuiet: true })
    assert.match(kept?.message ?? '', /used recently/)
    assert.equal(existsSync(fx.paths.old), true)
    utimesSync(join(fx.repo, '.git', 'worktrees', 'old', 'index'), LONG_AGO, LONG_AGO)
    const [removed] = await clean([old], { deleteMergedBranches: false, onlyQuiet: true })
    assert.equal(removed?.ok, true)
    assert.equal(existsSync(fx.paths.old), false)
  } finally {
    fx.cleanup()
  }
})

test('an Orca workspace opened after the scan stays', async () => {
  const fx = agedRepo()
  try {
    const old = { ...(await fx.find())(fx.paths.old), kind: 'orca' as const, orcaId: 'identity:x' }
    let called = 0
    const orcaCli = async () => {
      called += 1
      return { code: 0, stdout: '', stderr: '' }
    }
    const options = { deleteMergedBranches: false, onlyQuiet: true, orcaCli, agentActive: async () => false }
    const [kept] = await clean([old], { ...options, orcaActivityAt: async () => Date.now() })
    assert.match(kept?.message ?? '', /used recently/)
    assert.equal(called, 0)
    await clean([old], { ...options, orcaActivityAt: async () => null })
    assert.equal(called, 1)
  } finally {
    fx.cleanup()
  }
})

test('one press through the worker: takes the old worktree and the cache, nothing else', async () => {
  const fx = agedRepo()
  const dir = mkdtempSync(join(tmpdir(), 'orchard-docker-'))
  const fake = join(dir, 'docker')
  const log = join(dir, 'log')
  const df = JSON.stringify({
    Images: [{ ID: 'i', Repository: 'app', Tag: 'old', Containers: '0', CreatedAt: '2020-01-01 00:00:00 +0000 UTC', Size: '9GB', UniqueSize: '9GB' }],
    Volumes: [{ Name: 'pgdata', Links: '0', Size: '5GB' }],
    BuildCache: [{ ID: 'a', InUse: 'false', Shared: 'false', Size: '2GB' }]
  })
  writeFileSync(
    fake,
    `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  'context show') echo here ;;
  'context inspect'*) echo unix:///var/run/docker.sock ;;
  *'system df'*) echo '${df}' ;;
  *'builder prune'*) echo 'Total: 2GB' ;;
esac
`
  )
  chmodSync(fake, 0o755)
  process.env.ORCHARD_DOCKER = fake
  const until = async (ready: () => Promise<boolean>) => {
    for (let tries = 0; !(await ready()); tries += 1) {
      assert.ok(tries < 600, 'timed out')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  try {
    const host = mockHost({
      // The .env rule is turned off on purpose: one press must keep it anyway.
      settings: { diskAlertPercent: 0, keepIgnored: false, extraRepos: fx.repo },
      results: { 'workspace.list': { workspaces: [], truncated: false }, 'project.list': { projects: [], truncated: false } }
    })
    const mounted = await mountWorker(worker, { host })
    const state = () => mounted.request('orchard.state', {})
    await mounted.request('orchard.docker', {})
    await mounted.request('orchard.scan', {})
    assert.deepEqual(await mounted.request('orchard.sweep', { keys: [fx.paths.old], cache: true }), { started: false }, 'not during a scan')
    await until(async () => (await state()).busy === null && (await state()).dockerBusy === null)

    // Ask for everything, as a stale or broken panel might.
    const everything = [...Object.values(fx.paths), fx.repo]
    assert.deepEqual(await mounted.request('orchard.sweep', { keys: everything, cache: true }), { started: true })
    assert.deepEqual(await mounted.request('orchard.sweep', { keys: everything, cache: true }), { started: false }, 'one at a time')
    await until(async () => (await state()).lastSweep !== null && (await state()).busy === null && (await state()).dockerBusy === null)

    const { lastSweep } = await state()
    assert.deepEqual([lastSweep?.removed, lastSweep?.total, lastSweep?.cacheOk], [1, 1, true])
    assert.deepEqual([existsSync(fx.paths.old), existsSync(fx.paths.env), existsSync(fx.paths.fresh), existsSync(fx.repo)], [false, true, true, true])
    assert.equal(readFileSync(join(fx.paths.env, '.env'), 'utf8'), 'SECRET=1\n')
    const prunes = readFileSync(log, 'utf8').split('\n').filter((line) => / (prune|rm|rmi|volume)\b/.test(line))
    assert.deepEqual(prunes, ['--context here builder prune --force'])
    assert.deepEqual(await mounted.request('orchard.sweep', { keys: [fx.paths.fresh, fx.paths.env], cache: false }), { started: false })
    assert.deepEqual(mounted.refusals, [])
    await mounted.deactivate()
  } finally {
    process.env.ORCHARD_DOCKER = '/nonexistent/docker'
    rmSync(dir, { recursive: true, force: true })
    fx.cleanup()
  }
})
