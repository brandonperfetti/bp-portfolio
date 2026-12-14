import { expect, it } from 'vitest'

import { activityResponse } from './contract'
import activity from './fixtures/corvus-activity.v1.ok.json'
import partialActivity from './fixtures/corvus-activity.v1.partial.json'
import { projectWeeklyShipping } from './shippingChart'

function projectFixture(fixture: unknown) {
  const data = activityResponse.parse(fixture)
  if (data.status !== 'ok') throw new Error('Fixture has no activity')
  return projectWeeklyShipping(data)
}

it('projects the full year of dated PR and release values for the chart and table', () => {
  const projection = projectFixture(activity)
  expect(projection.window).toEqual(activity.window)
  expect(projection.definitions).toEqual({
    mergedPullRequests: activity.metrics.pullRequests.merged,
    publishedReleases: activity.metrics.releases,
  })
  expect(projection.rows).toEqual(
    activity.series.pullRequests.weeks.map(
      ({ start, end, complete, current, merged }, index) => ({
        start,
        end,
        complete,
        current,
        mergedPullRequests: merged,
        publishedReleases: activity.series.releases.weeks[index].releases,
      }),
    ),
  )
  expect(projection.rows.some((row) => row.publishedReleases === 0)).toBe(true)
  expect(projection.rows.at(-1)?.current).toBe(true)
})

it('keeps an unavailable release series distinct from observed zero releases', () => {
  const projection = projectFixture(partialActivity)
  expect(projection.series).toContainEqual({
    metric: 'publishedReleases',
    status: 'unavailable',
    reason: 'unreadable',
  })
  expect(projection.rows).toHaveLength(
    partialActivity.series.pullRequests.weeks.length,
  )
  expect(projection.rows.every((row) => row.publishedReleases === null)).toBe(
    true,
  )
})
