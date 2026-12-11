import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Who may start the schedule runner, and what it tells them (#510). What a run
 * does is `evals/scheduled-publishes-integration.test.ts`.
 */
const mocks = vi.hoisted(() => ({
  deploy: vi.fn(),
  getPayload: vi.fn(),
  run: vi.fn(),
}))

vi.mock('payload', () => ({ getPayload: mocks.getPayload }))
vi.mock('@/lib/jobs/scheduledPublishes', () => ({
  runScheduledPublishes: mocks.run,
}))
vi.mock('@/lib/jobs/bposDeploy', () => ({ runBposDeploy: mocks.deploy }))

import * as route from '@/app/api/scheduled-publishes/route'

const SECRET = 'test-schedule-secret'
const SUMMARY = {
  busy: false,
  failed: 1,
  interrupted: 0,
  invalid: 0,
  missed: 2,
  more: false,
  succeeded: 3,
}

const DEPLOYS = { failed: 0, succeeded: 1 }
const NO_DEPLOY = { failed: 0, succeeded: 0 }

const post = (
  authorization?: string,
  url = 'https://example.test/api/scheduled-publishes',
  body?: string,
) =>
  route.POST(
    new Request(url, {
      method: 'POST',
      headers: authorization === undefined ? {} : { authorization },
      body,
    }),
  )

beforeEach(() => {
  vi.stubEnv('SCHEDULE_RUNNER_SECRET', SECRET)
  vi.stubEnv('CMS_REVALIDATE_SECRET', 'another-secret')
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.getPayload.mockResolvedValue({})
  mocks.run.mockResolvedValue(SUMMARY)
  mocks.deploy.mockResolvedValue(DEPLOYS)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/scheduled-publishes', () => {
  it.each([
    ['nothing', undefined],
    ['an empty header', ''],
    ['a wrong secret', 'Bearer nope'],
    ['no secret', 'Bearer'],
    ['an empty secret', 'Bearer '],
    ['the secret under another scheme', `Basic ${SECRET}`],
    ['the bare secret', SECRET],
    ['another route’s secret', 'Bearer another-secret'],
    ['the secret and more', `Bearer ${SECRET}x`],
  ])('refuses %s before it touches Payload', async (_, authorization) => {
    const res = await post(authorization)

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' })
    expect(mocks.getPayload).not.toHaveBeenCalled()
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it.each([undefined, ''])(
    'refuses everyone while the secret is %j',
    async (unset) => {
      vi.stubEnv('SCHEDULE_RUNNER_SECRET', unset)

      for (const value of ['Bearer ', 'Bearer undefined', `Bearer ${SECRET}`]) {
        expect((await post(value)).status).toBe(401)
      }
      expect(mocks.run).not.toHaveBeenCalled()
    },
  )

  it('refuses the secret anywhere but in the header', async () => {
    const res = await post(
      undefined,
      `https://example.test/api/scheduled-publishes?secret=${SECRET}`,
      JSON.stringify({ secret: SECRET }),
    )

    expect(res.status).toBe(401)
    expect(mocks.run).not.toHaveBeenCalled()
  })

  it('runs once, and answers with the counts', async () => {
    const res = await post(`Bearer ${SECRET}`)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      ...SUMMARY,
      deploys: DEPLOYS,
    })
    expect(mocks.run).toHaveBeenCalledTimes(1)
    expect(mocks.deploy).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['more schedules are due', { more: true }],
    ['another run holds the queue', { busy: true }],
  ])('leaves the bpOS deploy for later while %s (#569)', async (_, state) => {
    mocks.run.mockResolvedValue({ ...SUMMARY, ...state })

    const res = await post(`Bearer ${SECRET}`)

    expect(await res.json()).toEqual({
      ok: true,
      ...SUMMARY,
      ...state,
      deploys: NO_DEPLOY,
    })
    expect(mocks.deploy).not.toHaveBeenCalled()
  })

  it('keeps the schedules’ answer when the bpOS deploy run stops, naming no reason', async () => {
    mocks.deploy.mockRejectedValue(
      new Error('https://api.vercel.com/v1/integrations/deploy/secret'),
    )
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    const res = await post(`Bearer ${SECRET}`)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      ...SUMMARY,
      deploys: { failed: 1, succeeded: 0 },
    })
    expect(JSON.stringify(log.mock.calls)).not.toContain('vercel')
    log.mockRestore()
  })

  it('lets nothing in the request choose what runs', async () => {
    const payload = {}
    mocks.getPayload.mockResolvedValue(payload)
    await post(
      `Bearer ${SECRET}`,
      'https://example.test/api/scheduled-publishes?allQueues=true&limit=99',
      JSON.stringify({ task: 'other', where: {} }),
    )

    expect(mocks.run).toHaveBeenCalledTimes(1)
    expect(mocks.run.mock.calls[0]).toHaveLength(1)
    expect(mocks.run.mock.calls[0][0]).toBe(payload)
  })

  it.each(['getPayload', 'run'] as const)(
    'answers a run that stopped without its reason, which goes to the log (%s)',
    async (at) => {
      const err = new Error('relation "payload_jobs" at db.internal')
      mocks[at].mockRejectedValue(err)
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})

      const res = await post(`Bearer ${SECRET}`)

      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ ok: false, error: 'Run failed' })
      expect(log.mock.calls).toEqual([['[schedules] the run stopped', err]])
      log.mockRestore()
    },
  )

  it('answers POST only, so nothing that merely follows a link starts it', () => {
    expect(Object.keys(route).filter((name) => /^[A-Z]+$/.test(name))).toEqual([
      'POST',
    ])
  })
})
