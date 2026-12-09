import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { loadConfig } from '../src/config/index.ts'
import { tempDir } from './helpers.ts'

describe('Configuration unit tests', () => {
  test('the production environment names default to production and prod', () => {
    assert.deepEqual(loadConfig(tempDir()).codeHost.prodEnvironments, ['production', 'prod'])
  })

  test('a local list of production environment names replaces the default list', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'landing-crew.local.json'), JSON.stringify({ codeHost: { prodEnvironments: ['live'] } }))
    assert.deepEqual(loadConfig(dir).codeHost.prodEnvironments, ['live'])
  })
})
