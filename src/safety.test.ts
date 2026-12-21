// Regression tests for the ways a cleanup tool can lose someone's work. Each one sets up the trap on
// real Git data and checks that Orchard keeps the folder.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { clean } from './clean'
import { classify, DEFAULT_RULES, type ItemFacts } from './model'
import { orcaWorktreeRoots, scan } from './scan'
import { buildFixture, type Fixture } from './test-fixture'
import { fitAnswer, readReport } from './worker'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' }
  })

const scanFixture = (fx: Fixture, extra: Partial<Parameters<typeof scan>[0]> = {}) =>
  scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: true, ...extra })

const noTrash = async () => ({ code: 1, stderr: 'trash must not be called' })

test('untracked files hidden by status.showUntrackedFiles=no still keep the worktree', async () => {
  const fx = buildFixture()
  try {
    git(fx.repo, 'config', 'status.showUntrackedFiles', 'no')
    writeFileSync(join(fx.paths.merged, 'draft.txt'), 'unsaved work\n')
    const merged = (await scanFixture(fx)).items.find((item) => item.path === fx.paths.merged)
    assert.deepEqual(merged?.blockers, ['dirty'])
  } finally {
    fx.cleanup()
  }
})

test('an ignored .env keeps the worktree; ignored build output does not', async () => {
  const fx = buildFixture()
  try {
    const common = git(fx.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim()
    writeFileSync(join(common, 'info', 'exclude'), '.env\nnode_modules/\n')
    mkdirSync(join(fx.paths.merged, 'node_modules', 'left-pad'), { recursive: true })
    writeFileSync(join(fx.paths.merged, 'node_modules', 'left-pad', 'index.js'), '\n')
    const before = (await scanFixture(fx)).items.find((item) => item.path === fx.paths.merged)
    assert.deepEqual(before?.blockers, [], 'node_modules is rebuildable')

    writeFileSync(join(fx.paths.merged, '.env'), 'SECRET=1\n')
    const result = await scanFixture(fx)
    const merged = result.items.find((item) => item.path === fx.paths.merged)
    assert.deepEqual(merged?.blockers, ['ignored-files'])
    assert.deepEqual(merged?.preciousIgnored, ['.env'])

    // The rule can be turned off on purpose.
    const relaxed = await scanFixture(fx, { rules: { ...DEFAULT_RULES, keepIgnored: false } })
    assert.deepEqual(relaxed.items.find((item) => item.path === fx.paths.merged)?.blockers, [])

    // And the check before removal catches a .env added after the scan.
    const clear = before as NonNullable<typeof before>
    const [outcome] = await clean([clear], { deleteMergedBranches: false, trash: noTrash })
    assert.equal(outcome?.ok, false)
    assert.equal(existsSync(join(fx.paths.merged, '.env')), true)
  } finally {
    fx.cleanup()
  }
})

test('a workspace outside the <root>/<project>/<name> layout never makes its grandparent a root', () => {
  const workspace = { id: '1', name: 'feat', project: 'app', repoPath: '/Users/a/src/app', branch: null, lastActivityAt: null, agentActive: false }
  const orca = { projectRepos: [{ path: '/Users/a/src/app', name: 'app' }], truncated: false }
  assert.deepEqual(orcaWorktreeRoots({ ...orca, workspaces: [{ ...workspace, path: '/Users/a/src/feat' }] }), [], 'flat layout')
  assert.deepEqual(orcaWorktreeRoots({ ...orca, workspaces: [{ ...workspace, path: '/Users/a/trees/misc/feat' }] }), [], 'parent not named after the project')
  assert.deepEqual(orcaWorktreeRoots({ ...orca, workspaces: [{ ...workspace, path: '/Users/a/trees/app/feat' }] }), ['/Users/a/trees'])
})

test('a folder that holds a Git checkout deeper down is never a stray', async () => {
  const fx = buildFixture()
  try {
    const nest = join(fx.base, 'nest')
    const inner = join(nest, 'project', 'src', 'inner')
    mkdirSync(inner, { recursive: true })
    git(inner, 'init', '-q', '-b', 'main')
    writeFileSync(join(inner, 'code.ts'), 'export {}\n')
    const result = await scanFixture(fx, { extraRoots: [nest] })
    assert.equal(
      result.items.some((item) => item.path.startsWith(nest)),
      false,
      `got ${result.items.map((item) => item.path).join(', ')}`
    )
  } finally {
    fx.cleanup()
  }
})

test('a symlinked root finds each folder once', async () => {
  const fx = buildFixture()
  try {
    const link = join(fx.base, 'link-to-workspaces')
    symlinkSync(fx.root, link)
    const result = await scanFixture(fx, { extraRoots: [link] })
    assert.deepEqual(result.roots, [fx.root])
    assert.equal(result.items.length, 10)
  } finally {
    fx.cleanup()
  }
})

test('a clone made with --separate-git-dir is a repository, not a stray', async () => {
  const fx = buildFixture()
  try {
    const clone = join(fx.root, 'app', 'sep-clone')
    git(fx.base, 'clone', '-q', '--separate-git-dir', join(fx.base, 'sep.git'), join(fx.base, 'origin.git'), clone)
    const result = await scanFixture(fx)
    assert.equal(
      result.items.some((item) => item.path === clone),
      false
    )
  } finally {
    fx.cleanup()
  }
})

test('a missing-folder registration locked after the scan stays', async () => {
  const fx = buildFixture()
  try {
    const missing = (await scanFixture(fx)).items.find((item) => item.path === fx.paths.missing)
    assert.ok(missing?.suggested)
    git(fx.repo, 'worktree', 'lock', '--reason', 'on a USB disk', fx.paths.missing)
    const [outcome] = await clean([missing], { deleteMergedBranches: false, trash: noTrash })
    assert.equal(outcome?.ok, false)
    assert.match(outcome?.message ?? '', /locked/)
    assert.ok(git(fx.repo, 'worktree', 'list', '--porcelain').includes(fx.paths.missing))
  } finally {
    fx.cleanup()
  }
})

test('when running processes cannot be listed, nothing is removed', async () => {
  const fx = buildFixture()
  try {
    const result = await scanFixture(fx)
    const picked = result.items.filter((item) => item.suggested && item.kind !== 'prunable')
    assert.ok(picked.length > 0)
    let orcaCalled = false
    const outcomes = await clean(picked, {
      deleteMergedBranches: false,
      trash: noTrash,
      processes: async () => null,
      orcaCli: async () => {
        orcaCalled = true
        return { code: 0, stdout: '', stderr: '' }
      }
    })
    assert.equal(
      outcomes.every((outcome) => !outcome.ok && /running processes/.test(outcome.message)),
      true
    )
    assert.equal(orcaCalled, false)
    assert.equal(existsSync(fx.paths.merged), true)
  } finally {
    fx.cleanup()
  }
})

test('an unknown process list blocks checkouts and strays but not missing folders', () => {
  const base: ItemFacts = {
    kind: 'external', path: '/a/b/c', name: 'c', repo: '/a/r', project: 'r', branch: 'x', orcaId: null, sizeBytes: 1,
    lastActiveAt: 0, dirtyFiles: 0, unpushed: 0, merged: true, baseRef: 'main', locked: false, running: -1,
    preciousIgnored: [], agentActive: false, strayReason: null
  }
  assert.deepEqual(classify(base, Date.now()).blockers, ['process-unknown'])
  assert.deepEqual(classify({ ...base, kind: 'stray', strayReason: 'empty' }, Date.now()).blockers, ['process-unknown'])
  assert.deepEqual(classify({ ...base, kind: 'prunable' }, Date.now()).blockers, [])
})

test('an empty stray that gained files after the scan stays', async () => {
  const fx = buildFixture()
  try {
    const empty = (await scanFixture(fx)).items.find((item) => item.path === fx.paths.strayEmpty)
    assert.ok(empty?.suggested)
    writeFileSync(join(fx.paths.strayEmpty, 'new.txt'), 'just saved\n')
    const [outcome] = await clean([empty], { deleteMergedBranches: false, trash: noTrash })
    assert.equal(outcome?.ok, false)
    assert.match(outcome?.message ?? '', /no longer empty/)
  } finally {
    fx.cleanup()
  }
})

test('an Orca workspace whose agent started after the scan stays', async () => {
  const fx = buildFixture()
  try {
    const workspace = (await scanFixture(fx)).items.find((item) => item.kind === 'orca')
    assert.ok(workspace && workspace.blockers.length === 0)
    let orcaCalled = false
    const [outcome] = await clean([workspace], {
      deleteMergedBranches: false,
      agentActive: async () => true,
      orcaCli: async () => {
        orcaCalled = true
        return { code: 0, stdout: '', stderr: '' }
      }
    })
    assert.equal(outcome?.ok, false)
    assert.match(outcome?.message ?? '', /agent working/)
    assert.equal(orcaCalled, false)
  } finally {
    fx.cleanup()
  }
})

test('a non-identity Orca id is passed with the id: selector', async () => {
  const fx = buildFixture()
  try {
    const workspace = (await scanFixture(fx)).items.find((item) => item.kind === 'orca')
    assert.ok(workspace)
    const calls: string[][] = []
    await clean([{ ...workspace, orcaId: 'repo-1::/some/path' }], {
      deleteMergedBranches: false,
      orcaCli: async (args) => {
        calls.push([...args])
        return { code: 0, stdout: '', stderr: '' }
      }
    })
    assert.equal(calls[0]?.[3], 'id:repo-1::/some/path')
  } finally {
    fx.cleanup()
  }
})

test("with a partial Orca list, other worktrees of Orca's projects are left alone", async () => {
  const fx = buildFixture()
  try {
    const result = await scanFixture(fx, { orca: { ...fx.orca, truncated: true } })
    const paths = new Set(result.items.map((item) => item.path))
    assert.equal(paths.has(fx.paths.merged), false)
    assert.equal(paths.has(fx.paths.agent), false)
    assert.equal(paths.has(fx.paths.orca), true, 'listed Orca workspaces still show')
    assert.equal(paths.has(fx.paths.otherRepoWt), true, 'repositories Orca does not know still show')
    assert.ok(result.warnings.some((warning) => /part of its workspace list/.test(warning)))
  } finally {
    fx.cleanup()
  }
})

test('an answer also stays under the object limit, counted in bytes', () => {
  const items = Array.from({ length: 6000 }, (_, index) => ({ key: `/w/${index}`, path: `/w/${index}`, sizeBytes: index, name: 'é'.repeat(20) }))
  const fitted = fitAnswer({ scannedAt: 1, roots: [], warnings: [], durationMs: 1, items } as never)
  assert.ok(fitted.items.length <= 2500)
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 900 * 1024)
  assert.equal(fitted.items[0]?.sizeBytes, 5999)
})

