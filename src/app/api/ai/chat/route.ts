import {
  convertToModelMessages,
  stepCountIs,
  streamText,
  validateUIMessages,
} from 'ai'
import * as z from 'zod'

import {
  bposPreflight,
  getBposOrigin,
  withBposCors,
} from '@/lib/ai/bpos/origin'
import {
  createBposOpenAI,
  isBposOpenAISpendLimit,
} from '@/lib/ai/bpos/provider'
import { getBposSession } from '@/lib/ai/bpos/session'
import { getConfiguredBuildReader } from '@/lib/ai/build/client'
import { buildToolInstructions, createBuildTools } from '@/lib/ai/build/tools'
import {
  BPOS_REPLY_FORMAT_INSTRUCTION,
  corvusProviderOptions,
  getCorvusModel,
  getCorvusModelId,
} from '@/lib/ai/corvus'
import { embedQuery, getEmbeddingModelId } from '@/lib/ai/embeddings'
import { CHAT_UNAVAILABLE_CODE } from '@/lib/ai/corvusChatFetch'
import { createEmptyReplyFailsafe } from '@/lib/ai/emptyReplyFailsafe'
import { buildGroundedSystem } from '@/lib/ai/groundedSystem'
import { pageContextSchema, resolveHostDocument } from '@/lib/ai/pageContext'
import {
  extractContextQuery,
  extractRetrievalQuery,
  retrieveCorvusContext,
} from '@/lib/ai/retrieval'
import { getViewer } from '@/lib/auth/getViewer'
import {
  getAnonFreeMessageLimit,
  getAuthedChatDailyQuota,
  getAuthedChatRatePerMinute,
  anonIpKeyDigest,
  incrementAnonFreeMessageCount,
  peekAnonFreeMessageCount,
} from '@/lib/security/chatGate'
import {
  getRequestClientIp,
  getSecurityLimits,
  isAllowedRequestSource,
  verifyRequestTurnstileToken,
} from '@/lib/security/guardrails'
import { checkChatLimits, type LimitResult } from '@/lib/security/limiter'
import {
  type LimiterOperation,
  reportLimiterOutage,
} from '@/lib/security/limiterOutage'

export const maxDuration = 60

/**
 * The request body.
 *
 * @remarks `pageContext` (#217 phase 2) is the one addition since `{ messages }`,
 * and it is a reference, not text: `{ collection, id }`, strict, so the page's
 * title and path are read from the CMS and never taken from the client. See
 * `pageContextSchema`.
 */
const bodySchema = z.object({
  messages: z.array(z.unknown()).min(1).max(60),
  pageContext: pageContextSchema.optional(),
})

/**
 * Machine-readable code the client matches on to render the sign-in prompt
 * instead of a generic error (see `CorvusChat.tsx`'s `isSignInRequiredError`).
 */
const SIGN_IN_REQUIRED_CODE = 'sign_in_required'
const CORVUS_RESTING_CODE = 'corvus_resting'

type BposChat = {
  provider: NonNullable<ReturnType<typeof createBposOpenAI>>
  userId: string | null
}

function corvusResting() {
  return Response.json(
    {
      error: 'Corvus is resting. Please try again later.',
      code: CORVUS_RESTING_CODE,
    },
    { status: 503 },
  )
}

/** Restrict the browser preflight to the configured bpOS chat origins. */
export function OPTIONS(req: Request) {
  const origin = getBposOrigin(req, process.env.BPOS_CORVUS_ALLOWED_ORIGINS)
  if (origin) return bposPreflight(origin)
  if (req.headers.has('Origin') && !isAllowedRequestSource(req)) {
    return new Response(null, { status: 403 })
  }
  // Keep the framework's pre-existing OPTIONS response for the main site.
  return new Response(null, {
    status: 204,
    headers: { Allow: 'OPTIONS, POST' },
  })
}

