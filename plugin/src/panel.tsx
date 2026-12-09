// The decision inbox: decisions to make, stuck units, and running agents. It reads only through
// the landing-crew Engine API, which serves snapshots, so it opens with no wait on GitLab or Jira.
import {
  atom, Badge, Button, Callout, Card, CodeView, Collapsible, EmptyState, Heading, IconButton, Link, List, ListItem, plugin, read,
  RelativeTime, Row, set, shell, Stack, Text, type PanelContext
} from 'orca'
import type { Card as DecisionCard, Run, Status, Unit } from './protocol.ts'

const status = atom<Status | null>(null)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)
const confirmStop = atom<string | null>(null)

/** A session that works longer than this gets a warning. */
const LONG_RUN_MS = 90 * 60_000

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

async function answer(card: DecisionCard, option: string): Promise<void> {
  set(busy, card.id)
  try {
    const result = await plugin.request('inbox.answer', { id: card.id, option })
    if (!result.ok) set(error, result.error ?? 'the answer was refused')
    else await refresh()
  } catch (err) {
    set(error, (err as Error).message)
  } finally {
    set(busy, null)
  }
}

async function openLink(url: string): Promise<void> {
  try {
    await shell.openExternal(url)
  } catch (err) {
    set(error, (err as Error).message)
  }
}

async function openSession(handle: string, fallback: string | null): Promise<void> {
  try {
    const result = await plugin.request('inbox.focus', { handle })
    if (result.ok) return
    if (fallback) await openLink(fallback)
    else set(error, result.error ?? 'Orca did not show the session')
  } catch (err) {
    set(error, (err as Error).message)
  }
}

async function stop(run: Run): Promise<void> {
  set(busy, run.lease)
  try {
    const result = await plugin.request('inbox.stop', { lease: run.lease })
    if (!result.ok) set(error, result.error ?? 'the stop was refused')
    else await refresh()
  } catch (err) {
    set(error, (err as Error).message)
  } finally {
    set(busy, null)
    set(confirmStop, null)
  }
}

export function setup(_ctx: PanelContext): void {
  void refresh()
}

const target = (url: string | null, fallback: string): string => {
  const mr = url ? /\/([^/]+)\/-\/merge_requests\/(\d+)/.exec(url) : null
  return mr ? `${mr[1]}!${mr[2]}` : (url?.split('/').pop() ?? fallback)
}

function Decision({ card, session }: { card: DecisionCard; session: string | null }) {
  return (
    <Card title={card.question}>
      <Stack gap="xs">
        <Text size="xs" muted>
          Default {card.default}, taken <RelativeTime at={Date.parse(card.expires_at)} />. If wrong: {card.cost_if_wrong}
        </Text>
        <Row gap="sm" wrap>
          {session ? <Link key={`session-${card.id}`} onPress={() => openSession(session, card.url)}>Open session</Link> : null}
          {card.url ? <Link onPress={() => openLink(card.url!)}>{`Open ${target(card.url, card.id)}`}</Link> : null}
        </Row>
        {card.diff_excerpt ? <CodeView code={card.diff_excerpt} language="diff" /> : null}
        <Row gap="xs" wrap>
          {card.options.map((option) => (
            <Button
              variant={option === card.default ? 'outline' : 'solid'}
              disabled={read(busy) !== null}
              onPress={() => answer(card, option)}
            >
              {option}
            </Button>
          ))}
        </Row>
      </Stack>
    </Card>
  )
}

const isLive = (r: Run): boolean => r.status === 'working' || r.status === 'needs_input' || r.status === 'unknown'
const isLong = (r: Run): boolean => r.status === 'working' && Date.now() - Date.parse(r.started_at) > LONG_RUN_MS

const badge = (r: Run): { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; rank: number } =>
  r.status === 'needs_input' ? { label: 'Needs you', tone: 'danger', rank: 0 }
    : r.status === 'unknown' ? { label: 'State unknown', tone: 'warning', rank: 1 }
    : isLong(r) ? { label: 'Long run', tone: 'warning', rank: 2 }
    : r.status === 'working' ? { label: 'Working', tone: 'accent', rank: 3 }
    : r.status === 'finished' ? { label: 'Finished', tone: 'success', rank: 4 }
    : { label: 'Failed', tone: 'danger', rank: 4 }

