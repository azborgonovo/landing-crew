// Shape checks for the JSON that crosses a contract. Each check returns the list of problems,
// empty when the value fits.
import type { DecisionCard, Envelope, Intent, RunReport, Signal, UnitView } from './types.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const REF = /^[a-z][a-z0-9-]*:\S+$/

type Check = (value: unknown, path: string, problems: string[]) => void

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')

const str: Check = (v, p, out) => { if (typeof v !== 'string') out.push(`${p} must be a string`) }
const nonEmpty: Check = (v, p, out) => { if (typeof v !== 'string' || v === '') out.push(`${p} must be a non-empty string`) }
const strOrNull: Check = (v, p, out) => { if (v !== null && typeof v !== 'string') out.push(`${p} must be a string or null`) }
const bool: Check = (v, p, out) => { if (typeof v !== 'boolean') out.push(`${p} must be a boolean`) }
const utc: Check = (v, p, out) => { if (typeof v !== 'string' || !UTC.test(v)) out.push(`${p} must be a UTC time`) }
const utcOrNull: Check = (v, p, out) => { if (v !== null) utc(v, p, out) }
const uuidCheck: Check = (v, p, out) => { if (typeof v !== 'string' || !UUID.test(v)) out.push(`${p} must be a UUID`) }
const refs: Check = (v, p, out) => {
  if (!Array.isArray(v)) return void out.push(`${p} must be an array`)
  v.forEach((r, i) => { if (typeof r !== 'string' || !REF.test(r)) out.push(`${p}[${i}] must be a neutral ref`) })
}
const strings: Check = (v, p, out) => {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) out.push(`${p} must be an array of strings`)
}
const optional = (check: Check): Check => (v, p, out) => { if (v !== undefined) check(v, p, out) }

function shape(fields: Record<string, Check>, closed = false): Check {
  return (v, p, out) => {
    if (!isObject(v)) return void out.push(`${p} must be an object`)
    for (const [key, check] of Object.entries(fields)) check(v[key], `${p}.${key}`, out)
    if (closed) for (const key of Object.keys(v)) if (!(key in fields)) out.push(`${p}.${key} is not allowed`)
  }
}

const run = (check: Check, value: unknown, name: string): string[] => {
  const problems: string[] = []
  check(value, name, problems)
  return problems
}

const signalShape = shape({
  id: nonEmpty, source: nonEmpty, kind: nonEmpty, refs, actor: str, at: utc,
  data: optional((v, p, out) => { if (!isObject(v)) out.push(`${p} must be an object`) })
})
export const checkSignal = (v: unknown): string[] => run(signalShape, v, 'signal')
export const isSignal = (v: unknown): v is Signal => checkSignal(v).length === 0

export const checkPoll = (v: unknown): string[] => run(shape({
  cursor: (c, p, out) => { if (c === undefined) out.push(`${p} is missing`) },
  signals: (s, p, out) => {
    if (!Array.isArray(s)) return void out.push(`${p} must be an array`)
    s.forEach((sig, i) => signalShape(sig, `${p}[${i}]`, out))
  }
}), v, 'answer')

const envelopeShape = shape({ id: uuidCheck, type: nonEmpty, at: utc, refs, payload: () => {} }, true)
export const checkEnvelope = (v: unknown): string[] => run(envelopeShape, v, 'event')
export const isEnvelope = (v: unknown): v is Envelope => checkEnvelope(v).length === 0

export const checkIntent = (v: unknown): string[] => run(shape({
  id: uuidCheck, kind: nonEmpty, unit: nonEmpty, repo: strOrNull, url: strOrNull, refs,
  signals: strings, caused_by: strOrNull, reason: str,
  facts: optional((f, p, out) => {
    if (!isObject(f) || Object.values(f).some((b) => typeof b !== 'boolean')) out.push(`${p} must map names to booleans`)
  }),
  vars: optional((f, p, out) => {
    if (!isObject(f) || Object.values(f).some((s) => typeof s !== 'string')) out.push(`${p} must map paths to strings`)
  }),
  label: optional(str),
  card: optional((c, p, out) => shape({ question: optional(str), cost: optional(str) }, true)(c, p, out))
}, true), v, 'intent')
export const isIntent = (v: unknown): v is Intent => checkIntent(v).length === 0

export const checkCard = (v: unknown): string[] => run((c, p, out) => {
  shape({
    id: uuidCheck, unit: nonEmpty, question: nonEmpty, options: strings, default: nonEmpty,
    expires_at: utc, cost_if_wrong: str, diff_excerpt: str, precedent: strOrNull, url: strOrNull,
    source: (s, sp, o) => { if (s !== 'intent' && s !== 'run') o.push(`${sp} must be intent or run`) },
    intent_id: optional(str), lease: optional(str), question_id: optional(str)
  }, true)(c, p, out)
  if (isObject(c) && Array.isArray(c.options) && (c.options.length < 2 || c.options.length > 3)) {
    out.push(`${p}.options must hold 2 or 3 options`)
  }
  if (isObject(c) && typeof c.diff_excerpt === 'string' && c.diff_excerpt.split('\n').length > 15) {
    out.push(`${p}.diff_excerpt must be at most 15 lines`)
  }
}, v, 'card')
export const isCard = (v: unknown): v is DecisionCard => checkCard(v).length === 0

export const checkUnitView = (v: unknown): string[] => run(shape({
  id: nonEmpty, role: (r, p, out) => { if (!['author', 'reviewer', 'item', 'signal'].includes(r as string)) out.push(`${p} is unknown`) },
  title: str, state: nonEmpty, goal: nonEmpty, refs, urls: strings, item_url: strOrNull, next_intent: strOrNull, label: strOrNull,
  stuck_since: utcOrNull, blocked: (b, p, out) => { if (b !== null) shape({ reason: str, since: utc }, true)(b, p, out) },
  paused: bool, mark: strOrNull
}, true), v, 'unit')
export const isUnitView = (v: unknown): v is UnitView => checkUnitView(v).length === 0

const REPORT_STATUS = ['succeeded', 'failed', 'needs_input']

export const checkReport = (v: unknown): string[] => run((r, p, out) => {
  shape({
    status: (s, sp, o) => { if (!REPORT_STATUS.includes(s as string)) o.push(`${sp} must be succeeded, failed or needs_input`) },
    summary: optional(nonEmpty),
    question: optional(nonEmpty),
    evidence: optional((e, ep, o) => {
      if (!Array.isArray(e)) return void o.push(`${ep} must be an array`)
      e.forEach((link, i) => shape({
        label: nonEmpty,
        url: (u, up, uo) => { if (typeof u !== 'string' || !/^https?:\/\/\S+$/.test(u)) uo.push(`${up} must be an http or https URL`) }
      })(link, `${ep}[${i}]`, o))
    }),
    facts: optional((f, fp, o) => {
      if (!isObject(f) || Object.values(f).some((s) => typeof s !== 'string')) o.push(`${fp} must map names to strings`)
    })
  })(r, p, out)
  if (isObject(r) && r.status === 'needs_input' && r.question === undefined) out.push(`${p}.question is missing`)
}, v, 'report')
export const isReport = (v: unknown): v is RunReport => checkReport(v).length === 0