/**
 * Fail closed when the rate-limit store is down (#390): report the outage to
 * Sentry and refuse the request with a 503 the chat UI shows as "temporarily
 * unavailable". Chat never runs unlimited, because every turn spends model
 * tokens.
 *
 * @param error - What the limiter call threw.
 * @param operation - Which limiter call it was.
 * @param redact - The request's client IP and limiter key, kept out of Sentry.
 */
function chatUnavailable(
  error: unknown,
  operation: LimiterOperation,
  redact: readonly string[],
) {
  reportLimiterOutage(error, { surface: 'chat', operation, redact })
  return Response.json(
    {
      error: 'Corvus is temporarily unavailable. Please try again shortly.',
      code: CHAT_UNAVAILABLE_CODE,
    },
    { status: 503 },
  )
}

/**
 * Corvus chat endpoint on the Vercel AI SDK (replaces v3's hand-rolled
 * OpenAI NDJSON streaming).
 *
 * @remarks Security invariants (§9): the system prompt is server-enforced and
 * client-supplied system messages are stripped; input is Zod-validated;
 * limits come from a shared Redis store in staging/prod. Provider keys never
 * reach the client.
 *
 * @remarks Auth soft-gate (#74, folds #18): anonymous visitors get a small
 * cumulative free taste (`getAnonFreeMessageLimit()`, default 3 messages,
 * distributed via Upstash — see `@/lib/security/chatGate`); the (N+1)th
 * anonymous request is rejected here with a `sign_in_required` JSON body
 * BEFORE `streamText` ever runs, never as a stream chunk. Signed-in users
 * skip the free-message gate entirely and are instead keyed by `userId` (not
 * IP) in the existing `checkChatLimits` abuse limiter, at a higher ceiling —
 * every decision is made from server-resolved state (Clerk session, trusted
 * client IP), never from anything in the request body, so a crafted payload
 * cannot claim a lower message count or a fake identity to bypass either
 * gate.
 */
export async function POST(req: Request) {
  const origin = getBposOrigin(req, process.env.BPOS_CORVUS_ALLOWED_ORIGINS)
  if (!origin) return runCorvusChat(req)
  if (
    origin === 'https://bp-os-preview.vercel.app' ||
    process.env.CORVUS_DISABLE_CHAT === 'true'
  ) {
    return withBposCors(corvusResting(), origin)
  }

  const provider = createBposOpenAI(
    process.env.BPOS_CORVUS_OPENAI_API_KEY,
    process.env.AI_CHAT_PROVIDER,
  )
  if (!provider) return withBposCors(corvusResting(), origin)

  const session = await getBposSession(req, origin, {
    expectedIssuer: process.env.BPOS_CORVUS_CLERK_ISSUER,
    publishableKey: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
    secretKey: process.env.CLERK_SECRET_KEY,
  })
  if (session.kind === 'invalid') {
    return withBposCors(
      Response.json(
        { error: 'Please sign in to continue.', code: SIGN_IN_REQUIRED_CODE },
        { status: 401 },
      ),
      origin,
    )
  }
  const userId = session.kind === 'authenticated' ? session.userId : null
  return withBposCors(await runCorvusChat(req, { provider, userId }), origin)
}

