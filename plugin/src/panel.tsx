// The landing-crew panel: the agents at work, and the units that wait for you outside a session.
// It reads only through the landing-crew Engine API, which serves snapshots, so it opens with no
// wait on GitLab or Jira. You answer a session in the session itself, so the panel has no answers for runs.
import {
  atom, Badge, Button, Callout, EmptyState, Heading, IconButton, Link, List, ListItem, plugin, read,
  RelativeTime, Row, set, shell, Skeleton, Spinner, Stack, Text, type IconName, type PanelContext, type Tone
} from 'orca'
import type { Card as DecisionCard, Run, Status, Unit } from './protocol.ts'

const status = atom<Status | null>(null)
const loading = atom(false)
const error = atom<string | null>(null)
const busy = atom<string | null>(null)
const confirmStop = atom<string | null>(null)
const showFinished = atom(false)

/** A session that works longer than this gets a warning. */
const LONG_RUN_MS = 90 * 60_000
/** Two missed clock ticks: the status on the panel is then out of date. */
const STALE_MS = 10 * 60_000

async function refresh(): Promise<void> {
  if (read(loading)) return
  set(loading, true)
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
  } finally {
    set(loading, false)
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
const complete = (run: Run) => change(run.lease, () => plugin.request('inbox.complete', { lease: run.lease }), 'the completion was refused')
const close = (run: Run) => change(run.lease, () => plugin.request('inbox.close', { lease: run.lease }), 'the close was refused')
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
    // Closing a terminal does not rewrite the projections, so only a new status hides its button.
    if (result.closed) await refresh()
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

/** The buttons to the merge request and to the work item, each once. */
function Links({ id, mr, item }: { id: string; mr: string | null; item: string | null }) {
  const mrUrl = mr && isMergeRequest(mr) ? mr : null
  const work = item ?? (mr && !mrUrl ? mr : null)
  return (
    <Row gap="none" align="center">
      {mrUrl ? <IconButton key={`mr-${id}`} icon="branch" label="Open MR" variant="ghost" size="sm" onPress={() => openLink(mrUrl)} /> : null}
      {work ? <IconButton key={`item-${id}`} icon="open-external" label="Open work item" variant="ghost" size="sm" onPress={() => openLink(work)} /> : null}
    </Row>
  )
}

const GIST_MAX = 120

/** The first sentence of a question, without links or Markdown marks, for one glance. */
export function gist(question: string): string {
  const text = question.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<?https?:\/\/[^\s<>]*[^\s<>.,;:!?)]>?/g, '').replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ').replace(/\s+([:.,;?!])/g, '$1').replace(/[:;,]+([.?!])/g, '$1').trim()
  const first = /^.+?[.?!](?=\s|$)/.exec(text)?.[0] ?? text
  return first.length > GIST_MAX ? `${first.slice(0, GIST_MAX - 1)}…` : first
}

const isLong = (r: Run): boolean => r.status === 'working' && Date.now() - Date.parse(r.started_at) > LONG_RUN_MS

type Look = { label: string; tone: Tone; icon: IconName; rank: number }

const look = (r: Run): Look =>
  r.status === 'needs_input' ? { label: 'Needs you', tone: 'danger', icon: 'bell', rank: 0 }
    : r.status === 'failed' ? { label: 'Failed', tone: 'danger', icon: 'error', rank: 1 }
    : r.status === 'unknown' ? { label: 'State unknown', tone: 'warning', icon: 'warning', rank: 2 }
    : r.status === 'review' ? { label: 'Review', tone: 'warning', icon: 'flag', rank: 3 }
    : isLong(r) ? { label: 'Long run', tone: 'warning', icon: 'activity', rank: 4 }
    : r.status === 'working' ? { label: 'Working', tone: 'neutral', icon: 'agent', rank: 5 }
    : { label: 'Completed', tone: 'success', icon: 'check', rank: 6 }

const needsYou = (r: Run): boolean => look(r).rank <= 2
const isFinished = (r: Run): boolean => r.status === 'finished'
const inReview = (r: Run): boolean => r.status === 'review'

