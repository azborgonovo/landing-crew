// Reads the configuration of an agent-dispatcher clone and returns the keys of a
// landing-crew.local.json that differ from the defaults. zsh reads the files, because they are zsh.
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { defaults } from '../config/index.ts'

const SCALARS = [
  'ENABLE_PR_REVIEW', 'ENABLE_UPDATE_BRANCH', 'ENABLE_ADDRESS_COMMENTS', 'ENABLE_TRIAGE', 'ENABLE_FIX_PIPELINE', 'ENABLE_DELIVERY',
  'MAX_RUNNING', 'CLOSE_AFTER_IDLE_MIN', 'RELEASE_LOCK_AFTER_MIN', 'JOB_TIMEOUT_MIN', 'ADDRESS_MAX_PER_DAY', 'FIX_MAX_PER_DAY',
  'REBASE_BEHIND_MIN', 'BLOCKED_NOTIFY_MIN', 'SETTLE_MIN', 'REVIEW_MIN_THREADS', 'PR_REVIEW_COMMAND', 'TRIAGE_COMMAND',
  'VERIFY_COMMAND', 'PROD_ENVIRONMENT', 'VERIFY_AFTER_MIN', 'DEPLOY_STUCK_MIN', 'TRIAGE_DONE_MARKER', 'OUTCOME_PATTERN',
  'OUTCOME_MODEL', 'AUTOMATIONS_WORKTREE', 'GITLAB_ROOT', 'GITLAB_GROUP', 'BOT_USERNAME', 'BOT_SUMMARY_MARKER', 'TRIAGE_JQL'
]

const SCRIPT = `
CODE_DIR=$1
source "$1/automations.conf" || exit 1
[[ -f $1/automations.local.conf ]] && source "$1/automations.local.conf"
for k in ${SCALARS.join(' ')}; do print -rn -- "$k=\${(P)k}"$'\\0'; done
for k v in "\${(@kv)STEP_COMMANDS}"; do print -rn -- "STEP_$k=$v"$'\\0'; done
print -rn -- "KEEP_OPEN=\${(j:,:)KEEP_OPEN}"$'\\0'
print -rn -- "UNCHAINABLE_STEPS=\${(j:,:)UNCHAINABLE_STEPS}"$'\\0'
`

const STEP_KIND: Record<string, string> = { rebase: 'rebase', fix: 'fix-ci', address: 'address-comments', review: 'review', triage: 'triage', verify: 'verify' }

const tilde = (path: string): string => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path)

export function importDispatcherConfig(folder: string): Record<string, unknown> {
  const r = spawnSync('zsh', ['-c', SCRIPT, 'import', folder], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`zsh could not read the configuration in ${folder}: ${r.stderr}`)
  const v: Record<string, string> = {}
  for (const pair of r.stdout.split('\0')) {
    const i = pair.indexOf('=')
    if (i > 0) v[pair.slice(0, i)] = pair.slice(i + 1)
  }
  const num = (key: string) => Number(v[key])
  const on = (key: string) => v[key] === '1'
  const out: Record<string, any> = {}
  const set = (path: string, value: unknown, fallback: unknown) => {
    if (JSON.stringify(value) === JSON.stringify(fallback)) return
    const keys = path.split('.')
    let node = out
    for (const k of keys.slice(0, -1)) node = node[k] ??= {}
    node[keys.at(-1)!] = value
  }

  const kinds = [
    on('ENABLE_PR_REVIEW') && 'review', on('ENABLE_UPDATE_BRANCH') && 'rebase', on('ENABLE_FIX_PIPELINE') && 'fix-ci',
    on('ENABLE_ADDRESS_COMMENTS') && 'address-comments', on('ENABLE_TRIAGE') && 'triage', on('ENABLE_DELIVERY') && 'verify'
  ].filter(Boolean)
  set('enabledKinds', kinds, defaults.enabledKinds)
  const skills: Record<string, string> = {
    ...defaults.skills,
    review: v.PR_REVIEW_COMMAND ?? '', triage: v.TRIAGE_COMMAND ?? '', verify: v.VERIFY_COMMAND ?? '',
    rebase: v.STEP_rebase ?? '', 'fix-ci': v.STEP_fix ?? '', 'address-comments': v.STEP_address ?? ''
  }
  for (const [kind, command] of Object.entries(skills)) set(`skills.${kind}`, command, defaults.skills[kind])
  const steps = (list: string) => (v[list] ? v[list]!.split(',').filter(Boolean).map((s) => STEP_KIND[s] ?? s) : [])
  set('keepOpenKinds', steps('KEEP_OPEN'), defaults.keepOpenKinds)
  const unchainable = steps('UNCHAINABLE_STEPS')
  set('unchainableKinds', unchainable, defaults.unchainableKinds)
  set('maxRunning', num('MAX_RUNNING'), defaults.maxRunning)
  set('closeAfterIdleMin', num('CLOSE_AFTER_IDLE_MIN'), defaults.closeAfterIdleMin)
  set('releaseLockAfterMin', num('RELEASE_LOCK_AFTER_MIN'), defaults.releaseLockAfterMin)
  set('jobTimeoutMin', num('JOB_TIMEOUT_MIN'), defaults.jobTimeoutMin)
  set('dailyLimits', { 'fix-ci': num('FIX_MAX_PER_DAY'), 'address-comments': num('ADDRESS_MAX_PER_DAY') }, defaults.dailyLimits)
  set('blockedNotifyMin', num('BLOCKED_NOTIFY_MIN'), defaults.blockedNotifyMin)
  set('automationsWorktree', tilde(v.AUTOMATIONS_WORKTREE ?? ''), defaults.automationsWorktree)
  set('codeHost.group', v.GITLAB_GROUP ?? '', defaults.codeHost.group)
  set('codeHost.root', tilde(v.GITLAB_ROOT ?? ''), defaults.codeHost.root)
  set('codeHost.botUsername', v.BOT_USERNAME ?? '', defaults.codeHost.botUsername)
  set('codeHost.botSummaryMarker', v.BOT_SUMMARY_MARKER ?? '', defaults.codeHost.botSummaryMarker)
  set('codeHost.settleMin', num('SETTLE_MIN'), defaults.codeHost.settleMin)
  set('codeHost.reviewMinThreads', num('REVIEW_MIN_THREADS'), defaults.codeHost.reviewMinThreads)
  set('codeHost.rebaseBehindMin', num('REBASE_BEHIND_MIN'), defaults.codeHost.rebaseBehindMin)
  set('codeHost.prodEnvironments', v.PROD_ENVIRONMENT ? [v.PROD_ENVIRONMENT] : defaults.codeHost.prodEnvironments, defaults.codeHost.prodEnvironments)
  set('tracker.triageQuery', v.TRIAGE_JQL ?? '', defaults.tracker.triageQuery)
  set('tracker.triageDoneMarker', v.TRIAGE_DONE_MARKER ?? '', defaults.tracker.triageDoneMarker)
  set('delivery.verifyAfterMin', num('VERIFY_AFTER_MIN'), defaults.delivery.verifyAfterMin)
  set('delivery.deployStuckMin', num('DEPLOY_STUCK_MIN'), defaults.delivery.deployStuckMin)
  set('outcome.pattern', v.OUTCOME_PATTERN ?? '', defaults.outcome.pattern)
  set('outcome.model', v.OUTCOME_MODEL ?? '', defaults.outcome.model)
  return out
}
