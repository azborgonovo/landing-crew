// Sample engine answers for `orca plugin check` and `orca plugin shot --scenario`.
import { defineCheck } from 'orca/testing'

const mr = (n: number) => `https://gitlab.example/my-group/app/-/merge_requests/${n}`
const item = 'https://tracker.example/browse/PROJ-7'
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

const busy = {
  ok: true,
  decisions: [{ id: 'c1', unit: 'u5', question: 'Run merge on app!3?', options: ['run', 'skip'], default: 'skip', expires_at: new Date(Date.now() + 3 * 3_600_000).toISOString(), cost_if_wrong: 'a merge', diff_excerpt: '', url: mr(3) }],
  units: [
    { id: 'u1', title: 'x', state: 'MERGED', mark: 'no production deploy', stuck_since: ago(600), blocked: null, paused: false, urls: [mr(1)], item_url: null },
    { id: 'u6', title: 'y', state: 'IN_REVIEW', mark: null, stuck_since: null, blocked: { reason: 'app has uncommitted changes', since: ago(120) }, paused: true, urls: [mr(6), item], item_url: item }
  ],
  runs: [
    { lease: 'l1', unit: 'u2', kinds: ['fix-ci'], url: mr(2), item_url: item, handle: 'terminal:t1', session_open: true, status: 'needs_input', status_since: ago(4), outcome: null, started_at: ago(25), reason: '', question: 'The pipeline failed on a flaky test. I fixed the test and ran the suite twice, and it passes. Should I push the fix to the MR branch, or do you want to look at the change first?', summary: 'Approve the push of the test fix' },
    { lease: 'l2', unit: 'u3', kinds: ['rebase'], url: mr(4), item_url: null, handle: 'terminal:t2', session_open: true, status: 'working', status_since: ago(3), outcome: null, started_at: ago(3), reason: '', question: null },
    { lease: 'l3', unit: 'u4', kinds: ['address-review'], url: mr(5), item_url: item, handle: 'terminal:t3', session_open: true, status: 'working', status_since: ago(100), outcome: null, started_at: ago(100), reason: '', question: null },
    { lease: 'l5', unit: 'u8', kinds: ['address-comments'], url: mr(8), item_url: null, handle: 'terminal:t5', session_open: true, status: 'review', status_since: ago(12), outcome: 'succeeded', started_at: ago(40), reason: '', question: null },
    { lease: 'l4', unit: 'u7', kinds: ['verify'], url: mr(7), item_url: item, handle: 'terminal:t4', session_open: true, status: 'finished', status_since: ago(8), outcome: 'succeeded', started_at: ago(30), reason: '', question: null }
  ],
  health: { runtime_broken: null },
  last_tick: ago(1)
}

export default defineCheck({
  busy: { requests: { 'inbox.status': () => busy } },
  empty: { requests: { 'inbox.status': () => ({ ok: true, units: [], decisions: [], runs: [], health: { runtime_broken: null } }) } },
  broken: { requests: { 'inbox.status': () => ({ ok: false, error: 'Set "landing-crew folder" in the settings of the Landing crew plugin to the full path of your landing-crew clone.' }) } }
})