async function runCorvusChat(req: Request, bpos?: BposChat) {
  if (process.env.CORVUS_DISABLE_CHAT === 'true') {
    return Response.json(
      { error: 'Chat is temporarily disabled.' },
      { status: 503 },
    )
  }

  if (!bpos && !isAllowedRequestSource(req)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const limits = getSecurityLimits()
  const ip = getRequestClientIp(req)
  const viewer = bpos
    ? { isAuthenticated: Boolean(bpos.userId), userId: bpos.userId }
    : await getViewer()

  // Abuse limiter (unchanged mechanism, `checkChatLimits`): signed-in
  // requests are keyed by userId at a higher ceiling instead of sharing an
  // IP-keyed bucket with every other visitor behind the same NAT/proxy.
  const authedViewer =
    viewer.isAuthenticated && viewer.userId ? viewer.userId : null
  // Anonymous limiter keys carry an HMAC digest of the IP, never the raw
  // address — Redis retains no personal identifier (chatGate hashes its own
  // keys the same way).
  const limiterKey = authedViewer
    ? `user:${authedViewer}`
    : `ip:${anonIpKeyDigest(ip)}`
  const limiterPerMinute = authedViewer
    ? getAuthedChatRatePerMinute()
    : limits.chatRatePerMinute
  const limiterPerDay = authedViewer
    ? getAuthedChatDailyQuota()
    : Number(process.env.CORVUS_CHAT_DAILY_QUOTA) || 0

  // The digest too: chatGate's Redis key carries it without the `ip:` prefix.
  const redact = [ip, anonIpKeyDigest(ip), limiterKey]

  let limit: LimitResult
  try {
    limit = await checkChatLimits(limiterKey, limiterPerMinute, limiterPerDay)
  } catch (error) {
    return chatUnavailable(error, 'checkChatLimits', redact)
  }
  if (!limit.allowed) {
    const retryAfter = Math.max(
      1,
      Math.ceil((limit.resetAt - Date.now()) / 1000),
    )
    return Response.json(
      { error: 'Rate limit exceeded. Please slow down.' },
      {
        status: 429,
        headers: {
          'Retry-After': String(retryAfter),
          'X-RateLimit-Limit': String(limit.limit),
          'X-RateLimit-Remaining': String(limit.remaining),
          'X-RateLimit-Reset': String(Math.ceil(limit.resetAt / 1000)),
        },
      },
    )
  }

  // Anon free-message gate (#74, folds #18): a CUMULATIVE per-IP count,
  // distinct from the per-minute/per-day abuse limiter above. Checked early
  // (peek only, no increment) so an already-gated visitor doesn't pay for
  // body parsing or a Turnstile round-trip. Signed-in visitors never touch
  // this — they skip straight past.
  const isAnon = !authedViewer
  const anonFreeLimit = getAnonFreeMessageLimit()
  const checkAnonymousAllowance = async () => {
    let freeCount: number
    try {
      freeCount = await peekAnonFreeMessageCount(ip)
    } catch (error) {
      return chatUnavailable(error, 'peekAnonFreeMessageCount', redact)
    }
    if (freeCount >= anonFreeLimit) {
      return Response.json(
        {
          error:
            "You've used your free Corvus messages — sign in to keep chatting.",
          code: SIGN_IN_REQUIRED_CODE,
        },
        { status: 401 },
      )
    }
    return null
  }
  if (isAnon) {
    const denied = await checkAnonymousAllowance()
    if (denied) return denied
  }

  let raw: unknown
  let parsedBody: z.infer<typeof bodySchema>
  try {
    raw = await req.json()
    parsedBody = bodySchema.parse(raw)
  } catch {
    return Response.json({ error: 'Invalid request body.' }, { status: 400 })
  }

  // Bot gate behind its own arm switch (Turnstile rollout decision,
  // 2026-08-10): the client flow ships wired but chat only ENFORCES when
  // TURNSTILE_PROTECT_CHAT === 'true' alongside the secret. Rationale:
  // chat's worst case is already bounded by per-IP + daily limits and
  // token ceilings, while Turnstile's failure mode (privacy blockers
  // eating the script) would break the site's signature feature for real
  // visitors — so enforcement waits for observed abuse, one env flip away.
  // Keep TURNSTILE_PROTECT_CHAT and NEXT_PUBLIC_TURNSTILE_PROTECT_CHAT in
  // lockstep: server-on/client-off 403s every message.
  //
  // bpOS-origin requests (#573) run this same check, with no exemption
  // (#658, Brandon 2026-12-29). bpOS sends no token until
  // brandonperfetti/bp-os#2 ships; then it renders the same widget and sends
  // its own `turnstileToken`. So arming chat also needs bp-os#2 live on
  // bpOS, and this deployment's widget allowing the bpOS hostnames
  // (docs/AI.md § Guardrails). Arm it before that and every bpOS chat,
  // signed-in ones included, gets this 403.
  if (process.env.TURNSTILE_PROTECT_CHAT === 'true') {
    const token = (raw as { turnstileToken?: unknown })?.turnstileToken
    const turnstile = await verifyRequestTurnstileToken({
      token: typeof token === 'string' ? token : '',
      ip,
    })
    if (!turnstile.ok) {
      return Response.json(
        { error: 'Verification failed. Please refresh and try again.' },
        { status: 403 },
      )
    }
  }

  let messages
  try {
    messages = await validateUIMessages({ messages: parsedBody.messages })
  } catch {
    return Response.json({ error: 'Invalid message format.' }, { status: 400 })
  }

  // The server applies its own system prompt and obtains fresh tool results.
  // A returned UI message is client-controlled on its next trip to the server.
  const userFacing = messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      ...message,
      parts: message.parts.filter(
        (part) =>
          part.type !== 'dynamic-tool' && !part.type.startsWith('tool-'),
      ),
    }))

  // Enforce the configured conversation-size limits (fresh-eyes review
  // 2026-08, finding m2 — these env knobs existed but were never read):
  // cap the window to the most recent maxMessages, reject oversized
  // individual messages, and use the tunable completion-token ceiling.
  const windowed = userFacing.slice(-limits.maxMessages)
  const oversized = windowed.some((m) =>
    m.parts.some(
      (part) =>
        part.type === 'text' && part.text.length > limits.maxMessageChars,
    ),
  )
  if (oversized) {
    return Response.json(
      {
        error: `Messages are limited to ${limits.maxMessageChars} characters.`,
      },
      { status: 413 },
    )
  }

  // Fail closed if the shared anonymous counter cannot record a turn.
  const chargeAnonymousTurn = async () => {
    try {
      await incrementAnonFreeMessageCount(ip)
      return null
    } catch (error) {
      return chatUnavailable(error, 'incrementAnonFreeMessageCount', redact)
    }
  }
  // Preserve the main-site gate's placement. bpOS can still return a
  // provider-limit rejection during retrieval, so it charges after that.
  if (isAnon && !bpos) {
    const failed = await chargeAnonymousTurn()
    if (failed) return failed
  }

  // Retrieval grounding (#82) runs after the request and identity guards,
  // immediately before streaming. One awaited vector round-trip, so it lands on
  // time-to-first-token rather than inside the stream, inside maxDuration.
  //
  // Dark by construction. `retrieveCorvusContext` can never reject — kill
  // switch, provider outage, empty table, or a query that simply misses all
  // return [] — and `buildGroundedSystem([])` returns CORVUS_SYSTEM_PROMPT
  // BYTE-IDENTICAL, so the worst case of this whole feature is exactly the
  // behavior that shipped before it. `CORVUS_DISABLE_RETRIEVAL=true` is the
  // one-flag revert, short-circuiting before the embed call.
  //
  // `viewer.isAuthenticated` (not the userId-bearing `authedViewer` the
  // limiter keys on) is the gating input, because that is the exact argument
  // `canAccess` takes: a signed-in visitor may be grounded on gated bodies,
  // an anonymous one may not, and the filter is enforced in SQL.
  //
  // The host page (#217 phase 2) resolves alongside it, under the same
  // contract: `resolveHostDocument` never rejects, and every failure — no
  // reference, an unknown or draft id, a gated post this viewer may not read,
  // a slow lookup — is `null`, which leaves the prompt exactly as a `/corvus`
  // turn builds it. The same `viewer.isAuthenticated` decides the gated case.
  //
  // A follow-up (#560) also hands over the previous user turn plus the latest
  // one. Retrieval searches it only when the latest turn's own window has
  // empty slots, and only to fill them, under the same gate.
  let bposAtSpendLimit = false
  const embedBposQuery: typeof embedQuery = async (value, options) => {
    if (!bpos || bposAtSpendLimit) throw new Error('bpOS embedding unavailable')
    try {
      return await embedQuery(value, {
        ...options,
        model: bpos.provider.embeddingModel(getEmbeddingModelId()),
        maxRetries: 0,
      })
    } catch (error) {
      bposAtSpendLimit = isBposOpenAISpendLimit(error)
      // Retrieval logs its errors. Keep provider details and credentials out.
      throw new Error('bpOS embedding unavailable')
    }
  }
  const [snippets, hostDocument] = await Promise.all([
    retrieveCorvusContext({
      query: extractRetrievalQuery(windowed),
      contextQuery: extractContextQuery(windowed),
      isAuthenticated: viewer.isAuthenticated,
      ...(bpos && { embed: embedBposQuery }),
    }),
    resolveHostDocument(parsedBody.pageContext, {
      isAuthenticated: viewer.isAuthenticated,
    }),
  ])

  if (bposAtSpendLimit) return corvusResting()
  if (isAnon && bpos) {
    // Another request may have spent the last free turn during retrieval.
    const denied = await checkAnonymousAllowance()
    if (denied) return denied
    const failed = await chargeAnonymousTurn()
    if (failed) return failed
  }

  // Empty-reply fail-safe (#138), applied here and nowhere else. On the
  // Responses API the model's hidden reasoning is billed against the same
  // `maxOutputTokens` allowance as the visible answer, so a turn that needs
  // to think can spend the whole budget reasoning and finish `length` with
  // nothing rendered. The transform supplies retry text for an empty
  // length-limited step or an empty answer after a tool call, and logs those
  // fallbacks along with non-stop finishes. The model budget stays the same.
  const buildReader = getConfiguredBuildReader()
  const buildTools = buildReader ? createBuildTools(buildReader) : undefined
  // bpOS currently renders text only. The Portfolio chat renders tool results.
  const rendersNativeBuildActivity = !bpos
  // The main-site system text is the same bytes as before #622: the
  // reply-format line is added for a bpOS origin only.
  const system = [
    buildGroundedSystem(snippets, hostDocument),
    ...(buildTools ? [buildToolInstructions(rendersNativeBuildActivity)] : []),
    ...(bpos ? [BPOS_REPLY_FORMAT_INSTRUCTION] : []),
  ].join('\n\n')
  const result = streamText({
    model: bpos ? bpos.provider(getCorvusModelId()) : getCorvusModel(),
    ...(bpos && {
      maxRetries: 0,
      // The legacy default may log a provider response. bpOS maps stream
      // failures through its own public error handler below.
      onError: () => {},
    }),
    system,
    messages: await convertToModelMessages(windowed),
    ...(buildTools && {
      tools: buildTools,
      abortSignal: req.signal,
      stopWhen: stepCountIs(2),
      // After a tool step, the remaining model step must produce the answer.
      prepareStep: ({ stepNumber }: { stepNumber: number }) =>
        stepNumber > 0 ? { toolChoice: 'none' as const } : undefined,
    }),
    maxOutputTokens: limits.maxCompletionTokens,
    // Reasoning-effort cap (#138 option 2, Brandon 2026-09-11). The other
    // half of the same budget: hidden reasoning is billed against
    // `maxOutputTokens` above, so capping the thinking is what leaves room
    // for the answer. `corvusProviderOptions` sends the effort only when the
    // env-selected model is a reasoning model, so the cap is a no-op on
    // `gpt-5-chat*`, on `gpt-4o`, and on the Anthropic path. The budget is
    // NOT moved here — raising it is #138 option 1, a separate decision.
    // The same object carries `store: false` on every turn (#366, Brandon
    // 2026-11-18), so OpenAI is never asked to keep what a visitor typed.
    providerOptions: corvusProviderOptions(limits.reasoningEffort),
    experimental_transform: createEmptyReplyFailsafe(),
  })

  if (!bpos) return result.toUIMessageStreamResponse()
  return result.toUIMessageStreamResponse({
    onError: (error) =>
      isBposOpenAISpendLimit(error)
        ? CORVUS_RESTING_CODE
        : 'Corvus could not finish this response. Please try again.',
  })
}
