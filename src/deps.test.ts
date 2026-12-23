// "Delete folders" runs on worktrees holding unfinished work, so these tests are about what survives.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { cleanDeps, depsFacts, folderProblem, type DepsOptions } from './deps'
import { DAY_MS, depsBlockers, depsPreselected, isRemovableFolder, type Item } from './model'
import { scan } from './scan'
import * as worker from './worker'

process.env.ORCHARD_DOCKER = '/nonexistent/docker'

const LONG_AGO = new Date(Date.now() - 30 * DAY_MS)

function write(path: string, text = 'x'.repeat(5000)) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

/** A repository with one worktree full of unfinished work, dependencies and build output. */
function buildRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orchard-deps-')))
  const repo = join(base, 'repos', 'app')
  const wt = join(base, 'wt', 'busy')
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' })
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  write(join(repo, '.gitignore'), 'node_modules\ndist/\nbuild/\n.next/\n.env\nlocal-notes/\ntmp/\n_/\n')
  write(join(repo, 'src', 'index.js'), 'code\n')
  write(join(repo, 'packages', 'ui', 'package.json'), '{}\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  git(repo, 'worktree', 'add', '-q', '-b', 'busy', wt)
  write(join(wt, 'node_modules', 'left-pad', 'index.js'))
  write(join(wt, 'node_modules', '.package-lock.json'), '{}')
  write(join(wt, 'packages', 'ui', 'node_modules', 'dep', 'index.js'))
  write(join(wt, 'dist', 'app.js'))
  write(join(wt, 'local-notes', 'idea.md'))
  write(join(wt, 'tmp', 'notes.md'))
  write(join(wt, '.husky', '_', 'pre-commit'))
  write(join(wt, '.env'), 'SECRET=1\n')
  // Unfinished work: a commit nobody has, a change and an untracked file.
  write(join(wt, 'src', 'feature.js'), 'committed\n')
  git(wt, 'add', '.')
  git(wt, 'commit', '-q', '-m', 'local only')
  write(join(wt, 'src', 'index.js'), 'edited\n')
  write(join(wt, 'src', 'draft.js'), 'untracked\n')
  // The repository's own dependencies must never be offered.
  write(join(repo, 'node_modules', 'left-pad', 'index.js'))
  const find = async () => {
    const result = await scan({
      orca: { workspaces: [], projectRepos: [{ path: repo, name: 'app' }], truncated: false },
      extraRoots: [], extraRepos: [], includeOrca: true
    })
    assert.equal(result.items.some((item) => item.path === repo), false, 'the main checkout is never listed')
    return result.items.find((item) => item.path === wt) as Item
  }
  const assertWorkIntact = () => {
    assert.equal(readFileSync(join(wt, 'src', 'index.js'), 'utf8'), 'edited\n')
    assert.equal(readFileSync(join(wt, 'src', 'draft.js'), 'utf8'), 'untracked\n')
    assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'SECRET=1\n')
    assert.ok(existsSync(join(wt, 'local-notes', 'idea.md')) && existsSync(join(wt, 'tmp', 'notes.md')) && existsSync(join(wt, '.husky', '_', 'pre-commit')))
    assert.ok(existsSync(join(repo, 'node_modules', 'left-pad', 'index.js')), "the main checkout's dependencies stay")
  }
  return { base, repo, wt, git, find, assertWorkIntact, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}

type Repo = ReturnType<typeof buildRepo>
const withRepo = async (run: (fx: Repo) => Promise<void>) => {
  const fx = buildRepo()
  try {
    await run(fx)
  } finally {
    fx.cleanup()
  }
}
const quick: DepsOptions = { processes: async () => [], wait: async () => undefined }

