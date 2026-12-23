// Reads what Docker keeps on this machine and frees build cache and unused images. Worker only.
// Volumes are only ever listed: they often hold databases and nothing can bring one back.
import { run, type RunResult } from './exec'
import {
  IMAGE_MIN_AGE_HOURS,
  type DockerCleanReport,
  type DockerEntry,
  type DockerTarget,
  type DockerUsage
} from './model'

export type DockerCli = (args: readonly string[], timeoutMs?: number) => Promise<RunResult>

const LISTED = 50
const HOUR_MS = 60 * 60 * 1000

/** Where the CLI lives when Orca was started from the Dock, without the shell's PATH. */
function candidates(): string[] {
  // Names the only CLI to use; the tests rely on it to never reach a real Docker.
  if (process.env.ORCHARD_DOCKER) {
    return [process.env.ORCHARD_DOCKER]
  }
  const home = process.env.HOME ?? ''
  return ['docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker', `${home}/.docker/bin/docker`, `${home}/.orbstack/bin/docker`]
}

export const dockerCli: DockerCli = async (args, timeoutMs = 60_000) => {
  let last: RunResult = { code: -1, stdout: '', stderr: 'docker CLI not found', spawnFailed: true }
  // `builder prune` acts on the builder picked with `docker buildx use`, which may be another machine;
  // the builder named after the context is the one whose cache `system df` counted.
  const env = args[0] === '--context' ? { ...process.env, BUILDX_BUILDER: args[1] } : process.env
  for (const file of candidates()) {
    last = await run(file, args, { timeoutMs, env })
    if (!last.spawnFailed) {
      return last
    }
  }
  return last
}

/** Docker's sizes are decimal ("13.5MB", "53.2kB"); null for "N/A" and anything unknown. */
export function parseSize(text: unknown): number | null {
  const match = String(text ?? '').trim().match(/^([\d.]+)\s*([kKMGTP]?)(i?)B/)
  if (!match) {
    return null
  }
  const value = Number(match[1])
  const power = ['', 'K', 'M', 'G', 'T', 'P'].indexOf((match[2] ?? '').toUpperCase())
  return Number.isFinite(value) ? Math.round(value * (match[3] ? 1024 : 1000) ** power) : null
}

/** "2026-12-21 14:07:51 +0700 +07" or "2026-12-21T07:07:51.7Z" (Docker prints both) as Unix ms, or null. */
export function parseCreated(text: unknown): number | null {
  const match = String(text ?? '').match(/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.\d+)? ?(?:(Z)|([+-]\d\d):?(\d\d))/)
  const at = match ? Date.parse(`${match[1]}T${match[2]}${match[3] ?? `${match[4]}:${match[5]}`}`) : Number.NaN
  return Number.isFinite(at) ? at : null
}

const isLocalEndpoint = (host: string) => host.startsWith('unix://') || host.startsWith('npipe://')

const lastLine = (result: RunResult) => (result.stderr || result.stdout).trim().split('\n').at(-1)?.slice(0, 300) ?? ''

function emptyUsage(status: DockerUsage['status'], context: string | null, message: string | null, now: number): DockerUsage {
  return {
    status,
    checkedAt: now,
    context,
    message,
    cache: { count: 0, totalBytes: 0, freeBytes: 0 },
    images: { count: 0, freeCount: 0, freeBytes: 0, recent: 0, free: [] },
    volumes: { count: 0, totalBytes: 0, unusedCount: 0, unusedBytes: 0, largest: [] }
  }
}

type Row = Record<string, unknown>

/**
 * Turns `docker system df -v` JSON into what the panel shows; throws on a shape it does not know.
 * `taggedAt` holds when each image was last pulled or tagged, by image id.
 */