test('a clean report saved by an older version still reads', () => {
  const report = readReport({ at: 5, outcomes: [{ key: 'a', path: '/a', ok: true, message: 'Removed.', freedBytes: 10 }, { key: 'b', path: '/b', ok: false, message: 'Kept.', freedBytes: 0 }] })
  assert.deepEqual([report?.removed, report?.total, report?.freedBytes], [1, 2, 10])
  assert.equal(readReport(null), null)
  assert.equal(readReport({ nonsense: true }), null)
})

/** Adds a submodule to the fixture's repo and a fresh worktree (merged into main) with it initialized. */
function withSubmodule(fx: Fixture, name: string): string {
  const lib = join(fx.base, 'sublib')
  if (!existsSync(lib)) {
    git(fx.base, 'init', '-q', '-b', 'main', lib)
    writeFileSync(join(lib, 'x.txt'), 'x\n')
    git(lib, 'add', '.')
    git(lib, 'commit', '-q', '-m', 'init')
    git(fx.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/sublib')
    git(fx.repo, 'commit', '-q', '-m', 'add submodule')
    git(fx.repo, 'push', '-q', 'origin', 'main')
  }
  const path = join(fx.root, 'app', name)
  git(fx.repo, 'worktree', 'add', '-q', '-b', name, path, 'main')
  git(path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init')
  return path
}

test('a clean worktree with submodules is removed (with one --force, after checking)', async () => {
  const fx = buildFixture()
  try {
    const path = withSubmodule(fx, 'with-sub')
    const item = (await scanFixture(fx)).items.find((candidate) => candidate.path === path)
    assert.equal(item?.submodules, 1)
    assert.deepEqual(item?.blockers, [])
    assert.ok(item?.suggested)
    const [outcome] = await clean([item], { deleteMergedBranches: false, trash: noTrash })
    assert.equal(outcome?.ok, true, outcome?.message)
    assert.match(outcome?.message ?? '', /--force/)
    assert.equal(existsSync(path), false)
  } finally {
    fx.cleanup()
  }
})

test('a submodule commit on another local branch keeps the worktree', async () => {
  const fx = buildFixture()
  try {
    const path = withSubmodule(fx, 'sub-branch')
    const sub = join(path, 'vendor', 'sublib')
    // A side branch: HEAD is unchanged, so the worktree itself looks clean.
    git(sub, 'branch', 'experiment')
    git(sub, 'checkout', '-q', 'experiment')
    writeFileSync(join(sub, 'idea.txt'), 'only here\n')
    git(sub, 'add', '.')
    git(sub, 'commit', '-q', '-m', 'local idea')
    git(sub, 'checkout', '-q', '--detach', 'HEAD~1')
    const item = (await scanFixture(fx)).items.find((candidate) => candidate.path === path)
    assert.deepEqual(item?.blockers, ['submodule-work'])
    assert.match(item?.submoduleWork?.[0] ?? '', /vendor\/sublib: 1 unpushed/)
  } finally {
    fx.cleanup()
  }
})

test('a stash inside a submodule keeps the worktree, also when it appears after the scan', async () => {
  const fx = buildFixture()
  try {
    const path = withSubmodule(fx, 'sub-stash')
    const item = (await scanFixture(fx)).items.find((candidate) => candidate.path === path)
    assert.ok(item?.suggested)
    const sub = join(path, 'vendor', 'sublib')
    writeFileSync(join(sub, 'x.txt'), 'changed\n')
    git(sub, 'stash', '-q')
    const [outcome] = await clean([item], { deleteMergedBranches: false, trash: noTrash })
    assert.equal(outcome?.ok, false)
    assert.match(outcome?.message ?? '', /submodule/)
    assert.equal(existsSync(path), true)
  } finally {
    fx.cleanup()
  }
})