test('deletes only dependency and build folders of a worktree with unfinished work', () =>
  withRepo(async (fx) => {
    const item = await fx.find()
    assert.ok(item.blockers.includes('dirty') && item.blockers.includes('unpushed'), 'a kept worktree')
    assert.deepEqual([...(item.deps?.folders ?? [])].sort(), ['dist', 'node_modules', 'packages/ui/node_modules'])
    assert.ok((item.deps?.bytes ?? 0) > 0 && (item.sizeBytes ?? 0) > (item.deps?.bytes ?? 0))
    const du = (path: string) => Number.parseInt(execFileSync('du', ['-sk', path], { encoding: 'utf8' }), 10) * 1024
    assert.equal(item.sizeBytes, du(fx.wt))
    assert.deepEqual(item.deps?.sizes, item.deps?.folders.map((folder) => du(join(fx.wt, folder))))
    assert.equal(item.deps?.sizes.reduce((sum, size) => sum + size, 0), item.deps?.bytes)
    const status = fx.git(fx.wt, 'status', '--porcelain')
    utimesSync(fx.wt, LONG_AGO, LONG_AGO)

    const report = await cleanDeps([item], quick)
    assert.deepEqual([report.cleaned, report.total, report.folders, report.estimatedBytes], [1, 1, 3, item.deps?.bytes])
    for (const folder of ['dist', 'node_modules', 'packages/ui/node_modules']) {
      assert.equal(existsSync(join(fx.wt, folder)), false, folder)
    }
    fx.assertWorkIntact()
    assert.equal(fx.git(fx.wt, 'status', '--porcelain'), status)
    assert.equal(Math.round(statSync(fx.wt).mtimeMs / 1000), Math.round(LONG_AGO.getTime() / 1000), 'still counts as idle')
    assert.equal((await fx.find()).deps, null)
  }))

test('a build folder holding a tracked file is skipped, also when it became tracked after the scan', () =>
  withRepo(async (fx) => {
    write(join(fx.wt, 'build', 'assets', 'kept.txt'), 'tracked\n')
    write(join(fx.wt, 'build', 'out.js'))
    fx.git(fx.wt, 'add', '-f', 'build/assets/kept.txt')
    const item = await fx.find()
    assert.equal(item.deps?.folders.some((folder) => folder.startsWith('build')), false)

    fx.git(fx.wt, 'add', '-f', 'dist/app.js')
    const report = await cleanDeps([item], quick)
    assert.ok(existsSync(join(fx.wt, 'dist', 'app.js')) && existsSync(join(fx.wt, 'build', 'out.js')))
    assert.equal(existsSync(join(fx.wt, 'node_modules')), false, 'the others still go')
    assert.match(report.outcomes[0]?.message ?? '', /Kept dist \(it changed since the scan\)/)
  }))

test('a symlinked node_modules is never followed or removed', () =>
  withRepo(async (fx) => {
    const outside = join(fx.base, 'shared', 'node_modules')
    write(join(outside, 'dep', 'index.js'))
    rmSync(join(fx.wt, 'node_modules'), { recursive: true })
    symlinkSync(outside, join(fx.wt, 'node_modules'))
    const item = await fx.find()
    assert.equal(item.deps?.folders.includes('node_modules'), false)
    // Links inside a folder that does go are removed, not followed.
    symlinkSync(outside, join(fx.wt, 'dist', 'link'))
    // Swapped for a link after the scan, at the folder and above it.
    renameSync(join(fx.wt, 'packages'), join(fx.base, 'moved'))
    symlinkSync(join(fx.base, 'moved'), join(fx.wt, 'packages'))
    await cleanDeps([{ ...item, deps: { ...item.deps!, folders: ['node_modules', ...item.deps!.folders] } }], quick)
    assert.ok(lstatSync(join(fx.wt, 'node_modules')).isSymbolicLink())
    assert.ok(existsSync(join(outside, 'dep', 'index.js')))
    assert.ok(existsSync(join(fx.base, 'moved', 'ui', 'node_modules', 'dep', 'index.js')))
    assert.equal(existsSync(join(fx.wt, 'dist')), false)
  }))

test('the check on each folder stands on its own, should the ignored list be out of date', () =>
  withRepo(async (fx) => {
    assert.equal(await folderProblem(fx.wt, 'dist', true), null)
    fx.git(fx.wt, 'add', '-f', 'dist/app.js')
    assert.match((await folderProblem(fx.wt, 'dist', true)) ?? '', /tracked file/)
    renameSync(join(fx.wt, 'packages'), join(fx.base, 'moved'))
    symlinkSync(join(fx.base, 'moved'), join(fx.wt, 'packages'))
    assert.match((await folderProblem(fx.wt, 'packages/ui/node_modules', true)) ?? '', /symlink/)
    assert.match((await folderProblem(fx.wt, '../../repos/app/node_modules', true)) ?? '', /symlink|tracked/)
  }))