export function parseUsage(json: string, context: string, now: number, taggedAt: ReadonlyMap<string, number> = new Map()): DockerUsage {
  const data = JSON.parse(json) as Record<string, Row[] | null | undefined>
  if (!('Images' in data) || !('Volumes' in data) || !('BuildCache' in data)) {
    throw new Error('docker system df answered in an unknown format')
  }
  const usage = emptyUsage('ready', context, null, now)

  // Two tags of one image are two rows; they share one set of layers.
  const images = new Map<string, { row: Row; names: string[]; used: boolean }>()
  for (const row of data.Images ?? []) {
    const id = String(row.ID)
    const image = images.get(id) ?? { row, names: [], used: false }
    const tag = row.Tag && row.Tag !== '<none>' ? `:${String(row.Tag)}` : ''
    image.names.push(row.Repository && row.Repository !== '<none>' ? `${String(row.Repository)}${tag}` : id.replace('sha256:', '').slice(0, 12))
    // Only an explicit 0 means unused; "N/A" does not.
    image.used ||= String(row.Containers) !== '0'
    images.set(id, image)
  }
  usage.images.count = images.size
  for (const [id, { row, names, used }] of images) {
    if (used) {
      continue
    }
    const createdAt = parseCreated(row.CreatedAt)
    // The containerd image store ages an image from its pull or tag, the classic store from its
    // build. Going by the later one never promises space the prune would not free.
    if (createdAt === null || now - Math.max(createdAt, taggedAt.get(id) ?? 0) < IMAGE_MIN_AGE_HOURS * HOUR_MS) {
      usage.images.recent += 1
      continue
    }
    // Layers shared with another image may stay, so only its own count.
    const sizeBytes = parseSize(row.UniqueSize) ?? parseSize(row.Size) ?? 0
    usage.images.freeCount += 1
    usage.images.freeBytes += sizeBytes
    usage.images.free.push({ name: names.join(', '), sizeBytes, createdAt, inUse: false })
  }

  for (const row of data.BuildCache ?? []) {
    const size = parseSize(row.Size) ?? 0
    usage.cache.count += 1
    usage.cache.totalBytes += size
    // Shared records are layers an image still uses; removing them frees nothing.
    if (String(row.InUse) === 'false' && String(row.Shared) === 'false') {
      usage.cache.freeBytes += size
    }
  }

  for (const row of data.Volumes ?? []) {
    const sizeBytes = parseSize(row.Size) ?? 0
    const inUse = String(row.Links) !== '0'
    usage.volumes.count += 1
    usage.volumes.totalBytes += sizeBytes
    if (!inUse) {
      usage.volumes.unusedCount += 1
      usage.volumes.unusedBytes += sizeBytes
    }
    usage.volumes.largest.push({ name: String(row.Name), sizeBytes, createdAt: null, inUse })
  }

  const bySize = (a: DockerEntry, b: DockerEntry) => b.sizeBytes - a.sizeBytes
  usage.images.free = usage.images.free.sort(bySize).slice(0, LISTED)
  usage.volumes.largest = usage.volumes.largest.sort(bySize).slice(0, LISTED)
  return usage
}

/** When each unused image was last pulled or tagged; images Docker does not say it for are left out. */
async function readTagTimes(docker: DockerCli, context: string, json: string): Promise<Map<string, number>> {
  const rows = (JSON.parse(json) as { Images?: Row[] | null }).Images ?? []
  const ids = [...new Set(rows.filter((row) => String(row.Containers) === '0').map((row) => String(row.ID)))]
  const times = new Map<string, number>()
  for (let start = 0; start < ids.length; start += 200) {
    const batch = ids.slice(start, start + 200)
    // An image deleted meanwhile makes the exit code 1, but the others are still printed.
    const result = await docker(['--context', context, 'image', 'inspect', '--format', '{{.Id}}|{{.Metadata.LastTagTime}}', ...batch], 60_000)
    for (const line of result.stdout.split('\n')) {
      const [id, time] = line.split('|')
      const at = parseCreated(time)
      if (id && at !== null && at > 0) {
        times.set(id, at)
      }
    }
  }
  return times
}

type Connection = { context: string } | { problem: DockerUsage }

