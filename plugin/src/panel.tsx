// The landing-crew panel: the agents at work, and the units that wait for you outside a session.
// It reads only through the landing-crew Engine API, which serves snapshots, so it opens with no
// wait on GitLab or Jira. You answer a session in the session itself, so the panel has no answers for runs.
import {
  atom, Badge, Button, Callout, Card, EmptyState, Heading, IconButton, Link, plugin, read,
  RelativeTime, Row, set, shell, Stack, Text, type PanelContext
} from 'orca'
import type { Card as DecisionCard, Run, Status, Unit } from './protocol.ts'

const status = atom<Status | null>(null)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)
const confirmStop = atom<string | null>(null)

/** A session that works longer than this gets a warning. */
const LONG_RUN_MS = 90 * 60_000
/** Two missed clock ticks: the status on the panel is then out of date. */
const STALE_MS = 10 * 60_000

async function refresh(): Promise<void> {
  try {
    const answer = await plugin.request('inbox.status', undefined, { timeoutMs: 60_000 })
    if (answer.ok) {
      set(status, answer)
      set(error, null)
    } else {
      set(error, answer.error ?? 'landing-crew gave an error')
    }
  } catch (err) {
    set(error, (err as Error).message)
  }
}

/** Sends one request that changes the engine, then reads the status again. */
async function change(id: string, send: () => Promise<{ ok: boolean; error?: string }>, refused: string): Promise<void> {
  set(busy, id)
  try {
    const result = await send()
    if (!result.ok) set(error, result.error ?? refused)
    else await refresh()
  } catch (err) {
    set(error, (err as Error).message)
  } finally {
    set(busy, null)
    set(confirmStop, null)
  }
}

const answer = (card: DecisionCard, option: string) =>
  change(card.id, () => plugin.request('inbox.answer', { id: card.id, option }), 'the answer was refused')
const stop = (run: Run) => change(run.lease, () => plugin.request('inbox.stop', { lease: run.lease }), 'the stop was refused')
const follow = () => change('follow', () => plugin.request('inbox.follow', undefined), 'the check was refused')
const resume = (unit: Unit) => change(unit.id, () => plugin.request('inbox.resume', { unit: unit.id }), 'the resume was refused')

async function openLink(url: string): Promise<void> {
  try {
    await shell.openExternal(url)
  } catch (err) {
    set(error, (err as Error).message)
  }
}

async function openSession(handle: string): Promise<void> {
  try {
    const result = await plugin.request('inbox.focus', { handle })
    if (!result.ok) set(error, result.error ?? 'Orca did not show the session')
  } catch (err) {
    set(error, (err as Error).message)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('inbox.changed', () => void refresh()))
  void refresh()
}

const isMergeRequest = (url: string): boolean => /\/-\/merge_requests\/\d+/.test(url)

const target = (url: string | null, fallback: string): string => {
  const mr = url ? /\/([^/]+)\/-\/merge_requests\/(\d+)/.exec(url) : null
  return mr ? `${mr[1]}!${mr[2]}` : (url?.split('/').pop() ?? fallback)
}

/** The links to the merge request and to the work item, each once. */
function Links({ id, mr, item }: { id: string; mr: string | null; item: string | null }) {
  const mrUrl = mr && isMergeRequest(mr) ? mr : null
  const work = item ?? (mr && !mrUrl ? mr : null)
  return (
    <Row gap="sm" align="center">
      {mrUrl ? <Link key={`mr-${id}`} onPress={() => openLink(mrUrl)}>Open MR</Link> : null}
      {work ? <Link key={`item-${id}`} onPress={() => openLink(work)}>Open work item</Link> : null}
    </Row>
  )
}

const isLong = (r: Run): boolean => r.status === 'working' && Date.now() - Date.parse(r.started_at) > LONG_RUN_MS

const badge = (r: Run): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; rank: number } =>
  r.status === 'needs_input' ? { label: 'Needs you', tone: 'danger', rank: 0 }
    : r.status === 'failed' ? { label: 'Failed', tone: 'danger', rank: 1 }
    : r.status === 'unknown' ? { label: 'State unknown', tone: 'warning', rank: 2 }
    : isLong(r) ? { label: 'Long run', tone: 'warning', rank: 3 }
    : r.status === 'working' ? { label: 'Working', tone: 'accent', rank: 4 }
    : { label: 'Finished', tone: 'success', rank: 5 }

function RunCard({ run }: { run: Run }) {
  const b = badge(run)
  const confirming = read(confirmStop) === run.lease
  return (
    <Card title={`${target(run.url, run.unit)} · ${run.kinds.join(' + ')}`}>
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={b.tone}>{b.label}</Badge>
          <Text size="xs" muted>Started <RelativeTime at={Date.parse(run.started_at)} /></Text>
        </Row>
        {run.question ? <Text size="sm">{run.question.slice(0, 300)}</Text> : null}
        {run.reason ? <Text size="xs" muted>{run.reason}</Text> : null}
        {confirming ? (
          <Row gap="xs" align="center" wrap>
            <Text size="xs">Stop this agent? Landing crew closes its session.</Text>
            <Button key={`confirm-stop-${run.lease}`} size="sm" tone="danger" disabled={read(busy) !== null} onPress={() => stop(run)}>Stop</Button>
            <Button key={`keep-${run.lease}`} size="sm" variant="ghost" onPress={() => set(confirmStop, null)}>Keep</Button>
          </Row>
        ) : (
          <Row gap="sm" align="center" wrap>
            {run.handle && run.session_open !== false ? <Link key={`session-${run.lease}`} onPress={() => openSession(run.handle)}>Open session</Link> : null}
            <Links id={run.lease} mr={run.url} item={run.item_url} />
            <Button key={`stop-${run.lease}`} size="sm" variant="ghost" tone="danger" onPress={() => set(confirmStop, run.lease)}>Stop</Button>
          </Row>
        )}
      </Stack>
    </Card>
  )
}

