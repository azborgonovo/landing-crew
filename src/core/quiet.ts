// The quiet hours: the times when some steps do not start, and some failures are not reported.
export interface QuietHours {
  repos?: string[]
  days?: string[]
  from: string
  to: string
  timezone?: string
  steps?: string[]
  causes?: string[]
}

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const minuteOf = (time: string): number => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))

function localTime(at: Date, timezone: string | undefined): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  const part = (type: string) => parts.find((p) => p.type === type)!.value
  return { day: WEEKDAYS.indexOf(part('weekday').toLowerCase()), minute: Number(part('hour')) * 60 + Number(part('minute')) }
}

/** True when the window holds the time. `days` are the days on which a window starts, so one over midnight ends on the next day. */
function holds(window: QuietHours, at: Date): boolean {
  const { day, minute } = localTime(at, window.timezone)
  const from = minuteOf(window.from)
  const to = minuteOf(window.to)
  const startsOn = (d: number) => !window.days || window.days.includes(WEEKDAYS[d]!)
  if (from < to) return startsOn(day) && minute >= from && minute < to
  return (startsOn(day) && minute >= from) || (startsOn((day + 6) % 7) && minute < to)
}

/** The windows that hold the time for the repository. */
export const quietNow = (windows: QuietHours[], repo: string, at: string): QuietHours[] =>
  windows.filter((w) => (!w.repos || w.repos.includes(repo)) && holds(w, new Date(at)))
