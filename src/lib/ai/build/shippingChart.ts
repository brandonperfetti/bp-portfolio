import type * as z from 'zod'

import type { activityResponse } from './contract'

type Activity = Extract<z.infer<typeof activityResponse>, { status: 'ok' }>

const metrics = ['mergedPullRequests', 'publishedReleases'] as const

/** The same validated data can be presented as a line, bars, or a table. */
export function projectWeeklyShipping(activity: Activity) {
  const { pullRequests, releases } = activity.series
  const buckets =
    pullRequests.status === 'ok'
      ? pullRequests.weeks
      : releases.status === 'ok'
        ? releases.weeks
        : []
  const sources = [pullRequests, releases] as const
  const definitions = {
    mergedPullRequests: activity.metrics.pullRequests.merged,
    publishedReleases: activity.metrics.releases,
  }
  return {
    window: activity.window,
    definitions,
    series: sources.map((source, index) => {
      const metric = metrics[index]
      return source.status === 'ok'
        ? {
            metric,
            status: source.status,
            asOf: source.asOf,
            refreshFailed: source.refreshFailed,
          }
        : { metric, status: source.status, reason: source.reason }
    }),
    rows: buckets.map(({ start, end, complete, current }, index) => ({
      start,
      end,
      complete,
      current,
      mergedPullRequests:
        pullRequests.status === 'ok' ? pullRequests.weeks[index].merged : null,
      publishedReleases:
        releases.status === 'ok' ? releases.weeks[index].releases : null,
    })),
  }
}
