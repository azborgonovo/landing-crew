// Stands in for a product CLI. FAKE_ROUTES names a JSON file of routes: the first route whose
// `match` pattern finds the joined arguments gives the answer. Each call is added to FAKE_CALLS.
import { appendFileSync, readFileSync } from 'node:fs'

const args = process.argv.slice(2).join(' ')
if (process.env.FAKE_CALLS) appendFileSync(process.env.FAKE_CALLS, args + '\n')
const routes = JSON.parse(readFileSync(process.env.FAKE_ROUTES, 'utf8'))
const route = routes.find((r) => new RegExp(r.match).test(args)) ?? { code: 0, stdout: '[]' }
if (route.stdout !== undefined) process.stdout.write(typeof route.stdout === 'string' ? route.stdout : JSON.stringify(route.stdout))
if (route.stderr) process.stderr.write(route.stderr)
process.exitCode = route.code ?? 0
