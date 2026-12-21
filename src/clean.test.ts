import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { clean } from './clean'
import { buildFixture } from './test-fixture'
import { scan } from './scan'

const fakeTrash = async (path: string) => {
  rmSync(path, { recursive: true, force: true })
  return { code: 0, stderr: '' }
}

test('cleans every safe kind the way it should, and reports each result', async () => {
  const fx = buildFixture()
  try {
    const result = await scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: true })
    const orcaCalls: string[][] = []
    const picked = result.items.filter((item) => item.suggested)
    const outcomes = await clean(picked, {
      deleteMergedBranches: true,
      trash: fakeTrash,
      orcaCli: async (args) => {
        orcaCalls.push([...args])
        return { code: 0, stdout: '{}', stderr: '' }
      }
    })
    const byPath = new Map(outcomes.map((outcome) => [outcome.path, outcome]))

    assert.equal(byPath.get(fx.paths.merged)?.ok, true)
    assert.equal(existsSync(fx.paths.merged), false, 'git worktree remove deleted the folder')
    const branches = execFileSync('git', ['-C', fx.repo, 'branch', '--list', 'merged'], { encoding: 'utf8' })
    assert.equal(branches.trim(), '', 'merged branch deleted with -d')

    assert.equal(byPath.get(fx.paths.missing)?.ok, true)
    const list = execFileSync('git', ['-C', fx.repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    assert.equal(list.includes(fx.paths.missing), false, 'registration of the missing folder is gone')
    assert.equal(list.includes(fx.paths.dirty), true, 'other registrations untouched (no repo-wide prune)')

    assert.deepEqual(
      orcaCalls,
      [['worktree', 'rm', '--worktree', 'identity:wt2:local:test-orca-ws', '--run-hooks', '--json', '--delete-branch']],
      'Orca removes its own workspace, with its archive hook, never forced'
    )
    assert.equal(existsSync(fx.paths.orca), true, 'Orchard itself never deletes an Orca workspace folder')

    assert.equal(byPath.get(fx.paths.strayEmpty)?.ok, true)
    assert.equal(existsSync(fx.paths.strayEmpty), false)

    // Never picked: unsafe or not suggested.
    assert.equal(existsSync(fx.paths.dirty), true)
    assert.equal(existsSync(fx.paths.unpushed), true)
    assert.equal(existsSync(join(fx.paths.strayNotes, 'todo.md')), true)
  } finally {
    fx.cleanup()
  }
})

test('checks again before removing: a worktree that changed after the scan stays', async () => {
  const fx = buildFixture()
  try {
    const result = await scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: true })
    const merged = result.items.find((item) => item.path === fx.paths.merged)
    assert.ok(merged?.suggested)
    // Someone starts working in it after the scan.
    writeFileSync(join(fx.paths.merged, 'new-work.txt'), 'important\n')
    const [outcome] = await clean([merged], { deleteMergedBranches: false, trash: fakeTrash })
    assert.equal(outcome?.ok, false)
    assert.match(outcome?.message ?? '', /uncommitted changes/)
    assert.equal(existsSync(join(fx.paths.merged, 'new-work.txt')), true)
  } finally {
    fx.cleanup()
  }
})

test('refuses a stale item that would bypass the safety rules', async () => {
  const fx = buildFixture()
  try {
    const result = await scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: true })
    const dirty = result.items.find((item) => item.path === fx.paths.dirty)
    assert.ok(dirty)
    // Pretend an old client sent it without blockers.
    const [outcome] = await clean([{ ...dirty, blockers: [], suggested: true }], { deleteMergedBranches: false, trash: fakeTrash })
    assert.equal(outcome?.ok, false)
    assert.equal(existsSync(join(fx.paths.dirty, 'work.txt')), true)
  } finally {
    fx.cleanup()
  }
})

test('a stray folder that became a registered worktree again stays', async () => {
  const fx = buildFixture()
  try {
    const result = await scan({ orca: fx.orca, extraRoots: [], extraRepos: [], includeOrca: true })
    const empty = result.items.find((item) => item.path === fx.paths.strayEmpty)
    assert.ok(empty)
    rmSync(fx.paths.strayEmpty, { recursive: true })
    execFileSync('git', ['-C', fx.repo, 'worktree', 'add', '-q', '-b', 'reborn', fx.paths.strayEmpty, 'main'])
    let trashed = false
    const [outcome] = await clean([empty], {
      deleteMergedBranches: false,
      trash: async () => {
        trashed = true
        return { code: 0, stderr: '' }
      }
    })
    assert.equal(outcome?.ok, false)
    assert.equal(trashed, false)
  } finally {
    fx.cleanup()
  }
})
