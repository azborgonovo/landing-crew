#!/usr/bin/env node
// The Notify adapter: a desktop notification on macOS (osascript) or Linux (notify-send).
// On another system it accepts the notice and shows nothing, because the log already holds it.
import { exec, Failure, serve } from '../shared/io.ts'

await serve(async (request) => {
  if (request.op !== 'notify') throw new Failure('invalid', `unknown op ${String(request.op)}`)
  const title = String(request.title ?? '')
  const text = String(request.text ?? '')
  if (process.platform === 'darwin') {
    // The text goes in as arguments, so a quote in it cannot break the script.
    await exec('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text])
  } else if (process.platform === 'linux') {
    await exec('notify-send', [title, text])
  }
  return { ok: true }
})
