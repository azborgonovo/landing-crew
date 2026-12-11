import { envelope, type Envelope, type Instant } from '../src/core/index.ts'
import type { DeliveryConfig } from '../src/delivery/index.ts'
import { at, change, recv, runFinished, runStarted } from './helpers.ts'

export interface Scenario {
  events: Envelope[]
  now: Instant
  /** Changes to the delivery configuration of the tests. */
  config?: Partial<DeliveryConfig>
}

type Change = ReturnType<typeof change>

export const merged = (c: Change, min = 1) =>
  recv('change.merged', { change: c, sha: `sha${c.ref.slice(-1)}`, merged_at: at(min) }, { received: at(min) })
export const deployed = (c: Change, min = 2) =>
  recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { received: at(min), at: at(min), refs: [c.ref, 'deploy:production@d1'] })
const opened = (c: Change, options: Parameters<typeof recv>[2] = {}) => recv('change.opened', { change: c }, options)
const ciFailed = (c: Change, pipeline: number, cause: string, min: number, options: Parameters<typeof recv>[2] = {}) =>
  recv('ci.failed', { change: c, pipeline, failed_jobs: ['lint'], cause }, { received: at(min), ...options })
const item = (key: string, triaged: boolean, min = 0, options: Parameters<typeof recv>[2] = {}) =>
  recv('item.created', { item: { key, url: `https://tracker.example/browse/${key}`, title: `Item ${key}` }, triaged },
    { refs: [`item:jira/${key}`], received: at(min), ...options })
const paused = (unit: string, min = 0): Envelope => envelope('unit.paused', at(min), [], { unit })
const deployedAs = (c: Change, id: string, min = 2) =>
  recv('deploy.succeeded', { change: c, env: 'production', sha: `d${min}` }, { id, received: at(min), at: at(min), refs: [c.ref, `deploy:production@d${min}`] })
const ran = (lease: string, unit: string, kind: string, signals: string[], min: number, outcome: 'succeeded' | 'failed', evidence = '') =>
  [runStarted(lease, unit, [kind], signals, { at: at(min) }), runFinished(lease, outcome, evidence, at(min + 10))]
const retried = (unit: string, min: number): Envelope => envelope('unit.retried', at(min), [], { unit })
const regressed = (key: string, id: string, min: number) =>
  recv('regression.detected', { fingerprint: id }, { id, refs: [`item:jira/${key}`], received: at(min) })

const two = { a: change({ n: 1, branch: 'PROJ-1-a' }), b: change({ n: 2, branch: 'PROJ-1-b' }) }
const services = { a: change({ n: 1, branch: 'PROJ-2-a' }), b: change({ n: 1, repo: 'gitlab.example/my-group/api', branch: 'PROJ-2-b' }) }
const c = change()
const proj3 = change({ branch: 'PROJ-3' })
const proj4 = change({ branch: 'PROJ-4' })
const proj4Closed = [merged(proj4), deployed(proj4), runStarted('l1', 'item:jira/PROJ-4', ['verify'], [], { at: at(70) }),
  runFinished('l1', 'succeeded', 'ok', at(80)), recv('announce.posted', {}, { refs: ['item:jira/PROJ-4'], received: at(81) })]
const theirs = change({ n: 7, mine: false })
const ci9 = ciFailed(c, 9, 'own', 1)

