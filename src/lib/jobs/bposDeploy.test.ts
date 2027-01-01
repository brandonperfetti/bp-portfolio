import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BPOS_DEPLOY_RETRIES,
  BposDeployError,
  bposDeployHookUrl,
  bposDeployTask,
  callBposDeployHook,
  queueBposDeploy,
} from '@/lib/jobs/bposDeploy'

/**
 * The bpOS deploy call and task (#569). The queue's debounce over a real
 * database is `evals/bpos-deploy-integration.test.ts`.
 */
const URL_ = 'https://api.vercel.com/v1/integrations/deploy/prj_x/hook-secret'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('bposDeployHookUrl', () => {
  it.each([undefined, '', '   '])('reads %j as unset', (value) => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', value)
    expect(bposDeployHookUrl()).toBeNull()
  })

  it('returns the configured hook', () => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', ` ${URL_} `)
    expect(bposDeployHookUrl()).toBe(URL_)
  })
})

describe('callBposDeployHook', () => {
  it('posts once, without following a redirect', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 201 }))

    await callBposDeployHook(URL_, fetchImpl as unknown as typeof fetch)

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]).toEqual([
      URL_,
      expect.objectContaining({ method: 'POST', redirect: 'manual' }),
    ])
  })

  it.each([
    ['a refusal', async () => new Response('no', { status: 404 }), '404'],
    ['a redirect', async () => new Response(null, { status: 307 }), '307'],
    [
      'a network error naming the host',
      async () => {
        throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND ${URL_}`)
      },
      'could not be reached',
    ],
    [
      'a timeout',
      async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError')
      },
      'did not answer',
    ],
  ])('fails on %s without naming the URL', async (_, answer, said) => {
    const call = callBposDeployHook(
      URL_,
      vi.fn(answer) as unknown as typeof fetch,
    )

    const error = await call.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(BposDeployError)
    expect((error as Error).message).toContain(said)
    expect(JSON.stringify(error)).not.toContain('hook-secret')
    expect(String((error as Error).stack)).not.toContain('hook-secret')
    expect((error as Error).message).not.toContain('vercel')
  })
})

describe('bposDeployTask', () => {
  it('is retried a bounded number of times', () => {
    expect(bposDeployTask.retries).toBe(BPOS_DEPLOY_RETRIES)
    expect(BPOS_DEPLOY_RETRIES).toBeGreaterThan(0)
    expect(BPOS_DEPLOY_RETRIES).toBeLessThanOrEqual(5)
  })

  it('completes without a call once the hook has been unset', async () => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', '')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const handler = bposDeployTask.handler as (
      args: unknown,
    ) => Promise<unknown>

    expect(await handler({})).toEqual({ output: { sent: false } })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('throws what Payload stores on the job when the call fails', async () => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', URL_)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('', { status: 500 }),
    )
    const handler = bposDeployTask.handler as (
      args: unknown,
    ) => Promise<unknown>

    await expect(handler({})).rejects.toThrow(
      'The bpOS deploy hook answered 500.',
    )
  })
})

describe('queueBposDeploy', () => {
  it('touches no database while the hook is unset', async () => {
    vi.stubEnv('BPOS_DEPLOY_HOOK_URL', undefined)
    const transaction = vi.fn()
    const payload = { db: { drizzle: { transaction } } }

    expect(await queueBposDeploy(payload as never)).toBe(false)
    expect(transaction).not.toHaveBeenCalled()
  })

  describe('picks the transaction the job is written in', () => {
    const setUp = (outcome = 'queued') => {
      vi.stubEnv('BPOS_DEPLOY_HOOK_URL', 'https://example.test/hook')
      const tx = {
        execute: vi.fn(async () => ({ rows: [{ id: 1 }] })),
      }
      const run = async (fn: (t: typeof tx) => unknown) => fn(tx)
      const own = vi.fn(run)
      const saveExecute = vi.fn(async () => ({ rows: [{ outcome }] }))
      const saveTransaction = vi.fn()
      const payload = {
        db: {
          drizzle: { transaction: own },
          sessions: {
            s1: { db: { execute: saveExecute, transaction: saveTransaction } },
          },
        },
      }
      return { own, payload, saveExecute, saveTransaction }
    }

    it("joins the save's open transaction in one block, with no savepoint", async () => {
      const { own, payload, saveExecute, saveTransaction } = setUp()

      expect(
        await queueBposDeploy(payload as never, {
          transactionID: Promise.resolve('s1'),
        }),
      ).toBe(true)

      // The block, then the read of its outcome.
      expect(saveExecute).toHaveBeenCalledTimes(2)
      expect(saveTransaction).not.toHaveBeenCalled()
      expect(own).not.toHaveBeenCalled()
    })

    it.each([
      ['joined', false],
      ['queued', true],
    ])('answers %s from the block', async (outcome, queued) => {
      const { payload } = setUp(outcome)
      expect(
        await queueBposDeploy(payload as never, { transactionID: 's1' }),
      ).toBe(queued)
    })

    it('throws when the block records a failure, for the hook to log', async () => {
      const { payload } = setUp('failed')
      await expect(
        queueBposDeploy(payload as never, { transactionID: 's1' }),
      ).rejects.toThrow('the bpOS queue statement failed')
    })

    it.each([
      ['no transaction', undefined],
      ['a transaction that has ended', 'gone'],
    ])('uses one of its own for a save with %s', async (_, id) => {
      const { own, payload, saveExecute } = setUp()

      await queueBposDeploy(payload as never, { transactionID: id })

      expect(own).toHaveBeenCalledTimes(1)
      expect(saveExecute).not.toHaveBeenCalled()
    })
  })
})
