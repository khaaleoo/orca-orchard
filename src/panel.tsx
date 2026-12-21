// Orchard's sidebar panel. No build step: Orca strips the types and compiles the JSX when it loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  derived,
  Heading,
  IconButton,
  plugin,
  Progress,
  read,
  Row,
  Select,
  set,
  Stack,
  Table,
  Text,
  type PanelContext
} from 'orca'
import {
  describeItem,
  formatBytes,
  KIND_LABELS,
  totalBytes,
  type Item,
  type ItemKind,
  type ScanResult
} from './model'
import type { CleanReport, OrchardState } from './protocol'
import { diskTone, type DiskReading } from './model'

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
const visible = derived(() => {
  const which = read(filter)
  return read(items).filter((item) =>
    which === 'all'
      ? true
      : which === 'suggested'
        ? item.suggested
        : which === 'blocked'
          ? item.blockers.length > 0
          : item.kind === which
  )
})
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
  const stale = !state.last || Date.now() - state.last.scannedAt > 10 * 60 * 1000
  if (stale && !state.busy) {
    await startScan()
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

async function cleanSelected(): Promise<void> {
  // A request input can be at most 64 KiB; a larger selection is cleaned in turns.
  const all = read(selectedItems).map((item) => item.key)
  const keys = [...all]
  const encoder = new TextEncoder()
  while (keys.length > 0 && encoder.encode(JSON.stringify({ keys })).length > 60 * 1024) {
    keys.pop()
  }
  set(confirming, false)
  set(notice, keys.length < all.length ? `Cleaning the first ${keys.length} of ${all.length}; clean again for the rest.` : null)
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
    if (read(busy) !== null) {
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
    plugin.on('orchard.failed', ({ message }) => {
      set(failure, message)
      set(busy, null)
      set(progress, null)
    })
  )
  void refreshState().catch((error) => set(failure, String(error)))
}

function kindTone(kind: ItemKind): 'neutral' | 'accent' | 'warning' {
  return kind === 'orca' ? 'accent' : kind === 'stray' || kind === 'prunable' ? 'warning' : 'neutral'
}

function Summary({ result }: { result: ScanResult }) {
  const all = result.items
  const safe = all.filter((item) => item.blockers.length === 0)
  const suggested = all.filter((item) => item.suggested)
  return (
    <Row gap="xs" wrap>
      <Badge tone="neutral">
        {all.length} found · {formatBytes(totalBytes(all))}
      </Badge>
      <Badge tone="success">
        {suggested.length} suggested · {formatBytes(totalBytes(suggested))}
      </Badge>
      <Badge tone="accent">
        {safe.length} safe · {formatBytes(totalBytes(safe))}
      </Badge>
      {all.length - safe.length > 0 ? <Badge tone="warning">{all.length - safe.length} kept</Badge> : null}
    </Row>
  )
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

function DiskLine({ volume, threshold }: { volume: DiskReading; threshold: number }) {
  const tone = diskTone(volume.percent, threshold)
  return (
    <Text size="xs" tone={tone === 'neutral' ? undefined : tone} muted={tone === 'neutral'}>
      Disk {volume.percent}% full · {formatBytes(volume.freeBytes)} free of {formatBytes(volume.totalBytes)}
      {threshold > 0 ? ` · alert at ${threshold}%` : ''}
    </Text>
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

export default function Panel() {
  const result = read(scanResult)
  const task = read(busy)
  const step = read(progress)
  const rows = read(visible)
  const chosen = read(selectedItems)
  const focus = read(focused)
  const focusedItem = focus ? read(items).find((item) => item.key === focus) : undefined
  const report = read(lastClean)
  const error = read(failure)
  const info = read(notice)
  const volume = read(disk)

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Worktrees</Heading>
        <IconButton icon="refresh" label="Scan again" disabled={task !== null} onPress={() => void startScan()} />
      </Row>

      {task ? (
        <Progress
          label={step?.message ?? (task === 'scan' ? 'Scanning' : 'Cleaning')}
          value={step && step.total > 0 ? Math.round((step.done / step.total) * 100) : 0}
        />
      ) : null}
      {error ? (
        <Callout tone="danger" title="Something went wrong">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}

      {volume ? (
        <DiskLine volume={volume} threshold={read(diskThreshold)} />
      ) : null}
      {result ? <Summary result={result} /> : null}

      <Select
        label="Show"
        value={read(filter)}
        options={FILTERS}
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
        emptyText={result ? 'Nothing here.' : task === 'scan' ? 'Scanning…' : 'Loading the last scan…'}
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

      {info ? (
        <Text size="xs" tone="warning">
          {info}
        </Text>
      ) : null}
      {read(confirming) && chosen.length > 0 ? <ConfirmBox chosen={chosen} /> : null}
      {focusedItem ? <Details item={focusedItem} /> : null}
      {report ? <LastClean report={report} /> : null}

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
