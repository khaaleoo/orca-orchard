import { assert, test } from 'orca/testing'
import { buildFixture } from './test-fixture'
import { isSafeTarget, orcaWorktreeRoots, scan } from './scan'
import { parseWorktreeList } from './git-facts'

test('finds every kind of worktree and leftover, and judges each one', async () => {
  const fx = buildFixture()
  try {
    const result = await scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: true })
    const byPath = new Map(result.items.map((item) => [item.path, item]))
    const get = (path: string) => {
      const item = byPath.get(path)
      assert.ok(item, `expected an item for ${path}; got ${[...byPath.keys()].join(', ')}`)
      return item
    }

    assert.deepEqual(result.roots, [fx.root])

    const merged = get(fx.paths.merged)
    assert.equal(merged.kind, 'external')
    assert.equal(merged.merged, true)
    assert.deepEqual(merged.blockers, [])
    assert.equal(merged.suggested, true)
    assert.equal(merged.baseRef, 'origin/main')
    assert.ok((merged.sizeBytes ?? 0) > 0)

    assert.deepEqual(get(fx.paths.dirty).blockers, ['dirty'])
    assert.deepEqual(get(fx.paths.unpushed).blockers, ['unpushed'])

    const missing = get(fx.paths.missing)
    assert.equal(missing.kind, 'prunable')
    assert.equal(missing.suggested, true)

    const orca = get(fx.paths.orca)
    assert.equal(orca.kind, 'orca')
    assert.equal(orca.orcaId, 'identity:wt2:local:test-orca-ws')

    assert.equal(get(fx.paths.agent).kind, 'agent')

    const other = get(fx.paths.otherRepoWt)
    assert.equal(other.kind, 'external')
    assert.deepEqual(other.blockers, [], 'a repo without remotes is judged against its local main')

    const empty = get(fx.paths.strayEmpty)
    assert.equal(empty.kind, 'stray')
    assert.equal(empty.strayReason, 'empty')
    assert.equal(empty.suggested, true)

    const notes = get(fx.paths.strayNotes)
    assert.equal(notes.strayReason, 'no-git')
    assert.equal(notes.suggested, false)

    assert.equal(get(fx.paths.strayBroken).strayReason, 'broken-git-link')

    // Main checkouts are never listed.
    assert.equal(byPath.has(fx.repo), false)
    assert.equal(result.items.length, 10)
  } finally {
    fx.cleanup()
  }
})

test('leaves Orca workspaces out when asked', async () => {
  const fx = buildFixture()
  try {
    const result = await scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: false })
    assert.equal(
      result.items.some((item) => item.kind === 'orca'),
      false
    )
    // Not mistaken for a stray either.
    assert.equal(
      result.items.some((item) => item.path === fx.paths.orca),
      false
    )
  } finally {
    fx.cleanup()
  }
})

test('never searches the home folder or shallow paths', () => {
  assert.equal(isSafeTarget('/'), false)
  assert.equal(isSafeTarget('/Users'), false)
  assert.equal(isSafeTarget(process.env.HOME ?? '/Users/nobody'), false)
  assert.equal(isSafeTarget(`${process.env.HOME}/orca/workspaces`), true)
  assert.deepEqual(
    orcaWorktreeRoots({
      workspaces: [{ id: '1', path: '/Users/a/repo/.claude/worktrees/x', name: 'x', project: null, repoPath: '/Users/a/repo', branch: null, lastActivityAt: null, agentActive: false }],
      projectRepos: [{ path: '/Users/a/repo', name: 'repo' }],
      truncated: false
    }),
    [],
    'a workspace inside its own repository does not make the repository a root'
  )
})

test('parses git worktree list --porcelain -z', () => {
  const entries = parseWorktreeList(
    [
      'worktree /r',
      'HEAD abc',
      'branch refs/heads/main',
      '',
      'worktree /w/a',
      'HEAD def',
      'detached',
      'locked busy',
      '',
      'worktree /w/b',
      'HEAD 123',
      'branch refs/heads/feat/x',
      'prunable gitdir file points to non-existent location',
      ''
    ].join('\0')
  )
  assert.deepEqual(
    entries.map((entry) => [entry.path, entry.branch, entry.locked, entry.prunable]),
    [
      ['/r', 'main', false, false],
      ['/w/a', null, true, false],
      ['/w/b', 'feat/x', false, true]
    ]
  )
})
