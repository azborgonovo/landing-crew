#!/usr/bin/env node
// The Clock adapter: installs a job that runs `landing-crew tick` every 5 minutes.
// On macOS it writes and loads a launchd job. On Linux and Windows it prints the job to install.
// With --check, it checks the tools, the logins, the runtime and the configuration, and changes nothing.
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { CODE_DIR, configErrors, configWarnings, dataDir, enabledKinds, loadConfig, toolPathFile } from '../../src/config/index.ts'

const LABEL = 'local.landing-crew'
const INTERVAL_SEC = 300
const config = loadConfig()
const dir = dataDir()
const cli = join(CODE_DIR, 'bin', 'landing-crew')
const logFile = join(dir, 'logs', 'clock.log')

const which = (tool: string): string | null => {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [tool], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0]!.trim() : null
}

const on = (kind: string) => enabledKinds(config.steps).includes(kind)
const required = ['git', 'glab']
if (config.adapters.runtime?.includes('orca')) required.push('orca')
if (config.adapters.runtime && !config.outcome.pattern) required.push('claude')
if (on('triage') && config.tracker.triageQuery) required.push('twg')

const missing = required.filter((t) => !which(t))
if (missing.length) {
  process.stderr.write(`Install these tools first, or add them to your PATH: ${missing.join(', ')}\n`)
  process.exit(1)
}
// The clock starts the job with a minimal PATH, so the job names the folder of each tool.
const dirs = [...new Set([dirname(process.execPath), ...required.map((t) => dirname(which(t)!)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])]
const path = dirs.join(delimiter)

function check(): number {
  let failed = 0
  const fail = (message: string) => {
    process.stderr.write(`${message}\n`)
    failed = 1
  }
  for (const warning of configWarnings(config)) process.stderr.write(`Warning: ${warning}\n`)
  for (const error of configErrors(config)) fail(`The configuration cannot work: ${error}`)
  if (!config.codeHost.group) fail('Set codeHost.group in landing-crew.local.json')
  if (spawnSync('glab', ['auth', 'status'], { stdio: 'ignore' }).status !== 0) fail('glab is not logged in. Run: glab auth login')
  if (required.includes('twg') && spawnSync('twg', ['whoami'], { stdio: 'ignore' }).status !== 0) fail('twg is not logged in. Run: twg login')
  if (required.includes('orca')) {
    const r = spawnSync('orca', ['status', '--json'], { encoding: 'utf8' })
    let reachable = false
    try {
      reachable = JSON.parse(r.stdout).result?.runtime?.reachable === true
    } catch {
      // An answer that is not JSON is a runtime that is not ready.
    }
    if (!reachable) fail('The Orca runtime is not reachable. Start Orca.')
  }
  if (!failed) process.stdout.write('The tools, the logins, the runtime and the configuration are ready.\n')
  return failed
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function plist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(cli)}</string>
    <string>tick</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(path)}</string>${process.env.LANDING_CREW_DATA ? `
    <key>LANDING_CREW_DATA</key>
    <string>${xml(dir)}</string>` : ''}
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logFile)}</string>
  <key>StartInterval</key>
  <integer>${INTERVAL_SEC}</integer>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`
}

function otherSystems(): string {
  if (process.platform === 'win32') {
    return `Run this in PowerShell to add the job to Task Scheduler:\n\nschtasks /Create /SC MINUTE /MO 5 /TN landing-crew /TR "\\"${process.execPath}\\" \\"${cli}\\" tick"\n`
  }
  return `Add this line with \`crontab -e\`:\n\n*/5 * * * * PATH=${path} "${process.execPath}" "${cli}" tick >> "${logFile}" 2>&1\n`
}

const arg = process.argv[2]
if (arg === '--check') process.exit(check())
if (arg !== '--print') {
  mkdirSync(dirname(toolPathFile(dir)), { recursive: true })
  writeFileSync(toolPathFile(dir), `${JSON.stringify({ path })}\n`)
}
if (process.platform !== 'darwin') {
  process.stdout.write(otherSystems())
  process.exit(0)
}
if (arg === '--print') {
  process.stdout.write(plist())
  process.exit(0)
}

const agents = process.env.LANDING_CREW_LAUNCH_AGENTS ?? join(homedir(), 'Library', 'LaunchAgents')
const file = join(agents, `${LABEL}.plist`)
mkdirSync(agents, { recursive: true })
mkdirSync(dirname(logFile), { recursive: true })
rmSync(file, { force: true })
writeFileSync(file, plist())
const domain = `gui/${process.getuid?.() ?? 0}`
if (spawnSync('plutil', ['-lint', '-s', file]).status !== 0) {
  process.stderr.write(`${file} is not a valid plist\n`)
  process.exit(1)
}
if (spawnSync('launchctl', ['print', `${domain}/${LABEL}`], { stdio: 'ignore' }).status === 0) {
  spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'inherit' })
}
const loaded = spawnSync('launchctl', ['bootstrap', domain, file], { stdio: 'inherit' })
if (loaded.status !== 0) process.exit(loaded.status ?? 1)
process.stdout.write(`Loaded ${LABEL} from ${file}. The log is ${logFile}.\n`)
// Each path goes on its own line, so a copy takes no sentence punctuation with it.
process.stdout.write(`
Next, load the Orca plugin yourself, as docs/OPERATIONS.md describes:

  orca plugin install ${join(CODE_DIR, 'plugin')}

Then set "landing-crew folder" in the plugin configuration in Orca to this path:

  ${CODE_DIR}
`)
