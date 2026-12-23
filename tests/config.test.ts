import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { configErrors, configWarnings, loadConfig, signalKinds, sourceWarnings, toolPathFile, unitGoal, withToolPath, type Config } from '../src/config/index.ts'
import type { Step } from '../src/core/index.ts'
import { buildEngine } from '../src/wiring/index.ts'
import { plan } from '../src/steps/index.ts'
import { at, change, deliveryConfig, recv, tempDir } from './helpers.ts'

const withLocal = (local: unknown) => {
  const dir = tempDir()
  writeFileSync(join(dir, 'landing-crew.local.json'), JSON.stringify(local))
  return { dir, config: loadConfig(dir) }
}

const stepMaps = (steps: Record<string, Step>) => {
  const list = Object.entries(steps)
  const ids = (keep: (s: Step) => boolean) => list.filter(([, s]) => keep(s)).map(([id]) => id)
  const map = <T>(value: (s: Step) => T | undefined) =>
    Object.fromEntries(list.flatMap(([id, s]) => (value(s) === undefined ? [] : [[id, value(s) as T]])))
  return {
    skills: map((s) => s.run),
    bareCommandKinds: ids((s) => s.session === 'bare'),
    unchainableKinds: ids((s) => s.session === 'alone'),
    keepOpenKinds: ids((s) => s.show?.keepOpen === true),
    dailyLimits: map((s) => s.autonomy?.dailyLimit),
    startLevels: map((s) => s.autonomy?.start)
  }
}

const modules = (config: Config) => {
  const engine = buildEngine(config, tempDir())
  const dispatch = stepMaps(engine.dispatch.steps)
  const autonomy = stepMaps(engine.autonomy.steps)
  return {
    enabledKinds: engine.delivery.enabledKinds,
    skills: dispatch.skills,
    bareCommandKinds: dispatch.bareCommandKinds,
    unchainableKinds: dispatch.unchainableKinds,
    keepOpenKinds: dispatch.keepOpenKinds,
    dailyLimits: dispatch.dailyLimits,
    startLevels: autonomy.startLevels,
    autonomySkills: autonomy.skills
  }
}

const TODAY = {
  enabledKinds: ['review', 'rebase', 'fix-ci', 'address-comments', 'triage', 'verify'],
  skills: {
    review: '/pr-review {url} comments-only',
    rebase: '/update-branch {url}',
    'fix-ci': '/fix-failing-pipeline {url}',
    'address-comments': '/address-pr-comments {url}',
    triage: '/triage-work-item {url}',
    verify: ''
  } as Record<string, string>,
  bareCommandKinds: ['review'],
  unchainableKinds: [] as string[],
  keepOpenKinds: ['address-comments'],
  dailyLimits: { 'fix-ci': 2, 'address-comments': 9 } as Record<string, number>,
  startLevels: {
    review: 'auto', rebase: 'auto', 'fix-ci': 'auto', 'address-comments': 'auto', triage: 'auto', verify: 'auto',
    release: 'ask', announce: 'ask', close: 'ask', 'open-regression': 'ask'
  } as Record<string, string>
}
const todayModules = { ...TODAY, autonomySkills: TODAY.skills }

