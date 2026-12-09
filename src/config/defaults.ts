// The default configuration. landing-crew.local.json in the data folder replaces any of these
// keys: objects merge key by key, and every other value replaces the default.

export const defaults = {
  /** The intent kinds that the engine plans. Leave one out to turn its watcher off. */
  enabledKinds: ['review', 'rebase', 'fix-ci', 'address-comments', 'triage', 'verify'],

  /**
   * The prompt that starts the skill of each intent kind. `{url}` is the URL of the MR or work item.
   * An intent kind with no command starts no session.
   */
  skills: {
    review: '/pr-review {url} comments-only',
    rebase: '/update-branch {url}',
    'fix-ci': '/fix-failing-pipeline {url}',
    'address-comments': '/address-pr-comments {url}',
    triage: '/triage-work-item {url}',
    verify: ''
  } as Record<string, string>,

  /**
   * The kinds whose skill sets `disable-model-invocation`. Such a skill starts only from a prompt that
   * is its bare slash command, so it never shares a session with another kind.
   */
  bareCommandKinds: ['review'],
  /** The kinds that never share a session with another kind. Every bare command kind is one too. */
  unchainableKinds: [] as string[],

  /** Sessions at work at the same time. Sessions that wait for you do not count. */
  maxRunning: 3,
  /** A finished session stays open this long before it closes. */
  closeAfterIdleMin: 30,
  /** Sessions of these kinds stay open after they finish, so you can review them. */
  keepOpenKinds: ['address-comments'],
  /** A session that waits for you, or a kept-open one, closes after this long without activity. 0 never closes it. */
  releaseLockAfterMin: 1440,
  /** A session that works longer than this sends one notification. */
  jobTimeoutMin: 90,
  /** The most sessions of a kind for one MR in one UTC day. */
  dailyLimits: { 'fix-ci': 2, 'address-comments': 9 } as Record<string, number>,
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
    /** The state where a unit stops. `auto` is VERIFIED when skills.verify is set, else DEPLOYED. */
    goal: 'auto',
    /** The verify session starts this long after the deploy, so production has traffic. */
    verifyAfterMin: 60,
    /** A merged unit that is not in production after this long goes into one notification per day. */
    deployStuckMin: 2880,
    /** After release, a unit closes when this long passes with no regression. */
    watchWindowMin: 10080,
    /** True when a Flags adapter reports feature flags. Without it, a verified unit counts as released. */
    flags: false
  },

  autonomy: {
    /** The blast class of each intent kind, from 1 (local) to 7 (people). A kind with no class waits. */
    classes: {
      review: 3, rebase: 2, 'fix-ci': 2, 'address-comments': 3, triage: 3, verify: 1,
      define: 3, release: 6, announce: 7, close: 3, 'open-regression': 3, merge: 5
    } as Record<string, number>,
    /** The level of each kind before it earns trust: act, act_and_report or propose. */
    startLevels: {
      review: 'act_and_report', rebase: 'act_and_report', 'fix-ci': 'act_and_report',
      'address-comments': 'act_and_report', triage: 'act_and_report', verify: 'act_and_report'
    } as Record<string, string>,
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
    /** The prompt that turns what a waiting session asks into one short line for the panel. Empty turns the summary off. */
    summaryPromptFile: 'summary-prompt.txt'
  },

  /** The guard rules snapshot older than this denies every call. Keep it above the clock interval. */
  guardTtlSec: 900,

  /** The program of each port: a path in this clone, or an absolute path. Empty turns the port off. */
  adapters: {
    codeHost: 'adapters/gitlab/main.ts',
    tracker: 'adapters/jira/main.ts',
    workstation: 'adapters/workstation/main.ts',
    runtime: 'adapters/orca/main.ts',
    notify: 'adapters/notify/main.ts'
  } as Record<string, string>,
  /** An adapter that takes longer than this is skipped for the tick. */
  adapterTimeoutSec: 180
}

export interface ActionRule {
  tool: string
  pattern?: string
  path?: string
  class: number
  reason: string
}

export type Config = typeof defaults
