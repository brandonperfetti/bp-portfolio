// @vitest-environment node
import { expect, it, vi } from 'vitest'

import { createBuildReader } from './client'
import activity from './fixtures/corvus-activity.v1.ok.json'
import shipped from './fixtures/shipped.v1.json'
import { createBuildTools } from './tools'

vi.mock('@vercel/oidc', () => ({
  getVercelOidcToken: async () => 'fixture-staging-identity',
}))

const context = { toolCallId: 'tool-call', messages: [] }

it('returns the bounded shipment fixture with its original provenance', async () => {
  const tools = createBuildTools(
    createBuildReader('production', 'fixture-token', async () =>
      Response.json(shipped),
    ),
  )
  expect(
    await tools.build_recent_shipments.execute?.({ rangeDays: 30 }, context),
  ).toEqual({
    ...shipped,
    sourceUrl: 'https://build.brandonperfetti.com/dashboard?range=30',
  })
})

it('returns only the chartable series and cites the staging window', async () => {
  const tools = createBuildTools(
    createBuildReader('staging', 'fixture-token', async () =>
      Response.json(activity),
    ),
  )
  const output = await tools.build_shipping_activity.execute?.(
    { rangeDays: 365 },
    context,
  )
  expect(output).toMatchObject({
    status: 'ok',
    presentation: 'line',
    sourceUrl:
      'https://staging.build.brandonperfetti.com/dashboard/activity?range=365',
    chart: { window: activity.window, rows: expect.any(Array) },
  })
  expect(output).not.toHaveProperty('series.contributions')
})

it.each(['bar', 'table'] as const)(
  'selects the %s presentation without changing the measured values',
  async (presentation) => {
    const makeTools = () =>
      createBuildTools(
        createBuildReader('production', 'fixture-token', async () =>
          Response.json(activity),
        ),
      )
    const baseline = await makeTools().build_shipping_activity.execute?.(
      { rangeDays: 365 },
      context,
    )
    const output = await makeTools().build_shipping_activity.execute?.(
      { rangeDays: 365, presentation },
      context,
    )
    expect(output).toEqual({ ...baseline, presentation })
  },
)

it('shares the outbound read cap across tools even when calls race', async () => {
  const fetcher = vi.fn(async () => Response.json(shipped))
  const tools = createBuildTools(
    createBuildReader('production', 'fixture-token', fetcher),
  )
  const [first, second] = await Promise.all([
    tools.build_recent_shipments.execute?.({ rangeDays: 30 }, context),
    tools.build_shipping_activity.execute?.({ rangeDays: 365 }, context),
  ])
  expect(first).toEqual({
    ...shipped,
    sourceUrl: 'https://build.brandonperfetti.com/dashboard?range=30',
  })
  expect(second).toEqual({ status: 'unavailable', reason: 'lookup-limit' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('preserves typed upstream failure for the indexed-answer fallback', async () => {
  const failure = { status: 'preparing', reason: 'preparing' }
  const tools = createBuildTools(
    createBuildReader('production', 'fixture-token', async () =>
      Response.json(failure, { status: 503 }),
    ),
  )
  expect(
    await tools.build_shipping_activity.execute?.({ rangeDays: 365 }, context),
  ).toEqual(failure)
})