function RunItem({ run }: { run: Run }) {
  const l = look(run)
  const confirming = read(confirmStop) === run.lease
  return (
    <ListItem icon={l.icon} title={`${target(run.url, run.unit)} · ${run.label ?? run.kinds.join(' + ')}`}>
      <Stack gap="xs">
        <Row gap="xs" align="center" justify="between">
          <Row gap="xs" align="center">
            <Badge tone={l.tone}>{l.label}</Badge>
            <Text size="xs" muted><RelativeTime at={Date.parse(isFinished(run) || inReview(run) ? run.status_since : run.started_at)} format="short" /></Text>
          </Row>
          {confirming ? null : (
            <Row gap="none" align="center">
              {run.handle && run.session_open !== false ? (
                <IconButton key={`session-${run.lease}`} icon="terminal" label="Open session" variant="ghost" size="sm" onPress={() => openSession(run.handle)} />
              ) : null}
              <Links id={run.lease} mr={run.url} item={run.item_url} />
              {inReview(run) ? (
                <IconButton key={`complete-${run.lease}`} icon="check" label="Mark complete" variant="ghost" size="sm" disabled={read(busy) !== null} onPress={() => complete(run)} />
              ) : null}
              {run.session_open === false ? null : isFinished(run) ? (
                <IconButton key={`close-${run.lease}`} icon="check" label="Close session" variant="ghost" size="sm" disabled={read(busy) !== null} onPress={() => close(run)} />
              ) : (
                <IconButton key={`stop-${run.lease}`} icon="stop" label="Stop agent" variant="ghost" size="sm" onPress={() => set(confirmStop, run.lease)} />
              )}
            </Row>
          )}
        </Row>
        {run.summary ? <Text size="sm" weight="medium">{run.summary}</Text>
          : run.question ? <Text size="sm">{gist(run.question)}</Text> : null}
        {run.evidence?.length ? (
          <Row gap="sm" align="center" wrap>
            {run.evidence.map((e, i) => <Link key={`evidence-${run.lease}-${i}`} onPress={() => openLink(e.url)}>{e.label}</Link>)}
          </Row>
        ) : null}
        {run.reason ? <Text size="xs" muted>{run.reason}</Text> : null}
        {confirming ? (
          <Row gap="xs" align="center" justify="between" wrap>
            <Text size="xs">Stop this agent? Landing crew closes its session.</Text>
            <Row gap="xs" align="center">
              <Button key={`keep-${run.lease}`} size="sm" variant="ghost" onPress={() => set(confirmStop, null)}>Cancel</Button>
              <Button key={`confirm-stop-${run.lease}`} size="sm" tone="danger" disabled={read(busy) !== null} onPress={() => stop(run)}>Stop</Button>
            </Row>
          </Row>
        ) : null}
      </Stack>
    </ListItem>
  )
}

const OPTION_LABEL: Record<string, string> = { run: 'Start', skip: 'Skip' }

/** A step that asks first: it starts only after you say so, so it has no session yet. */
function WaitItem({ card, unit }: { card: DecisionCard; unit: Unit | undefined }) {
  return (
    <ListItem icon="pause" title={`${target(card.url, card.unit)} · waits to start`}>
      <Stack gap="xs">
        <Text size="sm">{card.question}</Text>
        <Text size="xs" muted>
          {`${OPTION_LABEL[card.default] ?? card.default} by default, `}<RelativeTime at={Date.parse(card.expires_at)} />.{card.cost_if_wrong ? ` If wrong: ${card.cost_if_wrong}` : ''}
        </Text>
        <Row gap="xs" align="center" justify="between">
          <Row gap="xs" align="center">
            {card.options.map((option) => (
              <Button
                size="sm"
                variant={option === card.default ? 'outline' : 'solid'}
                tone={option === card.default ? 'neutral' : 'accent'}
                disabled={read(busy) !== null}
                onPress={() => answer(card, option)}
              >
                {OPTION_LABEL[option] ?? option}
              </Button>
            ))}
          </Row>
          <Links id={card.id} mr={card.url} item={unit?.item_url ?? null} />
        </Row>
      </Stack>
    </ListItem>
  )
}

const isStuck = (u: Unit): boolean => !!u.stuck_since || !!u.blocked || u.state === 'REGRESSED' || u.paused

function StuckItem({ unit }: { unit: Unit }) {
  const since = unit.blocked?.since ?? unit.stuck_since
  const note = [unit.mark, unit.paused ? 'paused' : null, unit.blocked?.reason ?? null].filter(Boolean).join(' · ')
  const mr = unit.urls.find(isMergeRequest) ?? null
  const regressed = unit.state === 'REGRESSED'
  return (
    <ListItem icon={regressed ? 'error' : unit.paused ? 'pause' : 'warning'} title={target(mr ?? unit.item_url, unit.id)}>
      <Stack gap="xs">
        <Row gap="xs" align="center" justify="between">
          <Row gap="xs" align="center">
            <Badge tone={regressed ? 'danger' : 'warning'}>{unit.state}</Badge>
            {since ? <Text size="xs" muted>Stuck <RelativeTime at={Date.parse(since)} format="short" /></Text> : null}
          </Row>
          <Row gap="none" align="center">
            {unit.paused ? (
              <IconButton key={`resume-${unit.id}`} icon="play" label="Resume" variant="ghost" size="sm" disabled={read(busy) !== null} onPress={() => resume(unit)} />
            ) : null}
            <Links id={unit.id} mr={mr} item={unit.item_url} />
          </Row>
        </Row>
        {note ? <Text size="xs" muted>{note}</Text> : null}
      </Stack>
    </ListItem>
  )
}

