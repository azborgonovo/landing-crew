// The decision inbox: decisions to make, stuck units, and running agents. It reads only through
// the landing-crew Engine API, which serves snapshots, so it opens with no wait on GitLab or Jira.
import {
  atom, Badge, Button, Callout, Card, CodeView, EmptyState, Heading, IconButton, Link, List, ListItem, plugin, read,
  RelativeTime, Row, set, shell, Stack, Text, type PanelContext
} from 'orca'
import type { Card as DecisionCard, Run, Status, Unit } from './protocol.ts'

const status = atom<Status | null>(null)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)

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

async function openSession(handle: string): Promise<void> {
  try {
    const result = await plugin.request('inbox.focus', { handle })
    if (!result.ok) set(error, result.error ?? 'Orca did not show the session')
  } catch (err) {
    set(error, (err as Error).message)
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
          {session ? <Link onPress={() => openSession(session)}>Open session</Link> : null}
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

const live = (r: Run): boolean => r.status === 'working' || r.status === 'needs_input' || r.status === 'unknown'

const warning = (r: Run): string | null =>
  r.status === 'needs_input' ? 'needs you'
    : r.status === 'unknown' ? 'state unknown'
    : r.status === 'working' && Date.now() - Date.parse(r.started_at) > LONG_RUN_MS ? 'long run'
    : null

export default function Panel() {
  const s = read(status)
  const problem = read(error)
  const cards = s?.decisions ?? []
  const stuck = (s?.units ?? []).filter((u: Unit) => u.stuck_since || u.state === 'REGRESSED' || u.paused)
  const runs = s?.runs ?? []
  const sessionOf = (card: DecisionCard) => runs.find((r: Run) => r.lease === card.lease && live(r))?.handle || null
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
      <Heading level={3}>{`Running agents (${runs.length})`}</Heading>
      {runs.length ? (
        <List label="Running agents">
          {runs.map((r: Run) => (
            <ListItem
              title={target(r.url, r.unit)}
              description={`${r.kinds.join(' + ')} · ${r.status}${warning(r) ? ` · ${warning(r)}` : ''}`}
              icon="agent"
              onPress={r.handle && live(r) ? () => openSession(r.handle) : r.url ? () => openLink(r.url!) : undefined}
            />
          ))}
        </List>
      ) : <EmptyState title="No agents at work" icon="bot" />}
      {s ? null : <Text muted size="xs">Loading the engine status…</Text>}
      {cards.some((c: DecisionCard) => c.id === read(busy)) ? <Badge tone="accent">sending the answer</Badge> : null}
    </Stack>
  )
}
