#!/usr/bin/env node
// The Jira adapter for the Tracker port, through `twg`. It reports the work items that the triage
// query finds, and whether each one already has a triage comment.
import { exec, Failure, serve } from '../shared/io.ts'

interface Options {
  name: string
  triage_query: string
  triage_done_marker: string
}

interface Issue { key: string; url: string; summary?: string }

async function query(jql: string): Promise<Issue[]> {
  const r = await exec('twg', ['jira', 'workitem', 'query', '--jql', `${jql} ORDER BY created DESC`, '--limit', '50',
    '--fields', 'summary', '-o', 'json', '--output-summary', 'none'], { timeoutMs: 60_000 })
  if (r.code !== 0) {
    const text = `${r.stderr} ${r.stdout}`.trim().slice(0, 300)
    throw new Failure(/login|auth|401|token/i.test(text) ? 'auth' : 'unavailable', `twg query failed: ${text}`)
  }
  try {
    return (JSON.parse(r.stdout) as { data: { issues: Issue[] } }).data.issues
  } catch {
    throw new Failure('invalid', 'twg gave no issues list')
  }
}

await serve(async (request) => {
  if (request.op !== 'poll') throw new Failure('invalid', `unknown op ${String(request.op)}`)
  const o = request.options as Options
  if (!o.triage_query) return { cursor: null, signals: [] }
  const issues = await query(o.triage_query)
  // JQL cannot leave out comment text, because `!~` matches any issue with one comment that lacks it.
  const triaged = new Set((await query(`(${o.triage_query}) AND comment ~ "\\"${o.triage_done_marker}\\""`)).map((i) => i.key))
  const at = new Date().toISOString()
  const signals = issues.map((i) => {
    const ref = `item:${o.name}/${i.key}`
    return {
      id: `${ref}:created`, source: o.name, kind: 'item.created', refs: [ref], actor: '', at,
      data: { item: { key: i.key, url: i.url, title: i.summary ?? '' }, triaged: triaged.has(i.key) }
    }
  })
  return { cursor: null, signals }
})
