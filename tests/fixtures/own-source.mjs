// A source of your own for the tests: each poll reports one alert, and echoes its request in the data.
import { text } from 'node:stream/consumers'

const request = JSON.parse(await text(process.stdin))
const n = (request.since_cursor?.n ?? 0) + 1
process.stdout.write(JSON.stringify({
  cursor: { n },
  signals: [{
    id: `alerts:${n}`, source: 'alerts', kind: 'alert.fired', refs: [`alert:alerts.example/${n}`], actor: 'monitor',
    at: new Date().toISOString(), data: { since: request.since_cursor, options: request.options, kinds: request.kinds }
  }]
}))
