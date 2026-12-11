// The default configuration. landing-crew.local.json in the data folder replaces any of these
// keys: objects merge key by key, and every other value replaces the default.
import type { ActionRule, Source, Step } from '../core/index.ts'

export const defaults = {
  /**
   * The steps: each one connects a signal or a unit state to an agent session. `{url}` in `run` is
   * the URL of the MR or work item. A step with an empty or no `run` starts no session.
   */
  steps: {
    review: {
      description: 'When someone asks you to review an MR, review it and post comments.',
      enabled: true,
      on: { signal: 'review.requested' },
      where: { 'unit.role': 'reviewer', 'target.open': true, 'signal.caused': { in: [true, false] } },
      target: 'change',
      run: '/pr-review {url} comments-only', session: 'bare',
      autonomy: { class: 3, start: 'act_and_report' },
      show: { text: 'review requested', notify: ['started', 'finished', 'failed'] }
    },
    rebase: {
      description: 'When your open MR needs a rebase, rebase it.',
      enabled: true,
      on: { signal: 'change.needs_rebase', latest: true },
      where: { 'unit.role': { not: 'reviewer' }, 'target.mine': true, 'target.open': true, 'signal.caused': { in: [true, false] } },
      target: 'change',
      run: '/update-branch {url}', session: 'chain', order: 10,
      // A rebase of a branch that other people push to rewrites shared history.
      autonomy: { class: 2, start: 'act_and_report', raise: { class: 4, where: { 'signal.data.shared': true } } },
      show: { text: 'needs rebase at {signal.data.sha}', notify: ['started', 'finished', 'failed'] }
    },
    'fix-ci': {
      description: 'When the pipeline of your open MR fails in its own code, fix it.',
      enabled: true,
      // A rebase starts a new pipeline, and a run after the failure already pushed: the next pipeline decides.
      on: { signal: 'ci.failed', latest: true, freshSinceRun: true, supersededBy: ['rebase'] },
      where: { 'unit.role': { not: 'reviewer' }, 'target.mine': true, 'target.open': true, 'signal.data.cause': 'own', 'signal.caused': { in: [true, false] } },
      target: 'change',
      run: '/fix-failing-pipeline {url}', session: 'chain', order: 20,
      autonomy: { class: 2, start: 'act_and_report', dailyLimit: 2 },
      show: { text: 'pipeline {signal.data.pipeline} failed: {signal.data.failed_jobs}', notify: ['started', 'finished', 'failed'] }
    },
    'fix-ci-shared': {
      description: 'When the pipeline of your open MR fails the same jobs as the target branch, notify you.',
      enabled: true,
      on: { signal: 'ci.failed', latest: true, freshSinceRun: true, supersededBy: ['rebase'] },
      where: { 'unit.role': { not: 'reviewer' }, 'target.mine': true, 'target.open': true, 'signal.data.cause': 'shared', 'signal.caused': { in: [true, false] } },
      target: 'change',
      show: { text: 'the target branch fails the same jobs', notify: ['planned'] }
    },
    'fix-ci-none': {
      description: 'When the pipeline of your open MR fails with no failed job in its code, record it and start nothing.',
      enabled: true,
      on: { signal: 'ci.failed', latest: true, freshSinceRun: true, supersededBy: ['rebase'] },
      where: { 'unit.role': { not: 'reviewer' }, 'target.mine': true, 'target.open': true, 'signal.data.cause': 'none', 'signal.caused': { in: [true, false] } },
      target: 'change',
      show: { text: 'fix-ci: no job failed in the code' }
    },
    'review-bot-unmatched': {
      description: 'When the review bot posts no note that starts with its summary marker, notify you.',
      enabled: true,
      on: { signal: 'review.bot_unmatched' },
      where: { 'unit.role': { not: 'reviewer' }, 'target.mine': true, 'target.open': true, 'signal.caused': { in: [true, false] } },
      target: 'change',
      show: { text: 'the review bot posted no note that starts with its summary marker', notify: ['planned'] }
    },
    'address-comments': {
      description: 'When a review of your open MR leaves unresolved threads, address them, and wait for your review.',
      enabled: true,
      on: { signal: 'review.submitted', latestDecides: true },
      where: { 'unit.role': { not: 'reviewer' }, 'target.mine': true, 'target.open': true, 'signal.data.threads': { not: 0 } },
      target: 'change',
      run: '/address-pr-comments {url}', session: 'chain', order: 30,
      autonomy: { class: 3, start: 'act_and_report', dailyLimit: 9 },
      show: { text: '{signal.data.threads} unresolved threads', keepOpen: true, notify: ['started', 'finished', 'failed'] }
    },
    triage: {
      description: 'When a work item matches the triage query, triage it.',
      enabled: true,
      on: { signal: 'item.created' },
      where: { 'signal.data.triaged': false, 'unit.role': { not: 'reviewer' }, 'signal.caused': { in: [true, false] } },
      target: 'item',
      run: '/triage-work-item {url}', session: 'chain',
      autonomy: { class: 3, start: 'act_and_report' },
      show: { text: 'matched the triage query', notify: ['started', 'finished', 'failed'] }
    },
    verify: {
      description: 'When your change is in production, check that it works there. Set run to turn it on.',
      enabled: true,
      // Production needs time to get traffic on the change.
      on: { state: 'DEPLOYED', for: 60 },
      where: { 'unit.mark': { not: 'verify failed' } },
      target: 'unit',
      run: '', session: 'chain',
      autonomy: { class: 1, start: 'act_and_report' },
      show: { notify: ['started', 'finished', 'failed'] },
      provides: ['verified']
    },
    release: {
      description: 'When a unit is verified and its feature flag is off, release it.',
      enabled: false,
      on: { state: 'VERIFIED' },
      target: 'unit',
      autonomy: { class: 6 },
      show: { notify: ['started', 'finished', 'failed'] },
      provides: ['released']
    },
    announce: {
      description: 'When a unit is released, announce it.',
      enabled: false,
      on: { state: 'RELEASED' },
      target: 'unit',
      autonomy: { class: 7 },
      show: { notify: ['started', 'finished', 'failed'] },
      provides: ['announced']
    },
    close: {
      description: 'When the watch window passes with no regression, close the work item.',
      enabled: false,
      on: { state: 'CLOSED' },
      where: { 'unit.role': 'author' },
      target: 'item',
      autonomy: { class: 3 },
      show: { notify: ['started', 'finished', 'failed'] }
    },
    'open-regression': {
      description: 'When a unit regresses or its change is reverted, act on the regression.',
      enabled: false,
      on: { state: 'REGRESSED' },
      target: 'unit',
      autonomy: { class: 3 },
      show: { notify: ['started', 'finished', 'failed'] }
    }
  } as Record<string, Step>,

  /**
   * The programs that report signals. The name of a source is the name of its cursor, so a new
   * name starts a new baseline. The default sources take their options from codeHost and tracker.
   */
  sources: {
    codeHost: { program: 'adapters/gitlab/main.ts', manifest: 'adapters/gitlab/source.json', enabled: true },
    tracker: { program: 'adapters/jira/main.ts', manifest: 'adapters/jira/source.json', enabled: true },
    workstation: { program: 'adapters/workstation/main.ts', manifest: 'adapters/workstation/source.json', enabled: true }
  } as Record<string, Source>,

  /** Sessions at work at the same time. Sessions that wait for you do not count. */
  maxRunning: 3,
  /** A finished session stays open this long before it closes. */
  closeAfterIdleMin: 30,
  /** A session that waits for you, or a kept-open one, closes after this long without activity. 0 never closes it. */
  releaseLockAfterMin: 1440,
  /** A session that works longer than this sends one notification. */
  jobTimeoutMin: 90,
  /** An MR that waits this long for your own work on its branch sends one notification. */
  blockedNotifyMin: 30,
  /** A decision card with no answer takes its default after this long. */
  decisionExpiryMin: 1440,

  /** The Orca worktree where sessions start. Skills create their own worktree for each MR. */
  automationsWorktree: '~/code/gitlab.automations',

  codeHost: {
    /** The top-level group. The workstation adapter removes it from a project path to find the clone. */
    group: '',
    /** The folder that holds the clones, one at `<root>/<project path without the group>`. */
    root: '~/code/gitlab',
    botUsername: '',
    botSummaryMarker: '',
    /** A review counts after its author posts nothing for this long. */
    settleMin: 5,
    /** Unresolved threads from one person that count as a review. */
    reviewMinThreads: 1,
    /** Reviews, threads and review requests on draft MRs count too. */
    includeDrafts: false,
    /** In a project that merges with merge commits, an MR this many commits behind gets a rebase. 0 turns it off. */
    rebaseBehindMin: 2,
    /** The environment names that count as production. A stopped environment does not count. */
    prodEnvironments: ['production', 'prod']
  },

  tracker: {
    /** The name in `item:<tracker>/<key>` refs. */
    name: 'jira',
    /** The query for the work items to triage. The triage watcher does nothing while it is empty. */
    triageQuery: '',
    /** The text that the triage skill writes in its comment. It must not contain a double quote. */
    triageDoneMarker: 'Triaged with',
    /** An MR whose branch or title matches this pattern belongs to that work item. */
    keyPattern: '\\b[A-Z][A-Z0-9]+-\\d+\\b'
  },

  delivery: {
    /** The state where a unit stops. `auto` is VERIFIED when steps.verify has a run, else DEPLOYED. */
    goal: 'auto',
    /** A merged unit that is not in production after this long goes into one notification per day. */
    deployStuckMin: 2880,
    /** After release, a unit closes when this long passes with no regression. */
    watchWindowMin: 10080,
    /** True when a Flags adapter reports feature flags. Without it, a verified unit counts as released. */
    flags: false
  },

  autonomy: {
    /** Clean outcomes in a row that move a (kind, repository, skill) up one level. */
    promoteAfter: 5,
    /** An answer applies again to the same kind and repository for this many days, never to class 5 to 7. */
    precedentDays: 90,
    /** Tool calls that need a decision. `pattern` is a regular expression on the command or the path. */
    actionRules: [
      { tool: 'Bash', pattern: '\\bgit\\s+push\\b(?!.*--force-with-lease)(?=.*(\\s-f\\b|--force\\b))', class: 4, reason: 'force-push without a lease' },
      { tool: 'Bash', pattern: '\\b(glab\\s+mr\\s+merge|gh\\s+pr\\s+merge)\\b', class: 5, reason: 'merge a change' },
      { tool: 'Bash', pattern: '\\b(kubectl\\s+(apply|delete|rollout)|terraform\\s+apply|helm\\s+(upgrade|install))\\b', class: 6, reason: 'change production' },
      { tool: 'Edit|Write|MultiEdit', path: '(^|/)migrations?/', class: 4, reason: 'database migration' },
      { tool: 'Edit|Write|MultiEdit', path: '(^|/)(openapi|swagger)[^/]*\\.(ya?ml|json)$', class: 4, reason: 'API specification' },
      { tool: 'Edit|Write|MultiEdit', path: '(^|/)(auth|authentication|authorization)(/|\\.)', class: 4, reason: 'auth code' },
      { tool: 'Edit|Write|MultiEdit', path: '(^|/)(package\\.json|go\\.mod|requirements[^/]*\\.txt|pyproject\\.toml|[^/]+\\.csproj|Directory\\.Packages\\.props)$', class: 4, reason: 'dependencies' },
      { tool: 'Edit|Write|MultiEdit', path: '(^|/)(\\.gitlab-ci\\.yml|\\.github/workflows/)', class: 4, reason: 'CI configuration' }
    ] as ActionRule[]
  },

  /** How the runtime tells a finished session from one that waits for you. */
  outcome: {
    /** A regular expression whose first group captures done, needs-input or failed. Empty uses the model call. */
    pattern: '',
    model: 'haiku',
    promptFile: 'outcome-prompt.txt',
    /** The prompt that sums up where a stopped session stands and what it waits for, for the panel. Empty turns the summary off. */
    summaryPromptFile: 'summary-prompt.txt'
  },

  /** The guard rules snapshot older than this denies every call. Keep it above the clock interval. */
  guardTtlSec: 900,

  /** The program of the runtime and notify ports: a path in this clone, or an absolute path. Empty turns the port off. */
  adapters: {
    runtime: 'adapters/orca/main.ts',
    notify: 'adapters/notify/main.ts'
  } as Record<string, string>,
  /** An adapter that takes longer than this is skipped for the tick. */
  adapterTimeoutSec: 180
}

export type Config = typeof defaults
