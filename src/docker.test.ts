import { assert, test } from 'orca/testing'
import { cleanDocker, parseCreated, parseSize, parseUsage, readDocker, type DockerCli } from './docker'
import { diskAlertMessage } from './worker'

const NOW = Date.parse('2026-12-23T12:00:00Z')
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })

const image = (id: string, tag: string, extra: Record<string, string> = {}) => ({
  ID: `sha256:${id}`,
  Repository: 'app',
  Tag: tag,
  Containers: '0',
  CreatedAt: '2026-12-01 10:00:00 +0700 +07',
  Size: '3GB',
  UniqueSize: '1GB',
  ...extra
})

const DF = {
  Images: [
    image('a', 'one'),
    image('a', 'two'),
    image('b', 'used', { Containers: '1' }),
    image('c', 'fresh', { CreatedAt: '2026-12-23 18:30:00 +0700 +07' }),
    image('d', 'unknown', { Containers: 'N/A' })
  ],
  Containers: [],
  Volumes: [
    { Name: 'pgdata', Links: '1', Size: '2GB' },
    { Name: 'old', Links: '0', Size: '3GB' }
  ],
  BuildCache: [
    { ID: '1', InUse: 'false', Shared: 'false', Size: '500MB' },
    { ID: '2', InUse: 'false', Shared: 'true', Size: '700MB' },
    { ID: '3', InUse: 'true', Shared: 'false', Size: '900MB' }
  ]
}

/** A Docker that records what it was asked and answers from a table. */
function fake(options: { host?: string; context?: string; df?: ReturnType<typeof ok>; prune?: ReturnType<typeof ok> } = {}) {
  const calls: string[] = []
  const cli: DockerCli = async (args) => {
    const line = args.join(' ')
    calls.push(line)
    if (line === 'context show') return ok(`${options.context ?? 'local'}\n`)
    if (line.startsWith('context inspect')) return ok(`${options.host ?? 'unix:///var/run/docker.sock'}\n`)
    if (line.includes('system df')) return options.df ?? ok(JSON.stringify(DF))
    if (line.includes('image prune')) return options.prune ?? ok('Deleted Images:\nuntagged: x\n\nTotal reclaimed space: 1.5GB\n')
    return ok('ID\tRECLAIMABLE\nTotal:\t500MB\n')
  }
  return { cli, calls }
}

test('reads Docker sizes and dates', () => {
  assert.equal(parseSize('13.5MB'), 13_500_000)
  assert.equal(parseSize('53.2kB'), 53_200)
  assert.equal(parseSize('0B'), 0)
  assert.equal(parseSize('N/A'), null)
  assert.equal(parseCreated('2026-12-21 14:07:51 +0700 +07'), Date.parse('2026-12-21T07:07:51Z'))
  assert.equal(parseCreated('2026-12-23T07:59:19.386588969Z'), Date.parse('2026-12-23T07:59:19Z'))
  assert.equal(parseCreated('2026-12-23T14:59:19+07:00'), Date.parse('2026-12-23T07:59:19Z'))
  assert.equal(parseCreated('N/A'), null)
})

test('counts only what a prune would free', () => {
  const usage = parseUsage(JSON.stringify(DF), 'local', NOW)
  // One image with two tags; the used, fresh and unknown ones are not offered.
  assert.deepEqual([usage.images.count, usage.images.freeCount, usage.images.freeBytes, usage.images.recent], [4, 1, 1e9, 1])
  assert.equal(usage.images.free[0]?.name, 'app:one, app:two')
  assert.equal(usage.cache.freeBytes, 5e8)
  assert.deepEqual([usage.volumes.unusedCount, usage.volumes.unusedBytes, usage.volumes.largest[0]?.name], [1, 3e9, 'old'])
})

test('an old image pulled or tagged today is not offered, since the prune would keep it', async () => {
  const { cli } = fake()
  const pulled: DockerCli = async (args) =>
    args.includes('inspect') && args.includes('image') ? ok('sha256:a|2026-12-23 07:58:28.397052376 +0000 UTC\n') : cli(args)
  const usage = await readDocker(pulled, NOW)
  assert.deepEqual([usage.images.freeCount, usage.images.freeBytes, usage.images.recent], [0, 0, 2])
})

test('says why Docker cannot be read instead of failing', async () => {
  const missing: DockerCli = async () => ({ code: -1, stdout: '', stderr: '', spawnFailed: true })
  assert.equal((await readDocker(missing)).status, 'missing')
  const down = { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?' }
  assert.equal((await readDocker(fake({ df: down }).cli)).status, 'stopped')
  assert.equal((await readDocker(fake({ df: ok('{"new":"shape"}') }).cli)).status, 'error')
})

test('leaves a Docker on another machine alone', async () => {
  for (const host of ['ssh://me@server', 'tcp://10.0.0.2:2376']) {
    const { cli, calls } = fake({ host })
    assert.equal((await readDocker(cli)).status, 'remote')
    assert.equal((await cleanDocker(['images', 'cache'], 'local', cli)).ok, false)
    assert.equal(calls.some((call) => /prune|system df/.test(call)), false)
  }
})

test('refuses to clean when the context changed since the person looked', async () => {
  const { cli, calls } = fake({ context: 'other' })
  const report = await cleanDocker(['cache'], 'local', cli)
  assert.equal(report.ok, false)
  assert.match(report.lines[0] ?? '', /changed from local to other/)
  assert.equal(calls.some((call) => call.includes('prune')), false)
})

test('prunes images before cache, spares fresh images, and never touches volumes', async () => {
  const { cli, calls } = fake()
  const report = await cleanDocker(['cache', 'images'], 'local', cli)
  assert.deepEqual(
    calls.filter((call) => call.includes('prune')),
    ['--context local image prune --all --force --filter until=24h', '--context local builder prune --force']
  )
  assert.deepEqual([report.ok, report.freedBytes], [true, 2e9])
  assert.equal(calls.some((call) => call.includes('volume')), false)
})

test('reports the space that went away when Docker under-reports it', async () => {
  let pruned = false
  const { cli } = fake({ prune: ok('Total reclaimed space: 78kB\n') })
  const report = await cleanDocker(['images'], 'local', async (args) => {
    pruned ||= args.includes('prune')
    return pruned && args.includes('df') ? ok(JSON.stringify({ ...DF, Images: [] })) : cli(args)
  })
  assert.deepEqual([report.ok, report.freedBytes], [true, 1e9])
})

test('reports a prune that failed and still runs the other one', async () => {
  const { cli } = fake({ prune: { code: 1, stdout: '', stderr: 'Error: a prune operation is already running' } })
  const report = await cleanDocker(['cache', 'images'], 'local', cli)
  assert.deepEqual([report.ok, report.freedBytes, report.lines.length], [false, 5e8, 2])
  assert.match(report.lines[0] ?? '', /already running/)
})

test('the disk alert mentions Docker only when it is worth it', () => {
  const reading = { mount: '/', totalBytes: 100e9, freeBytes: 10e9, percent: 90, checkedAt: NOW }
  const usage = parseUsage(JSON.stringify(DF), 'local', NOW)
  assert.match(diskAlertMessage(reading, null, usage).body, /about 1\.4 GB of Docker build cache and unused images/)
  assert.equal(/Docker/.test(diskAlertMessage(reading, null, { ...usage, status: 'stopped' }).body), false)
})
