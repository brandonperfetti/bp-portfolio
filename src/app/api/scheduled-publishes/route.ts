import { NextResponse } from 'next/server'
import { getPayload } from 'payload'

import configPromise from '@payload-config'
import { runScheduledPublishes } from '@/lib/jobs/scheduledPublishes'
import { isValidSecret } from '@/lib/security/timingSafeSecret'

export const maxDuration = 60

/**
 * Run the next scheduled publish or unpublish that is due (#510).
 *
 * @remarks The app has no other clock for Payload's queue. A caller on one
 * (`.github/workflows/scheduled-publishes.yml`) posts here with
 * `SCHEDULE_RUNNER_SECRET` as a bearer token, and again while `more` is true.
 * The secret is this route's own: it opens nothing else, and no other secret
 * opens this. While it is unset the route refuses everyone, so nothing runs
 * until the owner sets it.
 *
 * Reads nothing from the request but that header, and answers in counts: the
 * workflow's log is public. What failed and why is on the job and in the server
 * log.
 */
export async function POST(request: Request) {
  const [scheme, token] = (request.headers.get('authorization') ?? '').split(
    ' ',
  )
  if (
    scheme !== 'Bearer' ||
    !isValidSecret(token, process.env.SCHEDULE_RUNNER_SECRET)
  ) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized' },
      { status: 401 },
    )
  }

  try {
    const payload = await getPayload({ config: configPromise })
    return NextResponse.json({
      ok: true,
      ...(await runScheduledPublishes(payload)),
    })
  } catch (err) {
    console.error('[schedules] the run stopped', err)
    return NextResponse.json(
      { ok: false, error: 'Run failed' },
      { status: 500 },
    )
  }
}
