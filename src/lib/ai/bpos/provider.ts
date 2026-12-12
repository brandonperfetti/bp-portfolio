import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai'
import { APICallError, RetryError } from 'ai'

const OPENAI_SPEND_LIMIT_CODES = new Set<string>([
  'api_key_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'credit_balance_exhausted',
  'insufficient_quota',
])

/**
 * Build the provider shared by the bpOS chat and retrieval calls.
 *
 * @remarks Explicit credentials and the OpenAI endpoint keep this provider
 * independent of the main site's SDK credential and endpoint defaults.
 */
export function createBposOpenAI(
  apiKey: string | undefined,
  chatProvider: string | undefined,
): OpenAIProvider | null {
  const key = apiKey?.trim()
  if (!key || (chatProvider || 'openai').toLowerCase() !== 'openai') {
    return null
  }
  return createOpenAI({ apiKey: key, baseURL: 'https://api.openai.com/v1' })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Identify spend or credit exhaustion from the dedicated OpenAI provider.
 *
 * @remarks The SDK surfaces HTTP and early stream errors as APICallError
 * and can wrap exhausted retries in RetryError. Later Responses stream
 * errors carry their code directly or under response.error. Call this only
 * on bpOS provider errors. A transient rate-limit response is separate.
 */
export function isBposOpenAISpendLimit(error: unknown): boolean {
  const terminal = RetryError.isInstance(error) ? error.lastError : error
  const data = asRecord(
    APICallError.isInstance(terminal) ? terminal.data : terminal,
  )
  const details =
    data?.type === 'response.failed'
      ? asRecord(asRecord(data.response)?.error)
      : (asRecord(data?.error) ?? data)
  return (
    (typeof details?.code === 'string' &&
      OPENAI_SPEND_LIMIT_CODES.has(details.code)) ||
    details?.type === 'insufficient_quota'
  )
}
