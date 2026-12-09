import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { configErrors, loadConfig, toolPathFile, withToolPath } from '../src/config/index.ts'
import { tempDir } from './helpers.ts'

describe('Configuration unit tests', () => {
  test('a command puts the saved tool folders that its PATH lacks in front', () => {
    const dir = tempDir()
    mkdirSync(dirname(toolPathFile(dir)), { recursive: true })
    writeFileSync(toolPathFile(dir), JSON.stringify({ path: '/tools/claude:/usr/bin' }))
    assert.equal(withToolPath('/usr/bin:/bin', dir), '/tools/claude:/usr/bin:/bin')
  })

  test('without saved tool folders, the PATH stays as it is', () => {
    assert.equal(withToolPath('/usr/bin', tempDir()), '/usr/bin')
  })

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
