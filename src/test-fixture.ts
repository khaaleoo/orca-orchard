// Builds a throwaway set of repositories, worktrees and stray folders covering every kind Orchard
// knows, under a fresh temp folder. Used by the scan and clean tests.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OrcaView } from './scan'

export type Fixture = {
  base: string
  repo: string
  root: string
  orca: OrcaView
  paths: Record<
    'merged' | 'dirty' | 'unpushed' | 'missing' | 'orca' | 'agent' | 'otherRepoWt' | 'strayEmpty' | 'strayNotes' | 'strayBroken',
    string
  >
  cleanup: () => void
}

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  })
}

export function buildFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orchard-test-')))
  const origin = join(base, 'origin.git')
  const repo = join(base, 'repos', 'app')
  const root = join(base, 'workspaces')
  mkdirSync(join(base, 'repos'), { recursive: true })
  mkdirSync(join(root, 'app'), { recursive: true })

  sh(base, 'init', '-q', '--bare', '-b', 'main', origin)
  sh(base, 'init', '-q', '-b', 'main', repo)
  writeFileSync(join(repo, 'README.md'), 'hello\n')
  sh(repo, 'add', '.')
  sh(repo, 'commit', '-q', '-m', 'init')
  sh(repo, 'remote', 'add', 'origin', origin)
  sh(repo, 'push', '-q', '-u', 'origin', 'main')
  sh(repo, 'remote', 'set-head', 'origin', 'main')

  const paths = {
    merged: join(root, 'app', 'merged'),
    dirty: join(root, 'app', 'dirty'),
    unpushed: join(root, 'app', 'unpushed'),
    missing: join(root, 'app', 'missing'),
    orca: join(root, 'app', 'orca-ws'),
    agent: join(repo, '.claude', 'worktrees', 'agent-1234'),
    otherRepoWt: join(root, 'lib', 'lib-wt'),
    strayEmpty: join(root, 'app', 'empty-leftover'),
    strayNotes: join(root, 'app', 'notes'),
    strayBroken: join(root, 'app', 'broken')
  }

  sh(repo, 'worktree', 'add', '-q', '-b', 'merged', paths.merged, 'main')
  sh(repo, 'worktree', 'add', '-q', '-b', 'dirty', paths.dirty, 'main')
  writeFileSync(join(paths.dirty, 'work.txt'), 'not committed\n')
  sh(repo, 'worktree', 'add', '-q', '-b', 'unpushed', paths.unpushed, 'main')
  writeFileSync(join(paths.unpushed, 'feature.txt'), 'local only\n')
  sh(paths.unpushed, 'add', '.')
  sh(paths.unpushed, 'commit', '-q', '-m', 'local only')
  sh(repo, 'worktree', 'add', '-q', '-b', 'missing', paths.missing, 'main')
  rmSync(paths.missing, { recursive: true, force: true })
  sh(repo, 'worktree', 'add', '-q', '-b', 'orca-ws', paths.orca, 'main')
  sh(repo, 'worktree', 'add', '-q', '-b', 'agent-1234', paths.agent, 'main')

  // A second repository Orca does not know, whose worktree sits in Orca's folder.
  const lib = join(base, 'repos', 'lib')
  sh(base, 'init', '-q', '-b', 'main', lib)
  writeFileSync(join(lib, 'x.txt'), 'x\n')
  sh(lib, 'add', '.')
  sh(lib, 'commit', '-q', '-m', 'init')
  mkdirSync(join(root, 'lib'), { recursive: true })
  sh(lib, 'worktree', 'add', '-q', '-b', 'lib-wt', paths.otherRepoWt, 'main')

  mkdirSync(paths.strayEmpty)
  mkdirSync(paths.strayNotes)
  writeFileSync(join(paths.strayNotes, 'todo.md'), 'my notes\n')
  mkdirSync(paths.strayBroken)
  writeFileSync(join(paths.strayBroken, '.git'), `gitdir: ${join(base, 'gone', '.git', 'worktrees', 'broken')}\n`)
  writeFileSync(join(paths.strayBroken, 'file.txt'), 'orphan\n')

  const orca: OrcaView = {
    workspaces: [
      { id: 'identity:wt2:local:test-orca-ws', path: paths.orca, name: 'orca-ws', project: 'app', repoPath: repo, branch: 'orca-ws', lastActivityAt: null, agentActive: false }
    ],
    projectRepos: [{ path: repo, name: 'app' }],
    truncated: false
  }
  return { base, repo, root, orca, paths, cleanup: () => rmSync(base, { recursive: true, force: true }) }
}
