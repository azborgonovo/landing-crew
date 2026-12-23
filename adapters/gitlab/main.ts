#!/usr/bin/env node
// The GitLab adapter for the CodeHost and Deploys ports, through `glab`. It turns merge requests,
// To-Do items, pipelines, discussions and deployments into neutral signals.
import { exec, Failure, parseJsonStream, serve, utc } from '../shared/io.ts'
import { quietNow, type QuietHours } from '../../src/core/index.ts'

interface Scans { review: boolean; rebase: boolean; fix_ci: boolean; comments: boolean; delivery: boolean; open?: boolean }

interface Options {
  bot_username: string
  bot_summary_marker: string
  settle_min: number
  review_min_threads: number
  rebase_behind_min: number
  prod_environments: string[]
  include_drafts: boolean
  failure_patterns?: Record<string, string>
  quiet_hours?: QuietHours[]
}

interface Cursor {
  v: 2
  open: { ref: string; pid: number; iid: number }[]
  ci_seen: string[]
  /** The failures that wait for the end of the quiet hours, with their cause. */
  ci_held: Record<string, string>
  threads_seen: string[]
  deployed: string[]
  unavailable: string[]
  reviewing?: { ref: string; pid: number; iid: number }[]
}

type Json = Record<string, any>

interface Signal {
  id: string
  source: 'gitlab'
  kind: string
  refs: string[]
  actor: string
  at: string
  data: Record<string, unknown>
}

const now = new Date().toISOString()
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000
const sevenDaysAgo = () => new Date(Date.now() - SEVEN_DAYS_MS).toISOString()

async function api(path: string, paginate = false): Promise<any> {
  const args = ['api', ...(paginate ? ['--paginate'] : []), path]
  const r = await exec('glab', args, { timeoutMs: 60_000 })
  if (r.code !== 0) {
    const text = `${r.stderr} ${r.stdout}`
    if (/401|unauthori[sz]ed|token/i.test(text)) throw new Failure('auth', `glab is not logged in: ${text.trim().slice(0, 300)}`)
    throw new Failure('unavailable', `glab api ${path} failed: ${text.trim().slice(0, 300)}`)
  }
  try {
    if (!paginate) return JSON.parse(r.stdout)
    return parseJsonStream(r.stdout).flatMap((page) => (Array.isArray(page) ? page : [page]))
  } catch {
    throw new Failure('invalid', `glab api ${path} gave no JSON`)
  }
}

/** The start of a log line: the time and the stream that GitLab adds. */
const LOG_PREFIX = /^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[EO][+ ]?/
const ANSI = /\x1b\[[\d;]*[A-Za-z]/g
const LOG_TAIL_LINES = 200

/** The last lines of the log of a job. None when the job has no log, and null when a later poll can read it. */
async function logTail(pid: number, job: number): Promise<string[] | null> {
  const r = await exec('glab', ['api', `projects/${pid}/jobs/${job}/trace`], { timeoutMs: 60_000 })
  if (r.code !== 0) return /\b4\d\d\b/.test(r.stderr) ? [] : null
  return r.stdout.trimEnd().split('\n').slice(-LOG_TAIL_LINES).map((l) => l.replace(LOG_PREFIX, '').replace(ANSI, '').trim())
}

const enc = (s: string | number) => encodeURIComponent(String(s))

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'gitlab'
  }
}

