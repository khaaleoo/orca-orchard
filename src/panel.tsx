// Orchard's sidebar panel. No build step: Orca strips the types and compiles the JSX when it loads.
import {
  atom,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  derived,
  EmptyState,
  Heading,
  IconButton,
  plugin,
  Progress,
  read,
  Row,
  Select,
  set,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import {
  BLOCKER_LABELS,
  depsBlockers,
  depsPreselected,
  describeItem,
  diskTone,
  dockerFreeBytes,
  formatBytes,
  IMAGE_MIN_AGE_HOURS,
  KIND_LABELS,
  sweepable,
  totalBytes,
  type Blocker,
  type DepsReport,
  type DiskReading,
  type DockerCleanReport,
  type DockerTarget,
  type DockerUsage,
  type Item,
  type ItemKind,
  type ScanResult,
  type SweepReport
} from './model'
import type { CleanReport, DockerTask, OrchardState } from './protocol'

type Filter = 'suggested' | 'all' | ItemKind | 'blocked'
type ProgressState = { task: 'scan' | 'clean'; message: string; done: number; total: number }

const scanResult = atom<ScanResult | null>(null)
const busy = atom<'scan' | 'clean' | null>(null)
const progress = atom<ProgressState | null>(null)
const failure = atom<string | null>(null)
const selected = atom<readonly string[]>([])
const confirming = atom(false)
const focused = atom<string | null>(null)
const lastClean = atom<CleanReport | null>(null)
const notice = atom<string | null>(null)
const disk = atom<DiskReading | null>(null)
const diskThreshold = atom(80)
const docker = atom<DockerUsage | null>(null)
const dockerBusy = atom<DockerTask>(null)
const lastDockerClean = atom<DockerCleanReport | null>(null)
// Build cache is always rebuilt by the next build, so it starts ticked; images are the person's call.
const dockerTargets = atom<readonly DockerTarget[]>(['cache'])
const confirmingDocker = atom(false)
const idleDays = atom(7)
const confirmingSweep = atom(false)
const lastSweep = atom<SweepReport | null>(null)
// Null until the person changes it: then the idle worktrees are ticked.
const depsChoice = atom<readonly string[] | null>(null)
const confirmingDeps = atom(false)
const lastDepsClean = atom<DepsReport | null>(null)
// Null until the first state arrives, which opens the tab with the most to clean.
const tab = atom<'worktrees' | 'docker' | null>(null)
const filter = atom<Filter>('filter', 'suggested', { persist: 'plugin' })

const FILTERS: { value: Filter; label: string }[] = [
  { value: 'suggested', label: 'Suggested' },
  { value: 'all', label: 'Everything' },
  { value: 'orca', label: 'Orca workspaces' },
  { value: 'external', label: 'External worktrees' },
  { value: 'agent', label: 'Agent scratch' },
  { value: 'prunable', label: 'Missing folders' },
  { value: 'stray', label: 'Stray folders' },
  { value: 'blocked', label: 'Kept (unsafe)' }
]

const items = derived(() => read(scanResult)?.items ?? [])
const matches = (item: Item, which: Filter): boolean =>
  which === 'all' ? true : which === 'suggested' ? item.suggested : which === 'blocked' ? item.blockers.length > 0 : item.kind === which
const visible = derived(() => read(items).filter((item) => matches(item, read(filter))))
const suggestedBytes = derived(() => totalBytes(read(items).filter((item) => item.suggested)))
/** What "Clean safe items" would take: long-untouched worktree items, and Docker's build cache. */
const sweep = derived(() => {
  const now = Date.now()
  const found = read(items).filter((item) => sweepable(item, now, read(idleDays)))
  const usage = read(docker)
  const cacheBytes = usage?.status === 'ready' ? usage.cache.freeBytes : 0
  return { items: found, cacheBytes, bytes: totalBytes(found) + cacheBytes }
})
/** Worktrees with dependency or build folders, kept ones included, and the ones ticked for cleaning. */
const deps = derived(() => {
  const now = Date.now()
  const rows = read(items)
    .filter((item) => item.deps)
    // Idle ones first: they start ticked, and a tick below the fold would go unseen. The order does
    // not follow the ticks, so rows stay put while the person picks.
    .sort(
      (a, b) =>
        Number(depsPreselected(b, now, read(idleDays))) - Number(depsPreselected(a, now, read(idleDays))) ||
        (b.deps?.bytes ?? 0) - (a.deps?.bytes ?? 0)
    )
  const free = rows.filter((item) => depsBlockers(item).length === 0)
  const choice = read(depsChoice)
  const chosen = free.filter((item) => (choice ? choice.includes(item.key) : depsPreselected(item, now, read(idleDays))))
  return { rows, free, chosen }
})
const depsBytes = (list: readonly Item[]) => list.reduce((sum, item) => sum + (item.deps?.bytes ?? 0), 0)
/** Each filter with its count and size; kinds that found nothing are left out. */
const filterOptions = derived(() =>
  FILTERS.flatMap(({ value, label }) => {
    const found = read(items).filter((item) => matches(item, value))
    if (found.length === 0 && value !== 'suggested' && value !== 'all' && value !== read(filter)) {
      return []
    }
    return [{ value, label: read(scanResult) ? `${label} · ${found.length} · ${formatBytes(totalBytes(found))}` : label }]
  })
)
const selectedItems = derived(() => {
  const keys = new Set(read(selected))
  return read(items).filter((item) => keys.has(item.key) && item.blockers.length === 0)
})

/** Takes in the worker's state: the last scan, the last clean, and whether it is still busy. */
function applyState(state: OrchardState): void {
  set(busy, state.busy)
  set(lastClean, state.lastClean)
  set(disk, state.disk ?? null)
  set(diskThreshold, state.diskAlertPercent ?? 80)
  set(docker, state.docker ?? null)
  set(dockerBusy, state.dockerBusy ?? null)
  set(lastDockerClean, state.lastDockerClean ?? null)
  set(idleDays, state.idleDays ?? 7)
  set(lastSweep, state.lastSweep ?? null)
  set(lastDepsClean, state.lastDepsClean ?? null)
  // Only once per opening, so the panel never switches tabs under the person's hands.
  if (read(tab) === null) {
    const suggested = totalBytes((state.last?.items ?? []).filter((item) => item.suggested))
    set(tab, dockerFreeBytes(state.docker ?? null) > suggested ? 'docker' : 'worktrees')
  }
  if (!state.busy) {
    set(progress, null)
  }
  const result = state.last
  if (result && result.scannedAt !== read(scanResult)?.scannedAt) {
    set(scanResult, result)
    // Drop selections that no longer exist or became unsafe.
    const safe = new Set(result.items.filter((item) => item.blockers.length === 0).map((item) => item.key))
    set(
      selected,
      read(selected).filter((key) => safe.has(key))
    )
  }
}

async function refreshState(): Promise<void> {
  const state = await plugin.request('orchard.state', {})
  applyState(state)
  if (!state.dockerBusy && (!state.docker || Date.now() - state.docker.checkedAt > 60 * 1000)) {
    // Docker is extra: whatever happens to it must not hold up the worktree scan.
    void readDockerAgain().catch(() => undefined)
  }
  const stale = !state.last || Date.now() - state.last.scannedAt > 10 * 60 * 1000
  if (stale && !state.busy) {
    await startScan()
  }
}

async function readDockerAgain(): Promise<void> {
  const { started } = await plugin.request('orchard.docker', {})
  if (started) {
    set(dockerBusy, 'read')
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([read(busy) ? undefined : startScan(), read(dockerBusy) ? undefined : readDockerAgain()])
}

async function cleanDockerNow(targets: DockerTarget[]): Promise<void> {
  set(confirmingDocker, false)
  const { started } = await plugin.request('orchard.dockerClean', { targets })
  if (started) {
    set(dockerBusy, 'clean')
  }
}

async function startScan(): Promise<void> {
  set(failure, null)
  const { started } = await plugin.request('orchard.scan', {})
  if (started) {
    set(busy, 'scan')
  }
}

function selectSuggested(): void {
  set(
    selected,
    read(items)
      .filter((item) => item.suggested)
      .map((item) => item.key)
  )
}

/** As many keys as one request may carry (its input can be at most 64 KiB), saying so when some must wait. */
function fitKeys(all: readonly string[]): string[] {
  const keys = [...all]
  const encoder = new TextEncoder()
  while (keys.length > 0 && encoder.encode(JSON.stringify({ keys })).length > 60 * 1024) {
    keys.pop()
  }
  set(notice, keys.length < all.length ? `Cleaning the first ${keys.length} of ${all.length}; clean again for the rest.` : null)
  return keys
}

async function sweepNow(chosen: readonly Item[], cache: boolean): Promise<void> {
  set(confirmingSweep, false)
  const { started } = await plugin.request('orchard.sweep', { keys: fitKeys(chosen.map((item) => item.key)), cache })
  if (!started) {
    set(notice, 'Nothing was cleaned: Orchard is busy or the list changed. Scan again, then retry.')
    return
  }
  set(selected, [])
  if (chosen.length > 0) {
    set(busy, 'clean')
  }
  if (cache) {
    set(dockerBusy, 'clean')
  }
}

async function cleanDepsNow(chosen: readonly Item[], scannedAt: number): Promise<void> {
  set(confirmingDeps, false)
  const { started } = await plugin.request('orchard.cleanDeps', { keys: fitKeys(chosen.map((item) => item.key)), scannedAt })
  if (!started) {
    set(notice, 'Nothing was deleted: Orchard is busy or the list changed. Scan again, then retry.')
    return
  }
  set(depsChoice, null)
  set(busy, 'clean')
}

async function cleanSelected(): Promise<void> {
  const keys = fitKeys(read(selectedItems).map((item) => item.key))
  set(confirming, false)
  if (keys.length === 0) {
    return
  }
  const { started } = await plugin.request('orchard.clean', { keys })
  if (started) {
    set(busy, 'clean')
    set(selected, [])
  }
}

export function setup(ctx: PanelContext): void {
  // Posts are best effort (Orca drops them past its rate limit), so while the worker is busy the
  // panel also asks for its state every few seconds; a lost "done" notice never leaves it stuck.
  const poll = setInterval(() => {
    if (read(busy) !== null || read(dockerBusy) !== null) {
      void plugin
        .request('orchard.state', {})
        .then(applyState)
        .catch(() => undefined)
    }
  }, 3000)
  ctx.subscriptions.push(
    { dispose: () => clearInterval(poll) },
    plugin.on('orchard.progress', (payload) => {
      set(busy, payload.task)
      set(progress, payload)
    }),
    // Both notices are small; the result itself comes as a request answer, which may be far larger
    // than a post.
    plugin.on('orchard.scanned', async () => applyState(await plugin.request('orchard.state', {}))),
    plugin.on('orchard.cleaned', async () => applyState(await plugin.request('orchard.state', {}))),
    plugin.on('orchard.dockerChanged', async () => applyState(await plugin.request('orchard.state', {}))),
    plugin.on('orchard.failed', ({ message }) => {
      set(failure, message)
      set(busy, null)
      set(progress, null)
    })
  )
  void refreshState().catch((error) => set(failure, String(error)))
}

function Details({ item }: { item: Item }) {
  return (
    <Card title={item.name} description={item.path}>
      <Stack gap="xs">
        <Text size="sm">
          {KIND_LABELS[item.kind]}
          {item.project ? ` · ${item.project}` : ''}
          {item.branch ? ` · ${item.branch}` : ''}
        </Text>
        {item.repo ? (
          <Text size="xs" muted>
            Repository: {item.repo}
          </Text>
        ) : null}
        <Text size="sm" tone={item.blockers.length > 0 ? 'warning' : 'success'}>
          {item.blockers.length > 0 ? `Kept: ${describeItem(item)}` : `Safe: ${describeItem(item)}`}
        </Text>
        <Text size="xs" muted>
          {formatBytes(item.sizeBytes)}
          {item.lastActiveAt ? ` · last active ${new Date(item.lastActiveAt).toLocaleDateString()}` : ''}
        </Text>
      </Stack>
    </Card>
  )
}

function ConfirmBox({ chosen }: { chosen: readonly Item[] }) {
  const count = (kind: ItemKind) => chosen.filter((item) => item.kind === kind).length
  const lines = [
    count('orca') ? `${count('orca')} Orca workspace(s): removed by Orca, as Delete does in the sidebar.` : null,
    count('external') + count('agent')
      ? `${count('external') + count('agent')} worktree(s): git worktree remove (forced only past submodules, after checking them).`
      : null,
    count('prunable') ? `${count('prunable')} missing folder registration(s): forgotten by Git.` : null,
    count('stray') ? `${count('stray')} stray folder(s): moved to the Trash.` : null
  ].filter(Boolean)
  return (
    <Callout tone="danger" title={`Clean ${chosen.length} item(s), ${formatBytes(totalBytes(chosen))}?`}>
      <Stack gap="sm">
        {lines.map((line) => (
          <Text key={line as string} size="sm">
            {line}
          </Text>
        ))}
        <Text size="xs" muted>
          Each item is checked again first; anything with changes, unpushed commits or a running process stays.
        </Text>
        <Row gap="xs">
          <Button tone="danger" icon="delete" onPress={() => void cleanSelected()}>
            Clean now
          </Button>
          <Button variant="ghost" onPress={() => set(confirming, false)}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

/** The answer first: how full the disk is, and how much of it Orchard can give back. */
function DiskOverview({ volume, threshold, freeable }: { volume: DiskReading; threshold: number; freeable: number }) {
  const tone = diskTone(volume.percent, threshold)
  return (
    <Box border={tone === 'neutral' ? true : tone} radius="md" padding="sm" gap="xs">
      <Row justify="between">
        <Text size="sm" weight="semibold" tone={tone === 'neutral' ? undefined : tone}>
          Disk {volume.percent}% full
        </Text>
        <Text size="xs" muted>
          {formatBytes(volume.freeBytes)} free of {formatBytes(volume.totalBytes)}
        </Text>
      </Row>
      <Progress label="Disk use" labelHidden value={volume.percent} />
      <Row justify="between">
        <Text size="xs" tone={freeable > 0 ? 'success' : undefined} muted={freeable === 0}>
          {freeable > 0 ? `About ${formatBytes(freeable)} can be cleaned` : 'Nothing to clean right now'}
        </Text>
        <Text size="xs" muted>
          {threshold > 0 ? `Alert at ${threshold}%` : 'Alerts off'}
        </Text>
      </Row>
    </Box>
  )
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** One press for both tabs, limited to what is certain not to matter to ongoing work. */
function SafeClean() {
  const { items: found, cacheBytes, bytes } = read(sweep)
  const report = read(lastSweep)
  const working = read(busy) !== null || read(dockerBusy) !== null
  const info = read(notice)
  const days = Math.max(read(idleDays), 1)
  const available = found.length > 0 || cacheBytes > 0
  return (
    <Stack gap="xs">
      {available && read(confirmingSweep) ? (
        <Callout tone="accent" title={`Clean about ${formatBytes(bytes)} of safe items?`}>
          <Stack gap="sm">
            {found.length > 0 ? (
              <Text size="sm">
                {`${plural(found.length, 'worktree item')} untouched for ${plural(days, 'day')}, ${formatBytes(totalBytes(found))}: ${found
                  .slice(0, 5)
                  .map((item) => item.name)
                  .join(', ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}`}
              </Text>
            ) : null}
            {cacheBytes > 0 ? <Text size="sm">Docker build cache, {formatBytes(cacheBytes)}: the next builds take longer.</Text> : null}
            <Text size="xs" muted>
              Each item is checked again first. Docker images, volumes, and anything changed, unpushed, recent or in use stay.
            </Text>
            <Row gap="xs">
              <Button icon="check" disabled={working} onPress={() => void sweepNow(found, cacheBytes > 0)}>
                Clean safe items now
              </Button>
              <Button variant="ghost" onPress={() => set(confirmingSweep, false)}>
                Cancel
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : available ? (
        <Button
          icon="zap"
          disabled={working}
          tooltip="Worktrees nobody touched lately and Docker build cache. Images and volumes stay."
          onPress={() => {
            set(confirming, false)
            set(confirmingDocker, false)
            set(confirmingSweep, true)
          }}
        >
          Clean safe items · {formatBytes(bytes)}
        </Button>
      ) : null}
      {info ? (
        <Text size="xs" tone="warning">
          {info}
        </Text>
      ) : null}
      {report && !working && Date.now() - report.at < 60 * 60 * 1000 ? (
        <Text size="xs" tone={report.removed === report.total && report.cacheOk !== false ? 'success' : 'warning'}>
          Safe clean freed about {formatBytes(report.freedBytes)}
          {report.total > 0 ? ` · ${report.removed} of ${plural(report.total, 'worktree item')}` : ''}
          {report.removed < report.total ? ' (see Last clean for why the rest stayed)' : ''}
          {report.cacheOk === null ? '' : report.cacheOk ? ' · build cache' : ' · build cache was not cleaned, see the Docker tab'}
        </Text>
      ) : null}
    </Stack>
  )
}

const DOCKER_EMPTY: Record<Exclude<DockerUsage['status'], 'ready' | 'missing'>, { title: string; description: string }> = {
  stopped: { title: 'Docker is not running', description: 'Start Docker, then check again. Orchard never starts it for you.' },
  remote: { title: 'Docker runs on another machine', description: 'Orchard only cleans this machine, so it leaves this Docker context alone.' },
  error: { title: 'Could not read Docker', description: 'Docker gave an answer Orchard does not understand.' }
}

function DockerTab({ usage, task, report }: { usage: DockerUsage; task: DockerTask; report: DockerCleanReport | null }) {
  if (usage.status !== 'ready') {
    const text = DOCKER_EMPTY[usage.status === 'missing' ? 'error' : usage.status]
    return (
      <EmptyState icon="layers" title={text.title} description={text.description}>
        {usage.status === 'error' && usage.message ? <Text size="xs" muted>{usage.message}</Text> : null}
        <Button variant="outline" size="sm" icon="refresh" disabled={task !== null} onPress={() => void readDockerAgain()}>
          Check again
        </Button>
      </EmptyState>
    )
  }
  const { cache, images, volumes } = usage
  const free: Record<DockerTarget, number> = { cache: cache.freeBytes, images: images.freeBytes }
  const targets = read(dockerTargets).filter((target) => free[target] > 0)
  const bytes = targets.reduce((sum, target) => sum + free[target], 0)
  const toggle = (target: DockerTarget) => (on: boolean) => {
    set(confirmingDocker, false)
    set(dockerTargets, on ? [...read(dockerTargets).filter((one) => one !== target), target] : read(dockerTargets).filter((one) => one !== target))
  }
  return (
    <Stack gap="md">
      <Stack gap="sm">
        <Checkbox
          label={`Build cache · ${formatBytes(cache.freeBytes)}`}
          description="Safe: the next build makes it again, only slower."
          checked={targets.includes('cache')}
          disabled={task !== null || cache.freeBytes === 0}
          onChange={toggle('cache')}
        />
        <Checkbox
          label={`Unused images · ${formatBytes(images.freeBytes)}`}
          description={`${images.freeCount} of ${images.count} images have no container. You pull or build them again when needed.`}
          checked={targets.includes('images')}
          disabled={task !== null || images.freeBytes === 0}
          onChange={toggle('images')}
        />
        {images.free.length > 0 ? (
          <Collapsible title={`See ${plural(images.freeCount, 'unused image')}`}>
            <Table
              label="Unused images"
              columns={[
                { key: 'name', label: 'Image', minWidth: 'sm' },
                { key: 'built', label: 'Built', hideBelow: 'sm' },
                { key: 'size', label: 'Size', align: 'end' }
              ]}
              rows={images.free.map((image, index) => ({
                key: `${index}:${image.name}`,
                cells: {
                  name: image.name,
                  built: image.createdAt ? { type: 'relative', at: image.createdAt, format: 'short' } : null,
                  size: formatBytes(image.sizeBytes)
                }
              }))}
              maxHeight="md"
            />
          </Collapsible>
        ) : null}
        {images.recent > 0 ? (
          <Text size="xs" muted>
            {plural(images.recent, 'unused image')} built or pulled in the last {IMAGE_MIN_AGE_HOURS} hours will stay.
          </Text>
        ) : null}
      </Stack>

      {read(confirmingDocker) && targets.length > 0 ? (
        <Callout tone="danger" title={`Clean about ${formatBytes(bytes)} from Docker?`}>
          <Stack gap="sm">
            {targets.includes('images') ? (
              <Text size="sm">
                {plural(images.freeCount, 'image')} will be deleted, not moved to the Trash. One you built here and never pushed must be built again.
              </Text>
            ) : null}
            {targets.includes('cache') ? <Text size="sm">Build cache: the next builds take longer.</Text> : null}
            <Text size="xs" muted>
              Docker keeps whatever a container or a running build uses. Volumes are not touched.
            </Text>
            <Row gap="xs">
              <Button tone="danger" icon="delete" onPress={() => void cleanDockerNow(targets)}>
                Clean Docker now
              </Button>
              <Button variant="ghost" onPress={() => set(confirmingDocker, false)}>
                Cancel
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : (
        <Row>
          <Button tone="danger" icon="delete" disabled={targets.length === 0 || task !== null} onPress={() => set(confirmingDocker, true)}>
            {task === 'clean' ? 'Cleaning Docker…' : targets.length > 0 ? `Clean Docker · ${formatBytes(bytes)}` : 'Clean Docker'}
          </Button>
        </Row>
      )}
      {report ? (
        <Text size="xs" tone={report.ok ? 'success' : 'warning'}>
          Last Docker clean, {new Date(report.at).toLocaleString()}: about {formatBytes(report.freedBytes)} freed. {report.lines.join('; ')}
        </Text>
      ) : null}

      {volumes.count > 0 ? (
        <Collapsible
          title={`Volumes · ${formatBytes(volumes.totalBytes)} · view only`}
          description={`${volumes.unusedCount} of ${volumes.count} have no container (${formatBytes(volumes.unusedBytes)})`}
        >
          <Stack gap="xs">
            <Text size="xs" muted>
              Volumes often hold databases and cannot be restored, so Orchard never deletes them. Remove one yourself with docker volume rm.
            </Text>
            <Table
              label="Largest volumes"
              columns={[
                { key: 'name', label: 'Volume', minWidth: 'sm' },
                { key: 'used', label: 'Container', hideBelow: 'sm' },
                { key: 'size', label: 'Size', align: 'end' }
              ]}
              rows={volumes.largest.map((volume) => ({
                key: volume.name,
                cells: { name: volume.name, used: volume.inUse ? 'yes' : 'none', size: formatBytes(volume.sizeBytes) }
              }))}
              maxHeight="md"
            />
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function LastClean({ report }: { report: CleanReport }) {
  return (
    <Collapsible
      title={`Last clean: ${report.removed} of ${report.total} removed, ${formatBytes(report.freedBytes)} freed`}
      description={new Date(report.at).toLocaleString()}
    >
      <Stack gap="xs">
        {report.outcomes.map((outcome) => (
          <Text key={outcome.key} size="xs" tone={outcome.ok ? 'success' : 'warning'}>
            {outcome.path}: {outcome.message}
          </Text>
        ))}
        {report.outcomes.length < report.total ? (
          <Text size="xs" muted>
            {report.total - report.outcomes.length} more not listed.
          </Text>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

/** Short enough for the column beside the name. */
const DEPS_BLOCKED: Partial<Record<Blocker, string>> = { running: 'in use', 'agent-active': 'agent busy', 'process-unknown': 'unknown' }

/** Frees dependency and build folders while the worktree and its code stay. */
function DepsSection({ scannedAt }: { scannedAt: number }) {
  const { rows, free, chosen } = read(deps)
  const report = read(lastDepsClean)
  const working = read(busy) !== null
  if (rows.length === 0 && !report) {
    return null
  }
  const shared = rows.filter((item) => item.deps?.bytes === 0).length
  const bytes = depsBytes(chosen)
  return (
    <Collapsible
      title={`Dependencies and builds · ${formatBytes(depsBytes(free))}`}
      description="Free space, keep the code"
    >
      <Stack gap="sm">
        {read(confirmingDeps) && chosen.length > 0 ? (
          <Callout tone="danger" title={`Delete these folders in ${plural(chosen.length, 'worktree')}, about ${formatBytes(bytes)}?`}>
            <Stack gap="sm">
              <Table
                label="Folders to delete"
                columns={[
                  { key: 'folder', label: 'Folder', minWidth: 'sm' },
                  { key: 'size', label: 'Frees', align: 'end' }
                ]}
                rows={chosen.flatMap((item) =>
                  (item.deps?.folders ?? []).map((folder, index) => ({
                    key: `${item.key}/${folder}`,
                    cells: { folder: `${folder} · ${item.name}`, size: item.deps?.sizes[index] ? formatBytes(item.deps.sizes[index] ?? 0) : 'little' }
                  }))
                )}
                maxHeight="sm"
              />
              <Text size="sm">They are deleted, not moved to the Trash. Reinstall and rebuild before using these worktrees again.</Text>
              <Text size="xs" muted>
                Code, .env and other ignored files stay. Each worktree is checked again first.
              </Text>
              <Row gap="xs">
                <Button tone="danger" icon="delete" disabled={working} onPress={() => void cleanDepsNow(chosen, scannedAt)}>
                  Delete folders now
                </Button>
                <Button variant="ghost" onPress={() => set(confirmingDeps, false)}>
                  Cancel
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : (
          <Stack gap="sm">
            <Text size="xs" muted>
              Deletes node_modules, dist and similar folders. Code stays, uncommitted work too. Idle worktrees start ticked.
            </Text>
            <Table
              label="Worktrees with dependencies"
              columns={[
                { key: 'name', label: 'Worktree', minWidth: 'sm' },
                { key: 'used', label: 'Last used' },
                { key: 'size', label: 'Frees', align: 'end' }
              ]}
              rows={rows.map((item) => {
                const blockers = depsBlockers(item)
                return {
                  key: item.key,
                  disabled: blockers.length > 0,
                  cells: {
                    name: item.name,
                    used:
                      blockers.length > 0
                        ? blockers.map((blocker) => DEPS_BLOCKED[blocker] ?? BLOCKER_LABELS[blocker]).join(', ')
                        : item.lastActiveAt
                          ? { type: 'relative', at: item.lastActiveAt, format: 'short' }
                          : null,
                    size: item.deps?.bytes ? formatBytes(item.deps.bytes) : 'little'
                  }
                }
              })}
              selectionMode="multiple"
              selected={chosen.map((item) => item.key)}
              onSelectionChange={({ keys }) => {
                set(confirmingDeps, false)
                set(depsChoice, keys)
              }}
              emptyText="Nothing to delete."
              maxHeight="md"
            />
            {free.length < rows.length ? (
              <Text size="xs" muted>
                {plural(rows.length - free.length, 'worktree')} in use or locked will stay.
              </Text>
            ) : null}
            {shared > 0 ? (
              <Text size="xs" muted>
                "little": pnpm, bun and uv share files with their own store, so deleting them frees almost nothing.
              </Text>
            ) : null}
            <Row>
              <Button
                tone="danger"
                icon="delete"
                disabled={chosen.length === 0 || working}
                onPress={() => {
                  set(confirming, false)
                  set(confirmingSweep, false)
                  set(confirmingDeps, true)
                }}
              >
                {chosen.length > 0 ? `Delete in ${plural(chosen.length, 'worktree')} · ${formatBytes(bytes)}` : 'Delete folders'}
              </Button>
            </Row>
          </Stack>
        )}
        {report ? <DepsResult report={report} /> : null}
      </Stack>
    </Collapsible>
  )
}

function DepsResult({ report }: { report: DepsReport }) {
  const freed =
    report.freedBytes === null
      ? 'free space could not be measured'
      : report.freedBytes < 0
        ? 'free space went down meanwhile: something else is writing'
        : `${formatBytes(report.freedBytes)} more free space`
  return (
    <Collapsible
      title={`Last time: ${freed}`}
      description={`${report.cleaned} of ${plural(report.total, 'worktree')}, ${plural(report.folders, 'folder')}, estimated ${formatBytes(report.estimatedBytes)}. ${new Date(report.at).toLocaleString()}`}
    >
      <Stack gap="xs">
        {report.outcomes.map((outcome) => (
          <Text key={outcome.key} size="xs" tone={outcome.ok ? 'success' : 'warning'}>
            {outcome.path}: {outcome.message}
          </Text>
        ))}
      </Stack>
    </Collapsible>
  )
}

function WorktreesTab() {
  const result = read(scanResult)
  const task = read(busy)
  const step = read(progress)
  const rows = read(visible)
  const chosen = read(selectedItems)
  const focus = read(focused)
  const focusedItem = focus ? read(items).find((item) => item.key === focus) : undefined
  const report = read(lastClean)

  return (
    <Stack gap="md">
      {task ? (
        <Progress
          label={step?.message ?? (task === 'scan' ? 'Scanning' : 'Cleaning')}
          value={step && step.total > 0 ? Math.round((step.done / step.total) * 100) : 0}
        />
      ) : null}
      <Select
        label="Show"
        value={read(filter)}
        options={read(filterOptions)}
        onChange={(value) => {
          set(filter, value as Filter)
          set(focused, null)
        }}
      />

      <Table
        label="Worktrees and folders"
        columns={[
          { key: 'name', label: 'Name', minWidth: 'sm' },
          { key: 'kind', label: 'Kind', hideBelow: 'sm' },
          { key: 'size', label: 'Size', align: 'end' },
          { key: 'active', label: 'Active', hideBelow: 'md' },
          { key: 'state', label: 'State', hideBelow: 'sm' }
        ]}
        rows={rows.map((item) => ({
          key: item.key,
          disabled: item.blockers.length > 0,
          cells: {
            name: item.name,
            kind: KIND_LABELS[item.kind],
            size: formatBytes(item.sizeBytes),
            active: item.lastActiveAt ? { type: 'relative', at: item.lastActiveAt, format: 'short' } : null,
            state: describeItem(item)
          }
        }))}
        selectionMode="multiple"
        selected={read(selected)}
        onSelectionChange={({ keys }) => set(selected, keys)}
        onRowAction={({ key }) => set(focused, key)}
        loading={!result}
        emptyText={result ? read(filter) === 'suggested' ? 'Nothing to clean. Choose Everything to see what is kept and why.' : 'Nothing here.' : task === 'scan' ? 'Scanning…' : 'Loading the last scan…'}
        maxHeight="lg"
      />

      <Row gap="xs" wrap>
        <Button variant="outline" disabled={!result || task !== null} onPress={selectSuggested}>
          Select suggested
        </Button>
        <Button
          tone="danger"
          icon="delete"
          disabled={chosen.length === 0 || task !== null}
          onPress={() => set(confirming, true)}
        >
          {chosen.length > 0 ? `Clean ${chosen.length} · ${formatBytes(totalBytes(chosen))}` : 'Clean'}
        </Button>
      </Row>

      {read(confirming) && chosen.length > 0 ? <ConfirmBox chosen={chosen} /> : null}
      {focusedItem ? <Details item={focusedItem} /> : null}
      {report ? <LastClean report={report} /> : null}
      {result ? <DepsSection scannedAt={result.scannedAt} /> : null}

      {result ? (
        <Text size="xs" muted>
          Searched {result.roots.length > 0 ? result.roots.join(', ') : 'repositories only'} in{' '}
          {Math.round(result.durationMs / 100) / 10}s. Double-click a row for details.
        </Text>
      ) : null}
      {result && result.warnings.length > 0 ? (
        <Collapsible title={`${result.warnings.length} warning(s)`}>
          <Stack gap="xs">
            {result.warnings.map((warning) => (
              <Text key={warning} size="xs" muted>
                {warning}
              </Text>
            ))}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

const withSize = (label: string, bytes: number) => (bytes > 0 ? `${label} · ${formatBytes(bytes)}` : label)

export default function Panel() {
  const error = read(failure)
  const volume = read(disk)
  const usage = read(docker)
  const dockerTask = read(dockerBusy)
  const hasDocker = usage !== null && usage.status !== 'missing'
  const worktreeBytes = read(suggestedBytes)
  const dockerBytes = dockerFreeBytes(usage)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Orchard</Heading>
        <IconButton
          icon="refresh"
          label="Scan again"
          disabled={read(busy) !== null && dockerTask !== null}
          onPress={() => void refreshAll()}
        />
      </Row>
      {error ? (
        <Callout tone="danger" title="Something went wrong">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}
      {volume ? <DiskOverview volume={volume} threshold={read(diskThreshold)} freeable={worktreeBytes + dockerBytes} /> : null}
      <SafeClean />
      {hasDocker ? (
        <Tabs label="What to clean" value={read(tab) ?? 'worktrees'} onChange={(value) => set(tab, value === 'docker' ? 'docker' : 'worktrees')}>
          <Tab value="worktrees" label={withSize('Worktrees', worktreeBytes)}>
            <WorktreesTab />
          </Tab>
          <Tab value="docker" label={withSize('Docker', dockerBytes)}>
            <DockerTab usage={usage} task={dockerTask} report={read(lastDockerClean)} />
          </Tab>
        </Tabs>
      ) : (
        <WorktreesTab />
      )}
    </Stack>
  )
}