function RunCard({ run }: { run: Run }) {
  const b = badge(run)
  const live = isLive(run)
  const confirming = read(confirmStop) === run.lease
  return (
    <Card title={`${target(run.url, run.unit)} · ${run.kinds.join(' + ')}`}>
      <Stack gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={b.tone}>{b.label}</Badge>
          <Text size="xs" muted>
            {live ? 'Started ' : 'Ended '}<RelativeTime at={Date.parse(live ? run.started_at : run.status_since)} />
          </Text>
        </Row>
        {run.reason ? <Text size="xs" muted>{run.reason}</Text> : null}
        {confirming ? (
          <Row gap="xs" align="center" wrap>
            <Text size="xs">Stop this agent? Landing crew closes its session.</Text>
            <Button key={`confirm-stop-${run.lease}`} size="sm" tone="danger" disabled={read(busy) !== null} onPress={() => stop(run)}>Stop</Button>
            <Button key={`keep-${run.lease}`} size="sm" variant="ghost" onPress={() => set(confirmStop, null)}>Keep</Button>
          </Row>
        ) : (
          <Row gap="sm" align="center" wrap>
            {run.handle && run.session_open !== false ? <Link key={`session-${run.lease}`} onPress={() => openSession(run.handle, null)}>Open session</Link> : null}
            {run.url ? <Link key={`mr-${run.lease}`} onPress={() => openLink(run.url!)}>{`Open ${target(run.url, run.unit)}`}</Link> : null}
            {live ? <Button key={`stop-${run.lease}`} size="sm" variant="ghost" tone="danger" onPress={() => set(confirmStop, run.lease)}>Stop</Button> : null}
          </Row>
        )}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const s = read(status)
  const problem = read(error)
  const cards = s?.decisions ?? []
  const stuck = (s?.units ?? []).filter((u: Unit) => u.stuck_since || u.state === 'REGRESSED' || u.paused)
  const runs = s?.runs ?? []
  const running = runs.filter(isLive).sort((a: Run, b: Run) => badge(a).rank - badge(b).rank || Date.parse(a.started_at) - Date.parse(b.started_at))
  const ended = runs.filter((r: Run) => !isLive(r)).sort((a: Run, b: Run) => Date.parse(b.status_since) - Date.parse(a.status_since))
  const sessionOf = (card: DecisionCard) => runs.find((r: Run) => r.lease === card.lease && r.session_open !== false)?.handle || null
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Landing crew</Heading>
        <IconButton icon="refresh" label="Refresh" onPress={refresh} />
      </Row>
      {problem ? <Callout tone="danger" title="landing-crew">{problem}</Callout> : null}
      {s?.health?.runtime_broken ? (
        <Callout tone="warning" title="Sessions do not start">{s.health.runtime_broken}</Callout>
      ) : null}
      <Heading level={3}>{`Decisions (${cards.length})`}</Heading>
      {cards.length ? <Stack gap="sm">{cards.map((card: DecisionCard) => <Decision card={card} session={card.lease ? sessionOf(card) : null} />)}</Stack>
        : <EmptyState title="No decisions to make" icon="check" />}
      <Heading level={3}>{`Stuck units (${stuck.length})`}</Heading>
      {stuck.length ? (
        <List label="Stuck units">
          {stuck.map((u: Unit) => (
            <ListItem
              title={target(u.urls[0] ?? null, u.id)}
              description={[u.state, u.mark, u.paused ? 'paused' : null].filter(Boolean).join(' · ')}
              icon="warning"
              onPress={u.urls[0] ? () => openLink(u.urls[0]!) : undefined}
            />
          ))}
        </List>
      ) : <EmptyState title="Nothing is stuck" icon="check" />}
      <Heading level={3}>{`Running agents (${running.length})`}</Heading>
      {running.length ? <Stack gap="sm">{running.map((r: Run) => <RunCard run={r} />)}</Stack>
        : <EmptyState title="No agents at work" icon="bot" />}
      {ended.length ? (
        <Collapsible title={`Ended runs (${ended.length})`}>
          <Stack gap="sm">{ended.map((r: Run) => <RunCard run={r} />)}</Stack>
        </Collapsible>
      ) : null}
      {s ? null : <Text muted size="xs">Loading the engine status…</Text>}
      {cards.some((c: DecisionCard) => c.id === read(busy)) ? <Badge tone="accent">sending the answer</Badge> : null}
    </Stack>
  )
}