const OPTION_LABEL: Record<string, string> = { run: 'Start', skip: 'Skip' }

/** A step of class 5 or higher: it starts only after you say so, so it has no session yet. */
function WaitCard({ card, unit }: { card: DecisionCard; unit: Unit | undefined }) {
  return (
    <Card title={`${target(card.url, card.unit)} · waits to start`}>
      <Stack gap="xs">
        <Text size="sm">{card.question}</Text>
        <Text size="xs" muted>
          {`${OPTION_LABEL[card.default] ?? card.default} by default, `}<RelativeTime at={Date.parse(card.expires_at)} />. If wrong: {card.cost_if_wrong}
        </Text>
        <Row gap="sm" align="center" wrap>
          {card.options.map((option) => (
            <Button
              size="sm"
              variant={option === card.default ? 'outline' : 'solid'}
              disabled={read(busy) !== null}
              onPress={() => answer(card, option)}
            >
              {OPTION_LABEL[option] ?? option}
            </Button>
          ))}
          <Links id={card.id} mr={card.url} item={unit?.item_url ?? null} />
        </Row>
      </Stack>
    </Card>
  )
}

const isStuck = (u: Unit): boolean => !!u.stuck_since || !!u.blocked || u.state === 'REGRESSED' || u.paused

function StuckCard({ unit }: { unit: Unit }) {
  const since = unit.blocked?.since ?? unit.stuck_since
  const note = [unit.mark, unit.paused ? 'paused' : null, unit.blocked?.reason ?? null].filter(Boolean).join(' · ')
  const mr = unit.urls.find(isMergeRequest) ?? null
  return (
    <Card title={target(mr ?? unit.item_url, unit.id)}>
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={unit.state === 'REGRESSED' ? 'danger' : 'warning'}>{unit.state}</Badge>
          {since ? <Text size="xs" muted>Stuck since <RelativeTime at={Date.parse(since)} /></Text> : null}
        </Row>
        {note ? <Text size="xs" muted>{note}</Text> : null}
        <Row gap="sm" align="center" wrap>
          <Links id={unit.id} mr={mr} item={unit.item_url} />
          {unit.paused ? (
            <Button key={`resume-${unit.id}`} size="sm" variant="ghost" disabled={read(busy) !== null} onPress={() => resume(unit)}>Resume</Button>
          ) : null}
        </Row>
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const s = read(status)
  const problem = read(error)
  const units = s?.units ?? []
  const waiting = s?.decisions ?? []
  const stuck = units.filter(isStuck)
  const runs = [...(s?.runs ?? [])].sort((a: Run, b: Run) => badge(a).rank - badge(b).rank || Date.parse(a.started_at) - Date.parse(b.started_at))
  const checked = s?.last_tick ? Date.parse(s.last_tick) : null
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Landing crew</Heading>
        <Row gap="xs" align="center">
          <Button key="follow" size="sm" variant="ghost" disabled={read(busy) !== null} onPress={follow}>Check now</Button>
          <IconButton icon="refresh" label="Refresh" onPress={refresh} />
        </Row>
      </Row>
      {checked ? <Text size="xs" muted>Sessions checked <RelativeTime at={checked} /></Text> : null}
      {checked && Date.now() - checked > STALE_MS ? (
        <Callout tone="warning" title="The status is out of date">
          The engine did not check the sessions for more than 10 minutes. Make sure that the clock job runs, or press Check now.
        </Callout>
      ) : null}
      {problem ? <Callout tone="danger" title="landing-crew">{problem}</Callout> : null}
      {s?.health?.runtime_broken ? (
        <Callout tone="warning" title="Sessions do not start">{s.health.runtime_broken}</Callout>
      ) : null}
      <Heading level={3}>{`Dispatched agents (${runs.length})`}</Heading>
      {runs.length ? <Stack gap="sm">{runs.map((r: Run) => <RunCard run={r} />)}</Stack>
        : <EmptyState title="No agents at work" icon="bot" />}
      {waiting.length + stuck.length ? (
        <>
          <Heading level={3}>{`Stuck units (${waiting.length + stuck.length})`}</Heading>
          <Stack gap="sm">
            {waiting.map((card: DecisionCard) => <WaitCard card={card} unit={units.find((u: Unit) => u.id === card.unit)} />)}
            {stuck.map((u: Unit) => <StuckCard unit={u} />)}
          </Stack>
        </>
      ) : null}
      {s ? null : <Text muted size="xs">Loading the engine status…</Text>}
    </Stack>
  )
}
