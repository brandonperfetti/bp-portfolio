// @vitest-environment node
import { APICallError, embed, RetryError, streamText } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createBposOpenAI, isBposOpenAISpendLimit } from './provider'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('createBposOpenAI', () => {
  it.each([
    [undefined, 'openai'],
    ['', undefined],
    ['   ', 'openai'],
    ['sk-bpos-fixture', 'anthropic'],
    ['sk-bpos-fixture', 'unknown'],
  ])('rejects key %j and chat provider %j', (key, chatProvider) => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-main-fixture')
    expect(createBposOpenAI(key, chatProvider)).toBeNull()
  })

  it('uses the dedicated key for both real SDK call paths', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-main-fixture')
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example.test/v1')
    const outgoing = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json(
        {
          error: {
            code: 'api_key_spend_limit_exceeded',
            message: 'Fixture hard limit',
          },
        },
        { status: 429 },
      ),
    )
    vi.stubGlobal('fetch', outgoing)
    const provider = createBposOpenAI('sk-bpos-fixture', undefined)
    if (!provider) throw new Error('Fixture bpOS provider was refused')

    const onError = vi.fn()
    const response = streamText({
      model: provider('gpt-5.6-luna'),
      prompt: 'fixture chat',
      maxRetries: 0,
      onError,
    })
    await response.consumeStream()
    expect(onError).toHaveBeenCalledOnce()
    expect(isBposOpenAISpendLimit(onError.mock.calls[0]?.[0].error)).toBe(true)
    await expect(
      embed({
        model: provider.embeddingModel('text-embedding-3-small'),
        value: 'fixture embedding',
        maxRetries: 0,
      }),
    ).rejects.toSatisfy(isBposOpenAISpendLimit)

    expect(
      outgoing.mock.calls.map(([url, init]) => [
        url,
        new Headers(init?.headers).get('Authorization'),
      ]),
    ).toEqual([
      ['https://api.openai.com/v1/responses', 'Bearer sk-bpos-fixture'],
      ['https://api.openai.com/v1/embeddings', 'Bearer sk-bpos-fixture'],
    ])
  })
})

function apiError(data: unknown) {
  return new APICallError({
    url: 'https://api.openai.com/v1/responses',
    message: 'Fixture provider error',
    requestBodyValues: {},
    statusCode: 429,
    data,
  })
}

describe('isBposOpenAISpendLimit', () => {
  it.each([
    'api_key_spend_limit_exceeded',
    'project_spend_limit_exceeded',
    'organization_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
    'credit_balance_exhausted',
    'insufficient_quota',
  ])('recognizes %s across the provider error shapes', (code) => {
    expect(isBposOpenAISpendLimit(apiError({ error: { code } }))).toBe(true)
    expect(isBposOpenAISpendLimit({ type: 'error', code })).toBe(true)
    expect(
      isBposOpenAISpendLimit({
        type: 'response.failed',
        response: { error: { code } },
      }),
    ).toBe(true)
  })

  it('recognizes billing type in the SDK’s terminal retry error', () => {
    const error = new RetryError({
      message: 'Fixture retry',
      reason: 'maxRetriesExceeded',
      errors: [apiError({ error: { type: 'insufficient_quota' } })],
    })
    expect(isBposOpenAISpendLimit(error)).toBe(true)
  })

  it.each([
    apiError({ error: { code: 'rate_limit_exceeded' } }),
    apiError(undefined),
    { type: 'response.failed', response: { error: { code: 'server_error' } } },
    new Error('api_key_spend_limit_exceeded'),
    null,
  ])('leaves other errors on the normal failure path', (error) => {
    expect(isBposOpenAISpendLimit(error)).toBe(false)
  })
})