/** The current context, only when it is a Docker on this machine. */
async function connect(docker: DockerCli, now: number): Promise<Connection> {
  const shown = await docker(['context', 'show'], 15_000)
  if (shown.spawnFailed) {
    return { problem: emptyUsage('missing', null, null, now) }
  }
  const context = shown.stdout.trim()
  if (shown.code !== 0 || !context) {
    return { problem: emptyUsage('error', null, lastLine(shown), now) }
  }
  const inspected = await docker(['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}'], 15_000)
  if (inspected.code !== 0) {
    return { problem: emptyUsage('error', context, lastLine(inspected), now) }
  }
  return isLocalEndpoint(inspected.stdout.trim()) ? { context } : { problem: emptyUsage('remote', context, null, now) }
}

/** What Docker holds on this machine. Never throws and never starts Docker. */
export async function readDocker(docker: DockerCli = dockerCli, now = Date.now()): Promise<DockerUsage> {
  const connection = await connect(docker, now)
  if ('problem' in connection) {
    return connection.problem
  }
  const { context } = connection
  const result = await docker(['--context', context, 'system', 'df', '-v', '--format', '{{json .}}'], 120_000)
  if (result.code !== 0) {
    const stopped = /cannot connect|is the docker daemon running|connection refused|no such file|failed to connect/i.test(result.stderr)
    return emptyUsage(stopped ? 'stopped' : 'error', context, lastLine(result), now)
  }
  try {
    return parseUsage(result.stdout, context, now, await readTagTimes(docker, context, result.stdout))
  } catch (error) {
    return emptyUsage('error', context, String(error), now)
  }
}

const PRUNE_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Frees the picked targets with Docker's own prune commands, which skip whatever is in use at that
 * moment. `expectedContext` is the context the person saw; another one is refused.
 */
export async function cleanDocker(
  targets: readonly DockerTarget[],
  expectedContext: string,
  docker: DockerCli = dockerCli
): Promise<DockerCleanReport> {
  const report: DockerCleanReport = { at: Date.now(), ok: true, freedBytes: 0, lines: [] }
  const refuse = (line: string): DockerCleanReport => ({ ...report, ok: false, lines: [line] })
  const connection = await connect(docker, Date.now())
  if ('problem' in connection) {
    return refuse('Nothing removed: Docker on this machine is not reachable.')
  }
  if (connection.context !== expectedContext) {
    return refuse(`Nothing removed: the Docker context changed from ${expectedContext} to ${connection.context}. Scan again first.`)
  }
  const before = await readDocker(docker)
  let reported = 0
  const prune = async (label: string, args: string[]) => {
    const result = await docker(['--context', expectedContext, ...args], PRUNE_TIMEOUT_MS)
    if (result.code !== 0) {
      report.ok = false
      report.lines.push(`${label}: ${lastLine(result) || 'failed'}`)
      return
    }
    // "Total reclaimed space: 1.2GB" from image prune, "Total:  1.2GB" from buildx.
    reported += parseSize(result.stdout.match(/^Total(?: reclaimed space)?:\s*(\S+)/im)?.[1]) ?? 0
    report.lines.push(`${label}: cleaned`)
  }
  // Images first: cache layers they shared become free for the cache prune.
  if (targets.includes('images')) {
    await prune('Unused images', ['image', 'prune', '--all', '--force', '--filter', `until=${IMAGE_MIN_AGE_HOURS}h`])
  }
  if (targets.includes('cache')) {
    await prune('Build cache', ['builder', 'prune', '--force'])
  }
  // With the containerd image store Docker's own total leaves out unpacked layers, so a clean that
  // freed 14 MB can report 78 KB; the drop in what was free to clean is the better number.
  const after = await readDocker(docker)
  const drop =
    before.status === 'ready' && after.status === 'ready'
      ? targets.reduce((sum, target) => sum + before[target].freeBytes - after[target].freeBytes, 0)
      : 0
  report.freedBytes = Math.max(reported, drop)
  report.at = Date.now()
  return report
}
