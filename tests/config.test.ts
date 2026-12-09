import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { configErrors, loadConfig } from '../src/config/index.ts'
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

  test('the default summary prompt can be read', () => {
    assert.deepEqual(configErrors(loadConfig(tempDir())).filter((e) => e.includes('summaryPromptFile')), [])
  })

  test('a summary prompt that cannot be read is a configuration error, and an empty one turns the summary off', () => {
    const missing = { ...loadConfig(tempDir()) }
    assert.deepEqual(configErrors({ ...missing, outcome: { ...missing.outcome, summaryPromptFile: 'no-such-prompt.txt' } }).filter((e) => e.includes('summaryPromptFile')),
      ['outcome.summaryPromptFile no-such-prompt.txt cannot be read'])
    assert.deepEqual(configErrors({ ...missing, outcome: { ...missing.outcome, summaryPromptFile: '' } }).filter((e) => e.includes('summaryPromptFile')), [])
  })
})