test('a running process, an unreadable process list, a lock or an agent keeps everything', () =>
  withRepo(async (fx) => {
    const item = await fx.find()
    const tries: [DepsOptions, Partial<Item>, RegExp][] = [
      [{ ...quick, processes: async () => [join(fx.wt, 'src')] }, {}, /process running/],
      [{ ...quick, processes: async () => null }, {}, /could not check running/],
      [{ ...quick, agentActive: async () => true }, { orcaId: 'identity:x', kind: 'orca' }, /agent working/]
    ]
    for (const [options, extra, reason] of tries) {
      const report = await cleanDeps([{ ...item, ...extra }], options)
      assert.match(report.outcomes[0]?.message ?? '', reason)
      assert.deepEqual([report.cleaned, report.folders], [0, 0])
    }
    fx.git(fx.repo, 'worktree', 'lock', fx.wt)
    assert.match((await cleanDeps([item], quick)).outcomes[0]?.message ?? '', /locked/)
    assert.ok(existsSync(join(fx.wt, 'node_modules')) && existsSync(join(fx.wt, 'dist')))
    assert.deepEqual(depsBlockers(await fx.find()), ['locked'])
  }))

test('a real process working inside keeps the worktree', () =>
  withRepo(async (fx) => {
    const { spawn } = await import('node:child_process')
    const item = await fx.find()
    const child = spawn('sleep', ['30'], { cwd: join(fx.wt, 'src') })
    try {
      const report = await cleanDeps([item], { wait: async () => undefined })
      assert.match(report.outcomes[0]?.message ?? '', /process running/)
      assert.ok(existsSync(join(fx.wt, 'node_modules')))
    } finally {
      child.kill()
    }
  }))

test('an .env or a checkout inside a folder keeps that folder', () =>
  withRepo(async (fx) => {
    write(join(fx.wt, '.next', 'standalone', '.env.local'), 'SECRET=2\n')
    const item = await fx.find()
    assert.equal(item.deps?.folders.includes('.next'), false)
    // Both appear after the scan.
    write(join(fx.wt, 'dist', '.env'), 'SECRET=3\n')
    execFileSync('git', ['init', '-q', join(fx.wt, 'node_modules', 'my-fork')])
    const report = await cleanDeps([item], quick)
    assert.ok(existsSync(join(fx.wt, 'dist', '.env')) && existsSync(join(fx.wt, 'node_modules', 'my-fork', '.git')))
    assert.match(report.outcomes[0]?.message ?? '', /dist \(it holds \.env\)/)
    assert.match(report.outcomes[0]?.message ?? '', /node_modules \(it holds \.git\)/)
    fx.assertWorkIntact()
  }))

test('never touches a main checkout or a folder nobody confirmed', () =>
  withRepo(async (fx) => {
    const item = await fx.find()
    const main = await cleanDeps([{ ...item, path: fx.repo, key: fx.repo }], quick)
    assert.match(main.outcomes[0]?.message ?? '', /main checkout/)
    write(join(fx.wt, 'coverage', 'x'))
    await cleanDeps([{ ...item, deps: { ...item.deps!, folders: ['dist', 'src', 'local-notes', '.env', '../../repos/app/node_modules', '.'] } }], quick)
    assert.equal(existsSync(join(fx.wt, 'dist')), false)
    assert.ok(existsSync(join(fx.wt, 'node_modules')), 'not in the confirmed list')
    fx.assertWorkIntact()
  }))