function Summary({ runs, waiting, checked }: { runs: Run[]; waiting: number; checked: number | null }) {
  const attention = runs.filter(needsYou).length + waiting
  const review = runs.filter(inReview).length
  const working = runs.filter((r) => !needsYou(r) && !inReview(r)).length
  return (
    <Row gap="xs" align="center" wrap>
      {attention ? <Badge tone="danger">{`${attention} need${attention === 1 ? 's' : ''} you`}</Badge> : null}
      <Text size="xs" muted>
        {`${working} at work`}
        {review ? ` · ${review} to review` : null}
        {checked ? <> · sessions checked <RelativeTime at={checked} format="short" /></> : null}
      </Text>
    </Row>
  )
}

export default function Panel() {
  const s = read(status)
  const problem = read(error)
  const units = s?.units ?? []
  const waiting = s?.decisions ?? []
  const stuck = units.filter(isStuck)
  const sorted = [...(s?.runs ?? [])].sort((a: Run, b: Run) => look(a).rank - look(b).rank || Date.parse(a.started_at) - Date.parse(b.started_at))
  const runs = sorted.filter((r: Run) => !isFinished(r))
  const finished = sorted.filter(isFinished)
  const checked = s?.last_tick ? Date.parse(s.last_tick) : null
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading>Landing crew</Heading>
          <Row gap="xs" align="center">
            <Button key="follow" size="sm" variant="ghost" disabled={read(busy) !== null} onPress={follow}>Check now</Button>
            {read(loading) ? <Spinner label="Reading the engine status" labelHidden />
              : <IconButton icon="refresh" label="Refresh" variant="ghost" size="sm" onPress={refresh} />}
          </Row>
        </Row>
        {s ? <Summary runs={runs} waiting={waiting.length} checked={checked} /> : null}
      </Stack>
      {checked && Date.now() - checked > STALE_MS ? (
        <Callout tone="warning" icon="warning" title="The status is out of date">
          The engine did not check the sessions for more than 10 minutes. Make sure that the clock job runs, or press Check now.
        </Callout>
      ) : null}
      {problem ? (
        <Callout tone="danger" icon="error" title="landing-crew">
          <Stack gap="xs">
            <Text size="sm">{problem}</Text>
            <Row gap="xs">
              <Button key="dismiss-error" size="sm" variant="ghost" onPress={() => set(error, null)}>Dismiss</Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
      {s?.health?.runtime_broken ? (
        <Callout tone="warning" icon="warning" title="Sessions do not start">{s.health.runtime_broken}</Callout>
      ) : null}
      {s ? (
        <>
          <Stack gap="xs">
            <Heading level={3}>{`Dispatched agents (${runs.length})`}</Heading>
            {runs.length ? <List label="Dispatched agents">{runs.map((r: Run) => <RunItem run={r} />)}</List>
              : <EmptyState title="No agents at work" description="An agent shows here when landing-crew starts a session." icon="bot" />}
          </Stack>
          {finished.length ? (
            <Stack gap="xs">
              <Row justify="between" align="center">
                <Heading level={3}>{`Completed (${finished.length})`}</Heading>
                <IconButton
                  key="toggle-finished"
                  icon={read(showFinished) ? 'collapse' : 'expand'}
                  label={read(showFinished) ? 'Hide completed runs' : 'Show completed runs'}
                  variant="ghost"
                  size="sm"
                  onPress={() => set(showFinished, !read(showFinished))}
                />
              </Row>
              {read(showFinished) ? <List label="Completed">{finished.map((r: Run) => <RunItem run={r} />)}</List> : null}
            </Stack>
          ) : null}
          {waiting.length + stuck.length ? (
            <Stack gap="xs">
              <Heading level={3}>{`Stuck units (${waiting.length + stuck.length})`}</Heading>
              <List label="Stuck units">
                {waiting.map((card: DecisionCard) => <WaitItem card={card} unit={units.find((u: Unit) => u.id === card.unit)} />)}
                {stuck.map((u: Unit) => <StuckItem unit={u} />)}
              </List>
            </Stack>
          ) : null}
        </>
      ) : problem ? null : <Skeleton lines={4} label="Loading the engine status" />}
    </Stack>
  )
}
