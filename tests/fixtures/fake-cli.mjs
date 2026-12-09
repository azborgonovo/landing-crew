// Stands in for a product CLI. FAKE_ROUTES names a JSON file of routes: the first route whose
// `match` pattern finds the joined arguments gives the answer. A route with `after: n` answers only
// once n earlier calls matched its pattern. A route with `input` answers only when that pattern finds stdin. Each call is added to FAKE_CALLS.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2).join(' ')
const stdin = readFileSync(0, 'utf8')
const earlier = process.env.FAKE_CALLS && existsSync(process.env.FAKE_CALLS)
  ? readFileSync(process.env.FAKE_CALLS, 'utf8').split('\n').filter(Boolean) : []
if (process.env.FAKE_CALLS) appendFileSync(process.env.FAKE_CALLS, args + '\n')
const routes = JSON.parse(readFileSync(process.env.FAKE_ROUTES, 'utf8'))
const matched = (r) => earlier.filter((c) => new RegExp(r.match).test(c)).length
const route = routes.find((r) => new RegExp(r.match).test(args) && matched(r) >= (r.after ?? 0) && (r.input === undefined || new RegExp(r.input).test(stdin))) ?? { code: 0, stdout: '[]' }
if (route.stdout !== undefined) process.stdout.write(typeof route.stdout === 'string' ? route.stdout : JSON.stringify(route.stdout))
if (route.stderr) process.stderr.write(route.stderr)
process.exitCode = route.code ?? 0