test('says that pnpm, bun and uv folders free little', () =>
  withRepo(async (fx) => {
    write(join(fx.wt, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n')
    const facts = (await depsFacts(fx.wt)).deps
    assert.equal(facts?.sizes[facts.folders.indexOf('node_modules')], 0)
    assert.ok((facts?.sharedBytes ?? 0) > 0)
    rmSync(join(fx.wt, 'node_modules', '.modules.yaml'))
    rmSync(join(fx.wt, 'node_modules', '.package-lock.json'))
    write(join(fx.wt, 'bun.lock'), '{}')
    assert.equal((await depsFacts(fx.wt)).deps?.sizes[facts?.folders.indexOf('node_modules') ?? 0], 0)
  }))

test('reports the change in free space, after it settles', () =>
  withRepo(async (fx) => {
    const free = [100e6, 100e6, 160e6, 190e6, 190e6, 190e6, 190e6]
    let reads = 0
    const readings = async () => [{ mount: '/', totalBytes: 1e9, freeBytes: free[Math.min(reads++, free.length - 1)] as number, percent: 1, checkedAt: 0 }]
    const report = await cleanDeps([await fx.find()], { ...quick, readings })
    assert.equal(report.freedBytes, 90e6)
    assert.equal((await cleanDeps([await fx.find()], { ...quick, readings: async () => [] })).freedBytes, null)
  }))

test('only idle worktrees that free something start ticked', () => {
  const item = (extra: Partial<Item>) =>
    ({ lastActiveAt: Date.now() - 8 * DAY_MS, blockers: ['dirty', 'unpushed'], deps: { folders: ['node_modules'], sizes: [5], bytes: 5, sharedBytes: 0 }, ...extra }) as Item
  assert.equal(depsPreselected(item({}), Date.now(), 7), true)
  assert.equal(depsPreselected(item({ lastActiveAt: Date.now() - DAY_MS }), Date.now(), 7), false)
  assert.equal(depsPreselected(item({ lastActiveAt: null }), Date.now(), 7), false)
  assert.equal(depsPreselected(item({ blockers: ['running'] }), Date.now(), 7), false)
  assert.equal(depsPreselected(item({ deps: { folders: ['node_modules'], sizes: [0], bytes: 0, sharedBytes: 9 } }), Date.now(), 7), false)
  assert.deepEqual(['node_modules/', 'a/dist/', '.next/', 'dist/assets/', 'tmp/', 'logs/', '.husky/_/', 'src/', '.env/'].map(isRemovableFolder), [true, true, true, false, false, false, false, false, false])
})

test('through the worker: refuses another scan, never runs from the one-press clean', () =>
  withRepo(async (fx) => {
    const host = mockHost({
      settings: { diskAlertPercent: 0, extraRepos: fx.repo },
      results: { 'workspace.list': { workspaces: [], truncated: false }, 'project.list': { projects: [], truncated: false } }
    })
    const mounted = await mountWorker(worker, { host })
    const state = () => mounted.request('orchard.state', {})
    const idle = async () => {
      for (let tries = 0; (await state()).busy !== null; tries += 1) {
        assert.ok(tries < 1200, 'timed out')
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    await mounted.request('orchard.scan', {})
    await idle()
    const scannedAt = (await state()).last?.scannedAt as number
    assert.deepEqual(await mounted.request('orchard.sweep', { keys: [fx.wt], cache: false }), { started: false })
    assert.deepEqual(await mounted.request('orchard.cleanDeps', { keys: [fx.wt], scannedAt: scannedAt - 1 }), { started: false })
    assert.deepEqual(await mounted.request('orchard.cleanDeps', { keys: [fx.repo], scannedAt }), { started: false })
    assert.ok(existsSync(join(fx.wt, 'node_modules')))
    assert.deepEqual(await mounted.request('orchard.cleanDeps', { keys: [fx.wt], scannedAt }), { started: true })
    assert.deepEqual(await mounted.request('orchard.cleanDeps', { keys: [fx.wt], scannedAt }), { started: false }, 'one at a time')
    await idle()
    const { lastDepsClean } = await state()
    assert.deepEqual([lastDepsClean?.cleaned, lastDepsClean?.folders], [1, 3])
    assert.equal(existsSync(join(fx.wt, 'node_modules')), false)
    fx.assertWorkIntact()
    assert.deepEqual(mounted.refusals, [])
    await mounted.deactivate()
  }))