/** The project path from an MR URL: `https://<host>/<path>/-/merge_requests/<n>`. */
const pathOf = (url: string): string => {
  try {
    return new URL(url).pathname.replace(/^\//, '').replace(/\/-\/merge_requests\/.*$/, '')
  } catch {
    return ''
  }
}

function changeOf(mr: Json, mine: boolean): Record<string, unknown> & { ref: string } {
  const url = String(mr.web_url)
  const repo = `${hostOf(url)}/${pathOf(url)}`
  return { ref: `change:${repo}#${mr.iid}`, url, repo, branch: String(mr.source_branch ?? ''), title: String(mr.title ?? ''), mine, draft: !!mr.draft }
}

const jobNames = (jobs: Json[]): string[] => [...new Set(jobs.map((j) => String(j.name)))].sort()

class Poll {
  readonly o: Options
  readonly cursor: Cursor
  readonly signals: Signal[] = []
  me: Json = {}
  readonly detail = new Map<string, Json>()
  readonly mergeMethod = new Map<number, string>()

  constructor(o: Options, cursor: Cursor) {
    this.o = o
    this.cursor = cursor
  }

  skipsDraft(mr: Json): boolean {
    return !!mr.draft && !this.o.include_drafts
  }

  actor(username: unknown): string {
    return username && username === this.me.username ? 'self' : String(username ?? '')
  }

  add(kind: string, id: string, refs: string[], actor: string, at: string, data: Record<string, unknown>): void {
    this.signals.push({ id: `gitlab:${id}`, source: 'gitlab', kind, refs, actor, at, data })
  }

  async mrDetail(mr: Json): Promise<Json> {
    const key = `${mr.project_id}-${mr.iid}`
    if (!this.detail.has(key)) {
      this.detail.set(key, await api(`projects/${mr.project_id}/merge_requests/${mr.iid}?include_diverged_commits_count=true`))
    }
    return this.detail.get(key)!
  }

  async behindTarget(mr: Json): Promise<boolean> {
    if (!this.mergeMethod.has(mr.project_id)) {
      this.mergeMethod.set(mr.project_id, String((await api(`projects/${mr.project_id}`)).merge_method))
    }
    // An ff or rebase_merge project merges an MR only when it is not behind its target.
    const ffOnly = ['ff', 'rebase_merge'].includes(this.mergeMethod.get(mr.project_id)!)
    if (!ffOnly && this.o.rebase_behind_min <= 0) return false
    const min = ffOnly ? 1 : this.o.rebase_behind_min
    return Number((await this.mrDetail(mr)).diverged_commits_count ?? 0) >= min
  }

  /** True when people other than the account pushed commits to the branch. */
  async sharedBranch(mr: Json): Promise<boolean> {
    const commits: Json[] = await api(`projects/${mr.project_id}/merge_requests/${mr.iid}/commits?per_page=100`, true)
    const mine = new Set([this.me.email, this.me.public_email, this.me.commit_email, this.me.name].filter(Boolean))
    return commits.some((c) => !mine.has(c.author_email) && !mine.has(c.author_name))
  }

  async failedJobs(pid: number, pipeline: number): Promise<Json[]> {
    const jobs: Json[] = await api(`projects/${pid}/pipelines/${pipeline}/jobs?scope[]=failed&per_page=100`)
    return jobs.filter((j) => !j.allow_failure)
  }

  /** The cause whose pattern matches the log of every job, with the first line that matches. `unread` when a log cannot be read yet. */
  async namedCause(pid: number, jobs: Json[]): Promise<{ cause: string; detail: string } | null | 'unread'> {
    if (!jobs.length) return null
    let causes = Object.entries(this.o.failure_patterns ?? {}).map(([cause, pattern]) => ({ cause, regex: new RegExp(pattern), detail: '' }))
    for (const job of jobs) {
      if (!causes.length) return null
      const log = await logTail(pid, job.id)
      if (!log) return 'unread'
      causes = causes.flatMap((c) => {
        const line = log.find((l) => c.regex.test(l))
        return line === undefined ? [] : [{ ...c, detail: c.detail || line.slice(0, 200) }]
      })
    }
    return causes[0] ? { cause: causes[0].cause, detail: causes[0].detail } : null
  }

  /** `shared` when the latest finished pipeline of the target fails the same jobs, else `own`. */
  async sharedOrOwn(pid: number, target: string, jobs: string[], targetFailures: Map<string, string[]>): Promise<string> {
    const key = `${pid}:${target}`
    if (!targetFailures.has(key)) {
      const base: Json[] = await api(`projects/${pid}/pipelines?ref=${enc(target)}&scope=finished&per_page=1`)
      targetFailures.set(key, base[0] ? jobNames(await this.failedJobs(pid, base[0].id)) : [])
    }
    return jobs.every((job) => targetFailures.get(key)!.includes(job)) ? 'shared' : 'own'
  }

  async assigned(): Promise<Json[]> {
    const mrs: Json[] = await api('merge_requests?scope=assigned_to_me&state=opened&per_page=100', true)
    const open: Cursor['open'] = []
    for (const mr of mrs) {
      const change = changeOf(mr, true)
      open.push({ ref: change.ref, pid: mr.project_id, iid: mr.iid })
      this.add('change.opened', `${change.ref}:opened`, [change.ref], this.actor(mr.author?.username), utc(mr.created_at, now), { change })
    }
    await this.closed(open)
    this.cursor.open = open
    return mrs
  }

  /** An MR that left the open list without a merge was closed. */
  async closed(open: Cursor['open']): Promise<void> {
    const still = new Set(open.map((o) => o.ref))
    for (const gone of this.cursor.open.filter((o) => !still.has(o.ref))) {
      const mr: Json = await api(`projects/${gone.pid}/merge_requests/${gone.iid}`)
      if (mr.state !== 'closed') continue
      this.addClosed(mr, true, 'closed')
    }
  }

  addClosed(mr: Json, mine: boolean, suffix: string): void {
    const change = changeOf(mr, mine)
    this.add('change.closed', `${change.ref}:${suffix}`, [change.ref], this.actor(mr.closed_by?.username), utc(mr.closed_at, now), { change })
  }

  /** Reports the merge of an MR and returns its merged commit. */
  addMerged(mr: Json, mine: boolean, suffix: string): string | undefined {
    const change = changeOf(mr, mine)
    const sha = [mr.merge_commit_sha, mr.squash_commit_sha, mr.sha].find((s) => s)
    this.add('change.merged', `${change.ref}:${suffix}`, [change.ref, `commit:${sha}`], this.actor(mr.merged_by?.username), utc(mr.merged_at, now),
      { change, sha, merged_at: utc(mr.merged_at, now) })
    return sha
  }

  async rebase(mrs: Json[]): Promise<void> {
    for (const mr of mrs) {
      const flagged = mr.detailed_merge_status === 'need_rebase' || mr.has_conflicts === true
      if (!flagged && !(await this.behindTarget(mr))) continue
      const change = changeOf(mr, true)
      const id = `${change.ref}:rebase:${mr.sha}`
      const seen = this.cursor.ci_seen.includes(id)
      const shared = seen ? false : await this.sharedBranch(mr)
      if (!seen) this.cursor.ci_seen.push(id)
      this.add('change.needs_rebase', id, [change.ref, `commit:${mr.sha}`], 'self', now, { change, sha: mr.sha, shared })
    }
  }

  async pipelines(mrs: Json[]): Promise<void> {
    const targetFailures = new Map<string, string[]>()
    for (const mr of mrs) {
      const detail = await this.mrDetail(mr)
      const pipeline = detail.head_pipeline
      if (pipeline?.status !== 'failed') continue
      const change = changeOf(mr, true)
      const id = `${change.ref}:ci:${pipeline.id}`
      // A retry of an environment failure runs in the same pipeline, so its result counts again.
      const attempt = `${id}@${pipeline.updated_at}`
      if (this.cursor.ci_seen.includes(id) || this.cursor.ci_seen.includes(attempt)) continue
      const heldCauses = quietNow(this.o.quiet_hours ?? [], String(change.repo), now).flatMap((w) => w.causes ?? [])
      if (heldCauses.includes(this.cursor.ci_held[id] ?? '')) continue
      const jobs = (await this.failedJobs(mr.project_id, pipeline.id)).filter((j) => j.failure_reason === 'script_failure')
      const failed = jobNames(jobs)
      const named = await this.namedCause(mr.project_id, jobs)
      if (named === 'unread') continue
      const cause = !failed.length ? 'none' : named?.cause ?? await this.sharedOrOwn(mr.project_id, String(detail.target_branch), failed, targetFailures)
      if (heldCauses.includes(cause)) {
        this.cursor.ci_held[id] = cause
        continue
      }
      const key = named ? attempt : id
      this.cursor.ci_seen.push(key)
      this.add('ci.failed', key, [change.ref, `pipeline:${String(change.repo ?? '')}/${pipeline.id}`, `commit:${pipeline.sha}`],
        this.actor(pipeline.user?.username), utc(pipeline.updated_at, now),
        { change, pipeline: pipeline.id, sha: pipeline.sha, failed_jobs: failed, cause, ...(named ? { detail: named.detail } : {}) })
    }
  }

  async comments(mrs: Json[]): Promise<void> {
    const me = String(this.me.username)
    const settleMs = this.o.settle_min * 60_000
    const quiet = (at: string) => Date.now() - Date.parse(at) > settleMs
    const byKey = new Map(mrs.map((mr) => [`${mr.project_id}-${mr.iid}`, mr]))
    const unresolved = new Map<string, number>()
    const discussionsOf = async (mr: Json): Promise<Json[]> =>
      api(`projects/${mr.project_id}/merge_requests/${mr.iid}/discussions?per_page=100`, true)

    for (const mr of mrs.filter((m) => !this.skipsDraft(m))) {
      const threads = await discussionsOf(mr)
      const change = changeOf(mr, true)
      const open = threads.filter((t) => t.notes?.[0]?.resolvable && !t.notes[0].resolved)
      unresolved.set(change.ref, open.length)
      const notes: Json[] = threads.flatMap((t) => (t.notes ?? []).filter((n: Json) => !n.system))
      const bot = this.o.bot_username
      const botNotes = bot ? notes.filter((n) => n.author?.username === bot) : []
      const marker = this.o.bot_summary_marker
      const summaries = marker ? botNotes.filter((n) => String(n.body ?? '').startsWith(marker)) : []
      const summary = summaries.sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at)).at(-1)
      if (summary && quiet(summary.updated_at)) {
        this.add('review.submitted', `${change.ref}:bot-${summary.id}-${summary.updated_at}`, [change.ref], bot, utc(summary.updated_at, now),
          { change, reason: 'bot', threads: open.length })
      }
      if (botNotes.length && !summaries.length && botNotes.every((n) => quiet(n.updated_at))) {
        this.add('review.bot_unmatched', `${change.ref}:bot-unmatched`, [change.ref], bot, now, { change })
      }
      // The bot and people who post comments one by one never submit a review, so their threads count.
      const fresh = open.map((t) => t.notes[0]).filter((n: Json) =>
        n.author?.username !== bot && n.author?.username !== me && !this.cursor.threads_seen.includes(String(n.id)))
      const byAuthor = new Map<string, Json[]>()
      for (const n of fresh) byAuthor.set(n.author.username, [...(byAuthor.get(n.author.username) ?? []), n])
      for (const [author, list] of byAuthor) {
        if (list.length < this.o.review_min_threads) continue
        const last = notes.filter((n) => n.author?.username === author).map((n) => String(n.created_at)).sort().at(-1)!
        if (!quiet(last)) continue
        const ids = list.map((n) => String(n.id))
        this.cursor.threads_seen.push(...ids)
        this.add('review.submitted', `${change.ref}:threads-${ids.join(',')}`, [change.ref], author, utc(last, now),
          { change, reason: 'threads', threads: open.length, thread_count: ids.length })
      }
    }

    const todos: Json[] = await api('todos?action=review_submitted&state=pending&type=MergeRequest', true)
    for (const todo of todos) {
      const target = todo.target ?? {}
      if (target.state !== 'opened' || this.skipsDraft(target) || !(target.assignees ?? []).some((a: Json) => a.username === me)) continue
      const mr = byKey.get(`${todo.project?.id}-${target.iid}`) ?? { ...target, project_id: todo.project?.id, web_url: todo.target_url }
      const change = changeOf(mr, true)
      this.add('review.submitted', `todo-${todo.id}`, [change.ref], this.actor(todo.author?.username), utc(todo.created_at, now),
        { change, reason: 'review', threads: unresolved.get(change.ref) ?? 0 })
    }
  }

  async reviewRequests(): Promise<void> {
    const todos: Json[] = await api('todos?action=review_requested&state=pending&type=MergeRequest', true)
    const reviewing = new Map<string, { ref: string; pid: number; iid: number }>()
    for (const todo of todos) {
      const target = todo.target ?? {}
      if (target.state !== 'opened' || this.skipsDraft(target)) continue
      const change = changeOf({ ...target, web_url: todo.target_url }, false)
      reviewing.set(change.ref, { ref: change.ref, pid: todo.project?.id, iid: target.iid })
      this.add('review.requested', `todo-${todo.id}`, [change.ref], this.actor(todo.author?.username), utc(todo.created_at, now), { change })
    }
    await this.reviewsLeft(reviewing)
    this.cursor.reviewing = [...reviewing.values()]
    await this.reviewEnds()
  }

  /** An MR can leave your review requests without you as its reviewer, so the reviewer query misses its end. */
  async reviewsLeft(reviewing: Map<string, unknown>): Promise<void> {
    for (const gone of (this.cursor.reviewing ?? []).filter((o) => !reviewing.has(o.ref))) {
      const mr: Json = await api(`projects/${gone.pid}/merge_requests/${gone.iid}`)
      if (mr.state === 'merged' && mr.merged_at) this.addMerged(mr, false, 'review-merged')
      else if (mr.state === 'closed') this.addClosed(mr, false, `review-closed:${mr.closed_at}`)
    }
  }

  /** The merge or close of an MR that you review, so that its review unit closes. */
  async reviewEnds(): Promise<void> {
    const reviewing = `scope=all&reviewer_username=${enc(String(this.me.username))}&updated_after=${enc(sevenDaysAgo())}&per_page=100`
    const merged: Json[] = await api(`merge_requests?${reviewing}&state=merged`, true)
    for (const mr of merged.filter((m) => m.merged_at)) this.addMerged(mr, false, 'review-merged')
    const closed: Json[] = await api(`merge_requests?${reviewing}&state=closed`, true)
    for (const mr of closed) this.addClosed(mr, false, `review-closed:${mr.closed_at}`)
  }

  /** A stopped environment keeps its old deploys, so only available environments count as production. */
  async latestProdDeploy(projectId: number): Promise<Json | null> {
    const available: Json[] = await api(`projects/${projectId}/environments?states=available`, true)
    const names = available.map((e) => String(e.name)).filter((n) => this.o.prod_environments.includes(n))
    let latest: Json | null = null
    for (const name of names) {
      const list: Json[] = await api(`projects/${projectId}/deployments?environment=${enc(name)}&status=success&order_by=finished_at&sort=desc&per_page=1`)
      const d = list[0]
      const at = (x: Json) => Date.parse(x.deployable?.finished_at ?? x.updated_at)
      if (d && (!latest || at(d) > at(latest))) latest = d
    }
    return latest
  }

  async delivery(): Promise<void> {
    const merged: Json[] = await api(`merge_requests?scope=assigned_to_me&state=merged&updated_after=${enc(sevenDaysAgo())}&per_page=100`, true)
    const deploys = new Map<number, Json | null>()
    const window = new Set<string>()
    const envs = this.o.prod_environments
    for (const mr of merged.filter((m) => m.merged_at)) {
      const change = changeOf(mr, true)
      window.add(change.ref)
      const sha = this.addMerged(mr, true, 'merged')
      if (this.cursor.deployed.includes(change.ref) || this.cursor.unavailable.includes(change.ref)) continue
      if (!deploys.has(mr.project_id)) deploys.set(mr.project_id, await this.latestProdDeploy(mr.project_id))
      const deploy = deploys.get(mr.project_id)
      if (!deploy) {
        this.cursor.unavailable.push(change.ref)
        this.add('deploy.unavailable', `${change.ref}:no-deploy`, [change.ref], 'self', now,
          { change, env: envs.join(', '), reason: `the project has no deploy to an available environment named ${envs.join(' or ')}` })
        continue
      }
      // A deploy contains the MR when the merged commit is an ancestor of the deployed commit.
      const base: Json = await api(`projects/${mr.project_id}/repository/merge_base?refs[]=${sha}&refs[]=${deploy.sha}`)
      if (base.id !== sha) continue
      this.cursor.deployed.push(change.ref)
      const env = String(deploy.environment?.name)
      const deployRef = `deploy:${env}@${deploy.sha}`
      this.add('deploy.succeeded', `${change.ref}:${deployRef}`, [change.ref, deployRef], this.actor(deploy.user?.username),
        utc(deploy.deployable?.finished_at ?? deploy.updated_at, now), { change, env, sha: deploy.sha })
    }
    this.cursor.deployed = this.cursor.deployed.filter((r) => window.has(r))
    this.cursor.unavailable = this.cursor.unavailable.filter((r) => window.has(r))
  }
}

