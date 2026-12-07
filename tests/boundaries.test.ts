import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC = join(ROOT, 'src')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : [])
}

const imports = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/^(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]!)

test('a module imports another module only through its index.ts', () => {
  const problems: string[] = []
  for (const file of files(SRC)) {
    const own = relative(SRC, file).split(/[\\/]/)[0]
    for (const spec of imports(file).filter((s) => s.startsWith('.'))) {
      const target = relative(SRC, resolve(file, '..', spec)).split(/[\\/]/)
      if (target[0] === '..') problems.push(`${relative(ROOT, file)} imports ${spec}, outside src`)
      else if (target[0] !== own && target.slice(1).join('/') !== 'index.ts') problems.push(`${relative(ROOT, file)} imports ${spec}`)
    }
  }
  assert.deepEqual(problems, [])
})

test('the engine never names a product', () => {
  const products = /\b(orca|gitlab|glab|jira|twg|launchd|launchctl|osascript)\b/i
  const allowed = new Set(['config/defaults.ts', 'config/index.ts', 'cli/import.ts', 'cli/index.ts', 'wiring/index.ts'])
  const problems: string[] = []
  for (const file of files(SRC)) {
    const name = relative(SRC, file).split('\\').join('/')
    if (allowed.has(name)) continue
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (products.test(line)) problems.push(`${name}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(problems, [])
})

test('the engine does not run programs, except the adapter client', () => {
  const problems = files(SRC)
    .filter((f) => /node:child_process/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(SRC, f).split('\\').join('/'))
    .filter((f) => !['ports/index.ts', 'cli/index.ts', 'cli/import.ts'].includes(f))
  assert.deepEqual(problems, [])
})
