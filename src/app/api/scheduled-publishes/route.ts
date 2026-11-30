import { NextResponse } from 'next/server'
import { getPayload } from 'payload'

import configPromise from '@payload-config'
import { runScheduledPublishes } from '@/lib/jobs/scheduledPublishes'
import { isValidSecret } from '@/lib/security/timingSafeSecret'

export const maxDuration = 300

/**
 * Run the scheduled publishes and unpublishes that are due (#510).
 *
 * @remarks Nothing else in the app runs Payload's queue. A caller on a clock
 * (`.github/workflows/scheduled-publishes.yml`) posts here with
 * `SCHEDULE_RUNNER_SECRET` as a bearer token. The secret is this route's own:
 * it opens nothing else, and no other secret opens this. While it is unset the
 * route refuses everyone, so nothing runs until the owner sets it.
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

  const payload = await getPayload({ config: configPromise })
  try {
    return NextResponse.json({
      ok: true,
      ...(await runScheduledPublishes(payload)),
    })
  } catch (err) {
    payload.logger.error({ err, msg: '[schedules] the run stopped' })
    return NextResponse.json(
      { ok: false, error: 'Run failed' },
      { status: 500 },
    )
  }
}