/** The event logs of the delivery tests, by name. tests/fixtures/scenario-plans.json holds the expected plan of each. */
export const scenarios = {
  'an item with one of two MRs merged': { events: [opened(two.a), opened(two.b), merged(two.a)], now: at(10_000) },
  'an item with one of two services deployed': { events: [merged(services.a), merged(services.b), deployed(services.a)], now: at(10_000) },
  'an item with every service deployed': { events: [merged(services.a), merged(services.b), deployed(services.a), deployed(services.b, 3)], now: at(10_000) },
  'a verify run that found no traffic': {
    events: [merged(c), deployed(c), runStarted('l1', c.ref, ['verify'], [], { at: at(70) }), runFinished('l1', 'succeeded', 'traffic: none', at(80))],
    now: at(100)
  },
  'a verified unit with its feature flag off': {
    events: [merged(proj3), deployed(proj3), runStarted('l1', 'item:jira/PROJ-3', ['verify'], [], { at: at(70) }),
      runFinished('l1', 'succeeded', 'all criteria hold', at(80)),
      recv('flag.changed', { state: 'off' }, { refs: ['item:jira/PROJ-3'], received: at(81) })],
    now: at(100),
    config: { flags: true }
  },
  'a closed unit': { events: proj4Closed, now: at(80 + 1440 + 1) },
  'a regression after close': {
    events: [...proj4Closed, recv('regression.detected', { fingerprint: 'e1' }, { refs: ['item:jira/PROJ-4'], received: at(3000) })],
    now: at(3001)
  },
  'a revert after the deploy': { events: [merged(c), deployed(c), recv('change.reverted', { change: c }, { received: at(5) })], now: at(10_000) },
  'a failed pipeline of your own change': { events: [opened(c), ci9], now: at(5) },
  'a rebase, a comment and its pipeline': {
    events: [opened(c), recv('change.needs_rebase', { change: c, sha: 'abc', shared: false }),
      recv('review.submitted', { change: c, reason: 'review', threads: 2 })],
    now: at(5)
  },
  'an MR in review and a merged MR': { events: [opened(c), merged(change({ n: 2 }))], now: at(5) },
  'an MR with no tracker key': { events: [opened(change({ branch: 'fix-typo', title: 'Fix a typo' }))], now: at(5) },
  'an MR in production before the verify delay': { events: [merged(c), deployed(c, 10)], now: at(30) },
  'an MR in production after the verify delay': { events: [merged(c), deployed(c, 10)], now: at(71) },
  'an MR in production with no verify step': { events: [merged(c), deployed(c, 10)], now: at(11), config: { goal: 'DEPLOYED' } },
  'a project with no production deploy': {
    events: [merged(c), recv('deploy.unavailable', { change: c, env: 'production' })], now: at(5000), config: { goal: 'VERIFIED' }
  },
  'two MRs stuck before production': { events: [merged(change({ n: 1 })), merged(change({ n: 2 }))], now: at(2881), config: { goal: 'VERIFIED' } },
  'a retry of a unit that was in production at the first run': {
    events: [merged(c), recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { baseline: true, at: at(2) }),
      envelope('unit.retried', at(400), [], { unit: c.ref })],
    now: at(500),
    config: { goal: 'VERIFIED' }
  },
  'an MR in production at the first run': {
    events: [merged(c), recv('deploy.succeeded', { change: c, env: 'production', sha: 'd1' }, { baseline: true, at: at(2) })],
    now: at(500),
    config: { goal: 'VERIFIED' }
  },
  'a rebase and a failed pipeline at once': {
    events: [opened(c), recv('change.needs_rebase', { change: c, sha: 'abc1234', shared: false }, { received: at(1) }), ciFailed(c, 9, 'own', 1)],
    now: at(2)
  },
  'a pipeline that the target branch fails too': { events: [opened(c), ciFailed(c, 10, 'shared', 3)], now: at(4) },
  'a pipeline with no failed job in the code': { events: [opened(c), ciFailed(c, 12, 'none', 3)], now: at(4) },
  'baseline signals': {
    events: [opened(c, { baseline: true }), ciFailed(c, 9, 'own', 0, { baseline: true }),
      recv('review.requested', { change: change({ n: 3, mine: false }) }, { baseline: true })],
    now: at(5)
  },
  'a fix run on a failed pipeline': {
    events: [opened(c), ci9, runStarted('l1', c.ref, ['fix-ci'], [ci9.payload.signal.id], { at: at(3), refs: [c.ref, `branch:${c.repo}@${c.branch}`] })],
    now: at(4)
  },
  'a failed pipeline after a fix run': {
    events: [opened(c), ci9, runStarted('l1', c.ref, ['fix-ci'], [ci9.payload.signal.id], { at: at(3), refs: [c.ref, `branch:${c.repo}@${c.branch}`] }),
      ciFailed(c, 11, 'own', 20)],
    now: at(21)
  },
  'a staging deploy': {
    events: [merged(c), recv('deploy.succeeded', { change: c, env: 'staging', sha: 'd1' }, { received: at(2), at: at(2), refs: [c.ref, 'deploy:staging@d1'] })],
    now: at(10_000)
  },
  'a deploy with no environment': {
    events: [merged(c), recv('deploy.succeeded', { change: c, sha: 'd1' }, { received: at(2), at: at(2), refs: [c.ref] })], now: at(10_000)
  },
  'an alert with no change and no work item': {
    events: [recv('alert.fired', { severity: 'high' }, { refs: ['alert:alerts.example/1', 'alert:alerts.example/2'], received: at(1) })],
    now: at(2)
  },
  'a paused unit that needs a rebase': {
    events: [opened(c), recv('change.needs_rebase', { change: c, sha: 'a', shared: false }), paused(c.ref)], now: at(1)
  },
  'a review request': { events: [recv('review.requested', { change: theirs })], now: at(1) },
  'a review with no unresolved threads': {
    events: [opened(c), recv('review.submitted', { change: c, reason: 'review', threads: 0 })], now: at(1)
  },
  'two review requests on one MR, and one on another': {
    events: [recv('review.requested', { change: theirs }, { received: at(1) }), recv('review.requested', { change: theirs }, { received: at(2) }),
      recv('review.requested', { change: change({ n: 8, mine: false }) }, { received: at(2) })],
    now: at(3)
  },
  'a review request that a run caused': { events: [recv('review.requested', { change: theirs }, { causedBy: 'lease-1' })], now: at(1) },
  'a review request after its review started': {
    events: [recv('review.requested', { change: theirs }, { id: 'rr-1' }),
      runStarted('l1', `review:${theirs.ref}`, ['review'], ['rr-1'], { at: at(1), refs: [theirs.ref] })],
    now: at(2)
  },
  'a paused review': { events: [recv('review.requested', { change: theirs }), paused(`review:${theirs.ref}`)], now: at(1) },
  'a work item to triage': { events: [item('PROJ-20', false)], now: at(1) },
  'a work item that is triaged': { events: [item('PROJ-21', true)], now: at(1) },
  'two signals of one work item to triage': { events: [item('PROJ-22', false), item('PROJ-22', false, 1)], now: at(2) },
  'a work item to triage that a run caused': { events: [item('PROJ-23', false, 0, { causedBy: 'lease-1' })], now: at(1) },
  'a work item to triage in the first poll': { events: [item('PROJ-24', false, 0, { baseline: true })], now: at(1) },
  'a work item to triage after its triage started': {
    events: [item('PROJ-25', false, 0, { id: 'tr-1' }), runStarted('l1', 'item:jira/PROJ-25', ['triage'], ['tr-1'], { at: at(1) })],
    now: at(2)
  },
  'a work item to triage with your open MR': {
    events: [opened(change({ n: 30, branch: 'PROJ-26-a' })), item('PROJ-26', false, 1)], now: at(2)
  },
  'a work item to triage with the MR of another person': {
    events: [opened(change({ n: 31, branch: 'PROJ-27-a', mine: false })), item('PROJ-27', false, 1)], now: at(2)
  },
  'a work item to triage with no item data': {
    events: [recv('item.created', { triaged: false }, { refs: ['item:jira/PROJ-28'] })], now: at(1)
  },
  'a review bot with no summary note': {
    events: [opened(c), recv('review.bot_unmatched', { change: c }, { received: at(1) })], now: at(2)
  },
  'a review with threads, and comments that a run caused': {
    events: [opened(c), recv('review.submitted', { change: c, reason: 'threads', threads: 3, thread_count: 2 }, { received: at(1) }),
      recv('review.submitted', { change: c, reason: 'bot', threads: 3 }, { received: at(2), causedBy: 'lease-1' })],
    now: at(3)
  },
  'a failed pipeline, a review bot note and a review with no threads on one MR': {
    events: [opened(c), ciFailed(c, 14, 'none', 1), recv('review.bot_unmatched', { change: c }, { received: at(1) }),
      recv('review.submitted', { change: c, reason: 'review', threads: 0 }, { received: at(1) })],
    now: at(2)
  },
  'skips on two MRs of one item': {
    events: [opened(change({ n: 50, branch: 'PROJ-31-a' })), opened(change({ n: 51, branch: 'PROJ-31-b' })),
      recv('review.submitted', { change: change({ n: 50, branch: 'PROJ-31-a' }), reason: 'review', threads: 0 }, { received: at(1) }),
      ciFailed(change({ n: 51, branch: 'PROJ-31-b' }), 15, 'shared', 1), ciFailed(change({ n: 50, branch: 'PROJ-31-a' }), 16, 'none', 1)],
    now: at(2)
  },
  'every signal step on one item at once': {
    events: [item('PROJ-29', false), opened(change({ n: 40, branch: 'PROJ-29-a' })),
      recv('change.needs_rebase', { change: change({ n: 40, branch: 'PROJ-29-a' }), sha: 'def5678', shared: true }, { received: at(1) }),
      ciFailed(change({ n: 41, branch: 'PROJ-29-b' }), 13, 'own', 1), opened(change({ n: 41, branch: 'PROJ-29-b' })),
      recv('review.submitted', { change: change({ n: 41, branch: 'PROJ-29-b' }), reason: 'review', threads: 1 }, { received: at(1) }),
      recv('review.requested', { change: theirs }, { received: at(1) })],
    now: at(2)
  },
  'a failed verify run': {
    events: [merged(c), deployedAs(c, 'dep-1'), ...ran('l1', c.ref, 'verify', ['dep-1'], 70, 'failed')], now: at(90)
  },
  'a retry after a failed verify run': {
    events: [merged(c), deployedAs(c, 'dep-1'), ...ran('l1', c.ref, 'verify', ['dep-1'], 70, 'failed'), retried(c.ref, 100)], now: at(101)
  },
  'a failed verify run after a retry': {
    events: [merged(c), deployedAs(c, 'dep-1'), ...ran('l1', c.ref, 'verify', ['dep-1'], 70, 'failed'), retried(c.ref, 100),
      ...ran('l2', c.ref, 'verify', ['dep-1', `${c.ref}:retry@${at(100)}`], 102, 'failed')],
    now: at(120)
  },
  'a retry of a verify run that found no traffic': {
    events: [merged(c), deployedAs(c, 'dep-2'), ...ran('l1', c.ref, 'verify', ['dep-2'], 70, 'succeeded', 'traffic: none'), retried(c.ref, 100)],
    now: at(101)
  },
  'a deploy after a verify run': {
    events: [merged(c), deployedAs(c, 'dep-3'), ...ran('l1', c.ref, 'verify', ['dep-3'], 70, 'succeeded', 'all criteria hold'), deployedAs(c, 'dep-4', 200)],
    now: at(300)
  },
  'a verify intent that was skipped': {
    events: [merged(c), deployedAs(c, 'dep-5'), envelope('intent.skipped', at(70), [], { unit: c.ref, kind: 'verify', signals: ['dep-5'], reason: 'skip' })],
    now: at(80)
  },
  'a paused unit in production after the verify delay': { events: [merged(c), deployedAs(c, 'dep-6'), paused(c.ref, 3)], now: at(71) },
  'a unit in production that started from its work item': {
    events: [item('PROJ-40', true), merged(change({ n: 61, branch: 'PROJ-40' })), deployedAs(change({ n: 61, branch: 'PROJ-40' }), 'dep-7')],
    now: at(100)
  },
  'a verified unit with no feature flag': {
    events: [merged(change({ n: 62, branch: 'PROJ-41' })), deployedAs(change({ n: 62, branch: 'PROJ-41' }), 'dep-8'),
      ...ran('l1', 'item:jira/PROJ-41', 'verify', ['dep-8'], 70, 'succeeded', 'all criteria hold')],
    now: at(100)
  },
  'an announce run that failed': {
    events: [merged(change({ n: 62, branch: 'PROJ-41' })), deployedAs(change({ n: 62, branch: 'PROJ-41' }), 'dep-8'),
      ...ran('l1', 'item:jira/PROJ-41', 'verify', ['dep-8'], 70, 'succeeded', 'all criteria hold'),
      ...ran('l2', 'item:jira/PROJ-41', 'announce', ['item:jira/PROJ-41:announce'], 90, 'failed')],
    now: at(110)
  },
  'a closed unit with no work item': {
    events: [merged(change({ n: 63, branch: 'no-key' })), deployedAs(change({ n: 63, branch: 'no-key' }), 'dep-9'),
      ...ran('l1', change({ n: 63, branch: 'no-key' }).ref, 'verify', ['dep-9'], 70, 'succeeded', 'ok'),
      ...ran('l2', change({ n: 63, branch: 'no-key' }).ref, 'announce', [`${change({ n: 63, branch: 'no-key' }).ref}:announce`], 81, 'succeeded')],
    now: at(80 + 1440 + 1)
  },
  'a closed unit that started from its work item': {
    events: [item('PROJ-43', true), merged(change({ n: 64, branch: 'PROJ-43' })), deployedAs(change({ n: 64, branch: 'PROJ-43' }), 'dep-10'),
      ...ran('l1', 'item:jira/PROJ-43', 'verify', ['dep-10'], 70, 'succeeded', 'ok'),
      ...ran('l2', 'item:jira/PROJ-43', 'announce', ['item:jira/PROJ-43:announce'], 81, 'succeeded')],
    now: at(80 + 1440 + 1)
  },
  'a second regression after its regression run': {
    events: [...proj4Closed, regressed('PROJ-4', 'reg-1', 3000),
      runStarted('l2', 'item:jira/PROJ-4', ['open-regression'], ['reg-1'], { at: at(3001) }), regressed('PROJ-4', 'reg-2', 3100)],
    now: at(3101)
  },
  'a revert and a regression at once': {
    events: [merged(change({ n: 65, branch: 'PROJ-44' })), deployedAs(change({ n: 65, branch: 'PROJ-44' }), 'dep-11'),
      recv('change.reverted', { change: change({ n: 65, branch: 'PROJ-44' }) }, { id: 'rev-1', received: at(5) }), regressed('PROJ-44', 'reg-3', 6)],
    now: at(10)
  },
  'a closed unit with its work item': {
    events: [merged(change({ n: 66, branch: 'PROJ-45' })), item('PROJ-45', true, 1), deployedAs(change({ n: 66, branch: 'PROJ-45' }), 'dep-12'),
      ...ran('l1', 'item:jira/PROJ-45', 'verify', ['dep-12'], 70, 'succeeded', 'ok'),
      recv('announce.posted', {}, { refs: ['item:jira/PROJ-45'], received: at(81) })],
    now: at(80 + 1440 + 1)
  },
  'a closed unit after its close run': {
    events: [merged(change({ n: 66, branch: 'PROJ-45' })), item('PROJ-45', true, 1), deployedAs(change({ n: 66, branch: 'PROJ-45' }), 'dep-12'),
      ...ran('l1', 'item:jira/PROJ-45', 'verify', ['dep-12'], 70, 'succeeded', 'ok'),
      recv('announce.posted', {}, { refs: ['item:jira/PROJ-45'], received: at(81) }),
      runStarted('l2', 'item:jira/PROJ-45', ['close'], ['item:jira/PROJ-45:close'], { at: at(80 + 1440 + 2) })],
    now: at(80 + 1440 + 3)
  },
  'a verified unit at its goal with its feature flag off': {
    events: [merged(change({ n: 67, branch: 'PROJ-46' })), deployedAs(change({ n: 67, branch: 'PROJ-46' }), 'dep-13'),
      ...ran('l1', 'item:jira/PROJ-46', 'verify', ['dep-13'], 70, 'succeeded', 'all criteria hold'),
      recv('flag.changed', { state: 'off' }, { refs: ['item:jira/PROJ-46'], received: at(81) })],
    now: at(100),
    config: { flags: true, goal: 'VERIFIED' }
  },
  'a shared pipeline failure and a rebase at once': {
    events: [opened(c), recv('change.needs_rebase', { change: c, sha: 'abc9', shared: false }, { received: at(1) }), ciFailed(c, 20, 'shared', 1)],
    now: at(2)
  },
  'a shared pipeline failure before the last run': {
    events: [opened(c), ciFailed(c, 21, 'shared', 1), runStarted('l1', c.ref, ['rebase'], [], { at: at(2), refs: [c.ref, 'lease:l1'] })],
    now: at(3)
  },
  'a shared pipeline failure on the MR of another person': { events: [opened(theirs), ciFailed(theirs, 22, 'shared', 1)], now: at(2) },
  'a shared pipeline failure on a closed MR': {
    events: [opened(c), recv('change.closed', { change: c }, { received: at(1) }), ciFailed(c, 23, 'shared', 2)], now: at(3)
  },
  'a shared pipeline failure that a run caused': { events: [opened(c), ciFailed(c, 24, 'shared', 1, { causedBy: 'lease-1' })], now: at(2) },
  'a baseline shared pipeline failure': { events: [opened(c), ciFailed(c, 25, 'shared', 0, { baseline: true })], now: at(1) },
  'two review bot notes with no summary': {
    events: [opened(c), recv('review.bot_unmatched', { change: c }, { received: at(1) }), recv('review.bot_unmatched', { change: c }, { received: at(2) })],
    now: at(3)
  },
  'a review bot note on the MR of another person': { events: [opened(theirs), recv('review.bot_unmatched', { change: theirs }, { received: at(1) })], now: at(2) },
  'a review bot note that a run caused': {
    events: [opened(c), recv('review.bot_unmatched', { change: c }, { received: at(1), causedBy: 'lease-1' })], now: at(2)
  },
  'a review bot note on a closed MR': {
    events: [opened(c), recv('change.closed', { change: c }, { received: at(1) }), recv('review.bot_unmatched', { change: c }, { received: at(2) })],
    now: at(3)
  }
} satisfies Record<string, Scenario>

export type ScenarioName = keyof typeof scenarios
