import { createClerkClient } from '@clerk/nextjs/server'

import type { BposOrigin } from './origin'

interface BposClerkConfig {
  expectedIssuer: string | undefined
  publishableKey: string | undefined
  secretKey: string | undefined
}

type BposSession =
  | { kind: 'anonymous' }
  | { kind: 'invalid' }
  | { kind: 'authenticated'; userId: string }

/**
 * Verify only the bearer on an already allowlisted bpOS chat request.
 *
 * @remarks The deployment supplies its own Clerk instance's keys and exact
 * Frontend API issuer. Clerk's authenticated Backend API supplies the signing
 * keys. The session verifier rejects other token types and treats pending
 * sessions as signed out. The request's cookies and the token's unverified
 * claims supply neither configuration nor identity.
 */
export async function getBposSession(
  request: Request,
  origin: BposOrigin,
  { expectedIssuer, publishableKey, secretKey }: BposClerkConfig,
): Promise<BposSession> {
  const authorization = request.headers.get('Authorization')
  if (authorization === null) return { kind: 'anonymous' }

  // A compact JWT permits exactly three base64url segments. In particular,
  // an empty, malformed, or combined Authorization header fails closed.
  const token = /^Bearer +([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(authorization)?.[1]
  if (!token || !expectedIssuer || !publishableKey || !secretKey) {
    return { kind: 'invalid' }
  }

  try {
    const clerk = createClerkClient({
      apiUrl: 'https://api.clerk.com',
      publishableKey,
      secretKey,
      telemetry: { disabled: true },
    })
    const bearerRequest = new Request(new URL('/api/ai/chat', request.url), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Origin: origin },
    })
    const state = await clerk.authenticateRequest(bearerRequest, {
      acceptsToken: 'session_token',
      authorizedParties: [origin],
      issuer: expectedIssuer,
      clockSkewInMs: 0,
    })
    const auth = state.toAuth()
    if (
      !auth?.userId ||
      !auth.sessionId ||
      auth.sessionClaims?.iss !== expectedIssuer ||
      auth.sessionClaims.azp !== origin
    ) {
      return { kind: 'invalid' }
    }
    return { kind: 'authenticated', userId: auth.userId }
  } catch {
    return { kind: 'invalid' }
  }
}
