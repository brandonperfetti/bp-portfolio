import * as z from 'zod'

/** The windows available in the prepared showcase projections. */
export const shippedRange = z.union([
  z.literal(7),
  z.literal(30),
  z.literal(90),
])
export const activityRange = z.union([shippedRange, z.literal(365)])

const date = z.iso.date()
const instant = z.iso.datetime({ offset: true })
const count = z.number().int().nonnegative()
const text = z.string().refine((value) => value.trim().length > 0)
const dayMs = 86_400_000

const window = z
  .strictObject({
    rangeDays: activityRange,
    start: date,
    end: date,
    timezone: text.refine((value) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value })
        return true
      } catch {
        return false
      }
    }),
  })
  .refine(
    ({ start, end, rangeDays }) =>
      Date.parse(end) - Date.parse(start) === (rangeDays - 1) * dayMs,
    // Calendar refinements depend on a validated, bounded window.
    { abort: true },
  )

const preparing = z.strictObject({
  status: z.literal('preparing'),
  reason: z.literal('preparing'),
})
const unavailable = z.strictObject({
  status: z.literal('unavailable'),
  reason: z.enum([
    'unauthorized',
    'invalid-range',
    'throttled',
    'unreadable',
    'timeout',
  ]),
})

const repositoryPart = /^[a-zA-Z0-9_.-]+$/
const repositoryName = z
  .string()
  .regex(repositoryPart)
  .refine((name) => name !== '.' && name !== '..')
const privateRepo = z.strictObject({
  visibility: z.literal('private'),
  name: repositoryName,
})
const publicRepo = z
  .strictObject({
    visibility: z.literal('public'),
    name: repositoryName,
    fullName: z.string(),
  })
  .refine(({ fullName, name }) => {
    const parts = fullName.split('/')
    return (
      parts.length === 2 &&
      repositoryName.safeParse(parts[0]).success &&
      parts[1] === name
    )
  })
const itemFields = { title: text, at: instant }
const prFields = {
  ...itemFields,
  kind: z.literal('pull-request'),
  number: count.positive(),
}
const releaseFields = {
  ...itemFields,
  kind: z.literal('release'),
  tag: text,
  prerelease: z.boolean(),
}
const shippedItem = z
  .union([
    z.strictObject({ ...prFields, repository: privateRepo }),
    z.strictObject({ ...releaseFields, repository: privateRepo }),
    z.strictObject({
      ...prFields,
      repository: publicRepo,
      url: z.string().optional(),
    }),
    z.strictObject({
      ...releaseFields,
      repository: publicRepo,
      url: z.string().optional(),
    }),
  ])
  .refine((item) => {
    if (!('url' in item) || item.url === undefined) return true
    if (item.repository.visibility !== 'public') return false
    const prefix = `https://github.com/${item.repository.fullName}/`
    if (!item.url.toLowerCase().startsWith(prefix.toLowerCase())) return false
    const path = item.url.slice(prefix.length)
    if (item.kind === 'pull-request') return path === `pull/${item.number}`
    const match = /^releases\/tag\/([^\s?#\\]+)$/.exec(path)
    if (
      !match ||
      match[1].split('/').some((segment) => /^(\.|%2e){1,2}$/i.test(segment))
    ) {
      return false
    }
    try {
      return decodeURIComponent(match[1]) === item.tag
    } catch {
      return false
    }
  })

const freshness = { asOf: instant, refreshFailed: z.literal(true).optional() }

/** Rejects fields outside the showcase projection, including links on private rows. */
export const shippedResponse = z.union([
  preparing,
  unavailable,
  z
    .strictObject({
      status: z.literal('ok'),
      window,
      limit: z.literal(10),
      items: z.array(shippedItem).max(10),
      ...freshness,
    })
    .refine(({ window: coverage, items }) => {
      if (coverage.rangeDays === 365) return false
      const calendar = new Intl.DateTimeFormat('sv-SE', {
        timeZone: coverage.timezone,
      })
      return items.every(({ at }, index) => {
        const day = calendar.format(new Date(at))
        return (
          day >= coverage.start &&
          day <= coverage.end &&
          (index === 0 || Date.parse(at) <= Date.parse(items[index - 1].at))
        )
      })
    }),
])

const week = z.strictObject({
  start: date,
  end: date,
  complete: z.boolean(),
  current: z.boolean(),
})
const seriesFailure = z.strictObject({
  status: z.literal('unavailable'),
  reason: z.enum(['preparing', 'unreadable', 'window-mismatch']),
})
const seriesFields = { status: z.literal('ok'), ...freshness }
const days = z.array(z.strictObject({ date, count })).max(365)

function weeklySeries<Fields extends z.ZodRawShape>(counts: Fields) {
  return z.union([
    seriesFailure,
    z.strictObject({
      ...seriesFields,
      weeks: z.array(z.strictObject({ ...week.shape, ...counts })).max(53),
    }),
  ])
}

const pullRequestCounts = {
  opened: count,
  merged: count,
  closedUnmerged: count,
}
const issueCounts = { opened: count, closed: count }
const toDate = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Validates complete calendar coverage so a missing bucket can never appear as zero. */
export const activityResponse = z.union([
  preparing,
  unavailable,
  z
    .strictObject({
      status: z.literal('ok'),
      window,
      metrics: z.strictObject({
        contributions: text,
        pullRequests: z.strictObject({
          opened: text,
          merged: text,
          closedUnmerged: text,
        }),
        issues: z.strictObject({ opened: text, closed: text }),
        releases: text,
      }),
      series: z.strictObject({
        contributions: z.union([
          seriesFailure,
          z.strictObject({
            ...seriesFields,
            days,
            weeks: z
              .array(z.strictObject({ ...week.shape, contributions: count }))
              .max(53),
          }),
        ]),
        pullRequests: weeklySeries(pullRequestCounts),
        issues: weeklySeries(issueCounts),
        releases: weeklySeries({ releases: count }),
      }),
    })
    .refine(({ series, window: coverage }) => {
      const firstDay = Date.parse(coverage.start)
      const lastDay = Date.parse(coverage.end)
      const expectedWeeks: z.infer<typeof week>[] = []
      for (let start = firstDay; start <= lastDay;) {
        const weekday = new Date(start).getUTCDay()
        const sunday = start + ((7 - weekday) % 7) * dayMs
        const end = Math.min(sunday, lastDay)
        expectedWeeks.push({
          start: toDate(start),
          end: toDate(end),
          complete: weekday === 1 && end === sunday,
          current: end === lastDay,
        })
        start = end + dayMs
      }
      const available = Object.values(series).filter(
        (value) => value.status === 'ok',
      )
      if (!available.length) return false
      if (
        !available.every(
          ({ weeks }) =>
            weeks.length === expectedWeeks.length &&
            weeks.every((row, index) => {
              const expected = expectedWeeks[index]
              return (
                row.start === expected.start &&
                row.end === expected.end &&
                row.complete === expected.complete &&
                row.current === expected.current
              )
            }),
        )
      )
        return false

      const contributions = series.contributions
      if (contributions.status !== 'ok') return true
      if (
        contributions.days.length !== coverage.rangeDays ||
        !contributions.days.every(
          (row, index) => row.date === toDate(firstDay + index * dayMs),
        )
      )
        return false
      return contributions.weeks.every((row) => {
        const begin = (Date.parse(row.start) - firstDay) / dayMs
        const end = (Date.parse(row.end) - firstDay) / dayMs + 1
        const total = contributions.days
          .slice(begin, end)
          .reduce((sum, day) => sum + day.count, 0)
        return row.contributions === total
      })
    }),
])