describe('Configuration unit tests', () => {
  test('a command puts the saved tool folders that its PATH lacks in front', () => {
    const dir = tempDir()
    mkdirSync(dirname(toolPathFile(dir)), { recursive: true })
    const paths = (...dirs: string[]) => dirs.join(delimiter)
    writeFileSync(toolPathFile(dir), JSON.stringify({ path: paths('/tools/claude', '/usr/bin') }))
    assert.equal(withToolPath(paths('/usr/bin', '/bin'), dir), paths('/tools/claude', '/usr/bin', '/bin'))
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

  test('every enabled kind needs the outcome prompt when no outcome pattern is set', () => {
    const config = loadConfig(tempDir())
    const promptErrors = (over: Partial<typeof config>) =>
      configErrors({ ...config, ...over, outcome: { ...config.outcome, promptFile: 'no-such-prompt.txt', ...over.outcome } }).filter((e) => e.includes('outcome.promptFile'))
    assert.deepEqual(promptErrors({}), ['outcome.promptFile no-such-prompt.txt cannot be read'])
    assert.deepEqual(promptErrors({ outcome: { ...config.outcome, pattern: 'RESULT: (\\w+)', promptFile: 'no-such-prompt.txt' } }), [])
    assert.deepEqual(promptErrors({ adapters: { ...config.adapters, runtime: '' } }), [])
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

describe('Step catalog unit tests', () => {
  test('the module configurations from the default steps equal the values before the steps', () => {
    assert.deepEqual(modules(loadConfig(tempDir())), todayModules)
  })

  test('the defaults hold the twelve steps of the decision record, and fix-ci-none', () => {
    assert.deepEqual(Object.keys(loadConfig(tempDir()).steps), [
      'review', 'rebase', 'fix-ci', 'fix-ci-shared', 'fix-ci-none', 'review-bot-unmatched', 'address-comments',
      'triage', 'verify', 'release', 'announce', 'close', 'open-regression'
    ])
  })

  const OLD_KEYS: [string, unknown, string][] = [
    ['enabledKinds', { enabledKinds: ['review'] }, 'steps.<id>.enabled'],
    ['skills', { skills: { 'fix-ci': '/my-fix {url}' } }, 'steps.<id>.run'],
    ['bareCommandKinds', { bareCommandKinds: ['triage'] }, 'steps.<id>.session "bare"'],
    ['unchainableKinds', { unchainableKinds: ['rebase'] }, 'steps.<id>.session "alone"'],
    ['keepOpenKinds', { keepOpenKinds: ['fix-ci'] }, 'steps.<id>.show.keepOpen'],
    ['dailyLimits', { dailyLimits: { rebase: 1 } }, 'steps.<id>.autonomy.dailyLimit'],
    ['autonomy.classes', { autonomy: { classes: { review: 4 } } }, 'steps.<id>.autonomy.start'],
    ['autonomy.startLevels', { autonomy: { startLevels: { rebase: 'act' } } }, 'steps.<id>.autonomy.start'],
    ['delivery.verifyAfterMin', { delivery: { verifyAfterMin: 30 } }, 'steps.verify.on.for'],
    ['adapters.codeHost', { adapters: { codeHost: 'my/source.ts' } }, 'sources.codeHost.program'],
    ['adapters.tracker', { adapters: { tracker: 'my/source.ts' } }, 'sources.tracker.program'],
    ['adapters.workstation', { adapters: { workstation: '' } }, 'sources.workstation.program']
  ]
  for (const [key, local, place] of OLD_KEYS) {
    test(`the old key ${key} is a configuration error that names ${place}`, () => {
      assert.deepEqual(configErrors(withLocal(local).config).filter((e) => e.includes('old key')), [`${key} is an old key: use ${place}`])
    })
  }

  test('an old key changes nothing in the steps or the sources', () => {
    const { config } = withLocal({ enabledKinds: ['review'], adapters: { workstation: '' }, delivery: { verifyAfterMin: 30 } })
    const defaults = loadConfig(tempDir())
    assert.deepEqual(config.steps, defaults.steps)
    assert.deepEqual(config.sources, defaults.sources)
  })

  test('the default configuration has no old key', () => {
    assert.deepEqual(configErrors(loadConfig(tempDir())).filter((e) => e.includes('old key')), [])
  })

  test('a step turned off in the local file turns its kind off, and changes nothing else', () => {
    const { config } = withLocal({ steps: { review: { enabled: false } } })
    assert.deepEqual(modules(config), { ...todayModules, enabledKinds: TODAY.enabledKinds.filter((k) => k !== 'review') })
    const { steps, ...rest } = config
    const { steps: defaultSteps, ...defaultRest } = loadConfig(tempDir())
    assert.deepEqual(rest, defaultRest)
    assert.deepEqual(steps.review, { ...defaultSteps.review, enabled: false })
  })

  test('a step prompt with no {url} is a configuration error', () => {
    const { config } = withLocal({ steps: { rebase: { run: '/update-branch' } } })
    assert.deepEqual(configErrors(config).filter((e) => e.startsWith('steps.')), ['steps.rebase.run has no {url}'])
  })

  test('a step of your own with no daily limit gets 3 sessions for each target in one UTC day', () => {
    const { config } = withLocal({ steps: {
      mine: { description: 'Mine.', run: '/mine {url}', autonomy: { start: 'auto' } },
      limited: { description: 'Limited.', run: '/limited {url}', autonomy: { start: 'auto', dailyLimit: 5 } },
      review: { run: '/my-review {url}' }
    } })
    assert.deepEqual([config.steps.mine!.autonomy, config.steps.limited!.autonomy?.dailyLimit, config.steps.review!.autonomy?.dailyLimit],
      [{ start: 'auto', dailyLimit: 3 }, 5, undefined])
  })

  test('a step prompt with a path of the signal in place of {url} is no configuration error', () => {
    const { config } = withLocal({ steps: { mine: { description: 'Mine.', run: '/investigate {signal.data.url}', autonomy: { start: 'auto' } } } })
    assert.deepEqual(configErrors(config).filter((e) => e.startsWith('steps.')), [])
  })

  test('a step with an unknown path in its conditions is a configuration error', () => {
    const { config } = withLocal({ steps: { mine: { description: 'Mine.', on: { signal: 'alert.fired' }, where: { 'signal.size': 1 } } } })
    assert.deepEqual(configErrors(config).filter((e) => e.startsWith('steps.')), ['steps.mine.where has the unknown path signal.size'])
  })

  test('a step with a prompt and no autonomy start is no configuration error, because it asks', () => {
    const { config } = withLocal({ steps: { mine: { description: 'Mine.', run: '/mine {url}' } } })
    assert.deepEqual(configErrors(config).filter((e) => e.startsWith('steps.')), [])
  })

  test('the default steps have no configuration error', () => {
    assert.deepEqual(configErrors(loadConfig(tempDir())).filter((e) => e.startsWith('steps.')), [])
  })

  test('a step that is null is a configuration error, and not a crash', () => {
    const { config, dir } = withLocal({ steps: { review: null, mine: null } })
    assert.deepEqual(configErrors(config).filter((e) => e.startsWith('steps.')), ['steps.review must be an object', 'steps.mine must be an object'])
    assert.deepEqual(buildEngine(config, dir).configErrors.filter((e) => e.startsWith('steps.')), ['steps.review must be an object', 'steps.mine must be an object'])
  })

  test('the engine names the steps of your own to Delivery, and no default step', () => {
    const { config, dir } = withLocal({ steps: { review: { enabled: false }, 'my-step': { description: 'Mine.', on: { signal: 'x.y' } } } })
    assert.deepEqual(buildEngine(config, dir).delivery.ownSteps, ['my-step'])
  })

  test('the examples in the documents and the example local file have no step error', () => {
    const read = (file: string) => readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8')
    const examples = ['docs/EXTENDING.md', 'docs/CONFIGURATION.md', 'docs/decisions/0002-sources-and-steps-model.md']
      .flatMap((file) => [...read(file).matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) => ({ file, json: JSON.parse(m[1]!) as Record<string, unknown> })))
      .filter((e) => e.json.steps)
    assert.ok(examples.some((e) => e.file === 'docs/EXTENDING.md') && examples.some((e) => e.file.startsWith('docs/decisions/')))
    examples.push({ file: 'landing-crew.local.example.json', json: JSON.parse(read('landing-crew.local.example.json')) as Record<string, unknown> })
    for (const { file, json } of examples) {
      assert.deepEqual(configErrors(withLocal(json).config).filter((e) => e.startsWith('steps.')), [], file)
    }
  })

  test('the automatic goal is VERIFIED only with an enabled step that provides verified and has a prompt', () => {
    assert.equal(unitGoal(loadConfig(tempDir())), 'DEPLOYED')
    assert.equal(unitGoal(withLocal({ steps: { verify: { run: '/verify {url}' } } }).config), 'VERIFIED')
    assert.equal(unitGoal(withLocal({ steps: { verify: { run: '/verify {url}', enabled: false } } }).config), 'DEPLOYED')
    assert.equal(unitGoal(withLocal({ steps: { verify: { run: '/verify {url}', provides: [] } } }).config), 'DEPLOYED')
    const myVerify = { description: 'Mine.', run: '/my-verify {url}', autonomy: { start: 'auto' }, provides: ['verified'] }
    assert.equal(unitGoal(withLocal({ steps: { 'my-verify': myVerify } }).config), 'VERIFIED')
    assert.equal(unitGoal(withLocal({ steps: { 'my-verify': { ...myVerify, enabled: false } } }).config), 'DEPLOYED')
  })

  test('the wiring gives Delivery the evidence that each step provides', () => {
    const { config } = withLocal({ steps: { 'my-verify': { description: 'Mine.', provides: ['verified'] } } })
    assert.deepEqual(buildEngine(config, tempDir()).delivery.provides, { verify: ['verified'], release: ['released'], announce: ['announced'], 'my-verify': ['verified'] })
  })

  test('the wiring puts the report files of the runs in a folder of the work folder', () => {
    const work = tempDir()
    const { config } = withLocal({ automationsWorktree: work })
    assert.equal(buildEngine(config, tempDir()).dispatch.reportDir, join(work, '.landing-crew', 'reports'))
  })

  test('config --print writes the effective configuration as JSON with the steps', () => {
    const { dir } = withLocal({ steps: { review: { enabled: false } } })
    const bin = fileURLToPath(new URL('../bin/landing-crew', import.meta.url))
    const r = spawnSync(process.execPath, [bin, 'config', '--print'], { encoding: 'utf8', env: { ...process.env, LANDING_CREW_DATA: dir } })
    assert.equal(r.status, 0, r.stderr)
    const printed = JSON.parse(r.stdout) as Config
    assert.equal(printed.steps.review!.enabled, false)
    assert.equal(printed.steps.rebase!.run, '/update-branch {url}')
  })
})

describe('Source unit tests', () => {
  const inputNames = (config: Config) => buildEngine(config, tempDir()).inputs.map((i) => i.name)

  test('the default sources keep the port names, which are their cursor names', () => {
    assert.deepEqual(inputNames(loadConfig(tempDir())), ['codeHost', 'workstation'])
    assert.deepEqual(inputNames(withLocal({ tracker: { triageQuery: 'project = PROJ' } }).config), ['codeHost', 'tracker', 'workstation'])
  })

  test('a source turned off in the local file is not polled', () => {
    assert.deepEqual(inputNames(withLocal({ sources: { codeHost: { enabled: false } } }).config), ['workstation'])
  })

  test('a source of your own is polled after the default sources', () => {
    const { config } = withLocal({ sources: { alerts: { program: '~/lc-sources/alerts/poll.ts', options: { base_url: 'https://alerts.example' } } } })
    assert.deepEqual(inputNames(config), ['codeHost', 'workstation', 'alerts'])
  })

  const DELIVERY = ['change.merged', 'deploy.succeeded', 'deploy.unavailable']
  test('the sources get the signal kinds of the enabled steps, and the delivery kinds past review', () => {
    const kinds = (local: unknown) => {
      const { config } = withLocal(local)
      return signalKinds(config.steps, unitGoal(config))
    }
    const all = ['review.requested', 'change.needs_rebase', 'ci.failed', 'review.bot_unmatched', 'review.submitted', 'item.created', ...DELIVERY]
    assert.deepEqual(kinds({}), all)
    assert.deepEqual(kinds({ steps: { review: { enabled: false } } }), all.filter((k) => k !== 'review.requested'))
    assert.deepEqual(kinds({ delivery: { goal: 'IN_REVIEW' } }), all.filter((k) => !DELIVERY.includes(k)))
    assert.deepEqual(kinds({ steps: { mine: { description: 'Mine.', on: { signal: ['alert.fired', 'ci.failed'] } } } }).sort(), [...all, 'alert.fired'].sort())
    assert.deepEqual(kinds({ steps: { mine: { description: 'Mine.', enabled: false, on: { signal: 'alert.fired' } } } }), all)
  })

  test('each default source has a manifest that can be read, and the defaults have no source warning', () => {
    const config = loadConfig(tempDir())
    for (const source of Object.values(config.sources)) assert.ok(source.manifest)
    assert.deepEqual(sourceWarnings(config), [])
  })

  test('a step whose signal is in no manifest of an enabled source gives a warning', () => {
    const dir = tempDir()
    const manifest = join(dir, 'source.json')
    writeFileSync(manifest, JSON.stringify({ signals: { 'alert.fired': { data: { title: { title: 'The title of the alert', type: 'string' } } } } }))
    const step = { description: 'Mine.', on: { signal: 'alert.fired' } }
    const alerts = { program: join(dir, 'poll.ts'), manifest }
    const warnings = (local: unknown) => sourceWarnings(withLocal(local).config)
    assert.deepEqual(warnings({ steps: { mine: step } }), ['steps.mine.on.signal alert.fired is in no manifest of an enabled source'])
    assert.deepEqual(warnings({ steps: { mine: step }, sources: { alerts } }), [])
    assert.deepEqual(warnings({ steps: { mine: step }, sources: { alerts: { ...alerts, enabled: false } } }),
      ['steps.mine.on.signal alert.fired is in no manifest of an enabled source'])
    assert.deepEqual(warnings({ steps: { mine: { ...step, enabled: false } } }), [])
  })

  test('a state trigger of your own on a state from the goal up to CLOSED gives a warning, because the unit stops at its goal', () => {
    const on = (state: string) => ({ description: 'Mine.', on: { state }, target: 'unit', run: '/x {url}', autonomy: { start: 'auto' } })
    const warnings = (local: unknown) => configWarnings(withLocal(local).config)
    const deployedGoal = { goal: 'DEPLOYED' }
    assert.deepEqual(warnings({ delivery: deployedGoal, steps: { mine: on('VERIFIED') } }),
      ['steps.mine.on.state VERIFIED is at or past the goal DEPLOYED, so the step never fires: a unit stops at its goal'])
    assert.deepEqual(warnings({ delivery: deployedGoal, steps: { mine: on('DEPLOYED') } }).length, 1)
    for (const state of ['MERGED', 'CLOSED', 'REGRESSED']) assert.deepEqual(warnings({ delivery: deployedGoal, steps: { mine: on(state) } }), [], state)
    assert.deepEqual(warnings({ delivery: deployedGoal, steps: { mine: { ...on('VERIFIED'), enabled: false } } }), [])
    assert.deepEqual(warnings({ delivery: { goal: 'CLOSED' }, steps: { mine: on('VERIFIED') } }), [])
  })

  test('a state trigger of your own on IN_REVIEW gives no warning, because a review unit has the goal CLOSED', () => {
    const mine = { description: 'Mine.', on: { state: 'IN_REVIEW' }, target: 'unit', run: '/x {url}', autonomy: { start: 'auto' } }
    assert.deepEqual(configWarnings(withLocal({ delivery: { goal: 'IN_REVIEW' }, steps: { mine } }).config), [])
  })

  test('the default steps give no warning, whatever the goal', () => {
    for (const goal of ['IN_REVIEW', 'DEPLOYED', 'VERIFIED', 'CLOSED']) {
      assert.deepEqual(configWarnings(withLocal({ delivery: { goal }, steps: { release: { enabled: true }, close: { enabled: true } } }).config), [], goal)
    }
  })

  test('a wrong failure pattern or quiet window is a configuration error, and the defaults have none', () => {
    const errors = (local: unknown) => configErrors(withLocal(local).config)
    const patterns = (failurePatterns: unknown) => errors({ codeHost: { failurePatterns } })
    const window = { from: '20:00', to: '07:00' }
    assert.deepEqual(errors({}), [])
    assert.deepEqual(patterns({ outage: 'timed out' }), [])
    assert.deepEqual(errors({ quietHours: [window, { ...window, repos: ['gitlab.example/my-group/app'], days: ['mon'], timezone: 'Europe/Paris', steps: ['rebase'], causes: ['outage'] }] }), [])
    assert.deepEqual([...patterns('x'), ...errors({ quietHours: {} })], ['codeHost.failurePatterns must be an object', 'quietHours must be a list'])
    assert.deepEqual(patterns({ own: 'x', outage: '(', clash: '' }), [
      'codeHost.failurePatterns.own is a cause that the code host already reports',
      'codeHost.failurePatterns.outage is not a regular expression',
      'codeHost.failurePatterns.clash is not a regular expression'
    ])
    assert.deepEqual(errors({ quietHours: ['x', { from: '24:00', to: '7:00', days: ['monday'], timezone: 'Mars/Base', repos: 'app', causes: [1], steps: ['rebse'] }, { from: '07:00', to: '07:00' }] }), [
      'quietHours[0] must be an object',
      'quietHours[1].from must be a time from 00:00 to 23:59',
      'quietHours[1].to must be a time from 00:00 to 24:00',
      'quietHours[1].timezone is not a time zone',
      'quietHours[1].days must be a list of sun, mon, tue, wed, thu, fri, sat',
      'quietHours[1].repos must be a list of names',
      'quietHours[1].causes must be a list of names',
      'quietHours[1].steps has rebse, which is not a step',
      'quietHours[2].from and to must differ: a whole day is 00:00 to 24:00'
    ])
  })

  test('the steps of the example file retry an outage, and only notify on a clash', () => {
    const { config } = withLocal(JSON.parse(readFileSync(fileURLToPath(new URL('../landing-crew.local.example.json', import.meta.url)), 'utf8')))
    assert.deepEqual([configErrors(config), configWarnings(config)], [[], []])
    const c = change()
    const planned = (cause: string) => {
      const events = [recv('change.opened', { change: c }), recv('ci.failed', { change: c, pipeline: 9, failed_jobs: ['migrate'], cause, detail: 'the log line' }, { received: at(1) })]
      const out = plan(events, at(2), { delivery: deliveryConfig(), steps: config.steps })
      return { kinds: out.intents.map((i) => i.kind), notices: out.events.filter((e) => e.type === 'notice.requested').map((e) => (e.payload as { text: string }).text) }
    }
    assert.deepEqual(planned('outage'), { kinds: ['fix-ci-outage'], notices: [] })
    assert.deepEqual(planned('clash'), { kinds: [], notices: [`${c.url}: a migration of another MR blocks the shared database: the log line`] })
    assert.deepEqual(planned('own').kinds, ['fix-ci'])
  })

  test('a named cause that no enabled step takes gives a warning', () => {
    const codeHost = { failurePatterns: { outage: 'timed out' } }
    const step = { description: 'Mine.', on: { signal: 'ci.failed' }, where: { 'signal.data.cause': 'outage' }, target: 'change' }
    const warnings = (steps: unknown) => configWarnings(withLocal({ codeHost, steps }).config)
    const warning = 'codeHost.failurePatterns has the cause outage, which no enabled step takes, so its failures start nothing and notify nobody'
    assert.deepEqual(warnings({}), [warning])
    assert.deepEqual(warnings({ mine: step }), [])
    assert.deepEqual(warnings({ mine: { ...step, enabled: false } }), [warning])
    assert.deepEqual(warnings({ mine: { ...step, where: { 'signal.data.cause': { matches: '(' } } } }), [])
    assert.deepEqual(configWarnings(withLocal({ codeHost: { failurePatterns: null } }).config), [])
  })

  test('a manifest that cannot be read gives a warning', () => {
    const warnings = sourceWarnings(withLocal({ sources: { alerts: { program: 'poll.ts', manifest: 'no-such-source.json' } } }).config)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /^sources\.alerts\.manifest no-such-source\.json cannot be read/)
  })
})