/** The parts of the poll that report the signal kinds that the engine uses. */
function scansOf(kinds: string[]): Scans {
  const has = (...list: string[]) => list.some((k) => kinds.includes(k))
  return {
    review: has('review.requested'),
    rebase: has('change.needs_rebase'),
    fix_ci: has('ci.failed'),
    comments: has('review.submitted', 'review.bot_unmatched'),
    delivery: has('change.merged', 'deploy.succeeded', 'deploy.unavailable'),
    open: has('change.opened', 'change.closed')
  }
}

async function poll(options: Options, since: unknown, kinds: unknown): Promise<unknown> {
  if (!Array.isArray(kinds)) throw new Failure('invalid', 'the request has no kinds')
  const scan = scansOf(kinds.map(String))
  const old = since as Cursor | { v: number } | null
  // Version 1 checked one environment name, so its `unavailable` list can hold MRs that did deploy.
  const cursor: Cursor = old?.v === 2 ? { ...(old as Cursor), ci_held: (old as Cursor).ci_held ?? {} }
    : old?.v === 1 ? { ...(old as unknown as Cursor), v: 2, ci_held: {}, unavailable: [] }
    : { v: 2, open: [], ci_seen: [], ci_held: {}, threads_seen: [], deployed: [], unavailable: [] }
  const p = new Poll(options, cursor)
  p.me = await api('user')
  if (scan.open || scan.rebase || scan.fix_ci || scan.comments || scan.delivery) {
    const mrs = await p.assigned()
    if (scan.rebase) await p.rebase(mrs)
    if (scan.fix_ci) await p.pipelines(mrs)
    if (scan.comments) await p.comments(mrs)
    // Keep only the keys of MRs that are still open, so the cursor does not grow without end.
    const open = cursor.open.map((o) => o.ref)
    const isOpen = (key: string) => open.some((r) => key.startsWith(`${r}:`))
    cursor.ci_seen = cursor.ci_seen.filter(isOpen)
    cursor.ci_held = Object.fromEntries(Object.entries(cursor.ci_held).filter(([key]) => isOpen(key)))
    cursor.threads_seen = cursor.threads_seen.slice(-2000)
  }
  if (scan.review) await p.reviewRequests()
  if (scan.delivery) await p.delivery()
  return { cursor, signals: p.signals }
}

await serve({ poll: async (request) => poll(request.options as Options, request.since_cursor, request.kinds) })
