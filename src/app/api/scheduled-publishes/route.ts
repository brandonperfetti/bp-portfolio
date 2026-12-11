import { NextResponse } from 'next/server'
import { getPayload } from 'payload'

import configPromise from '@payload-config'
import { runBposDeploy } from '@/lib/jobs/bposDeploy'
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
 *
 * Once no schedule is due, the same call runs the bpOS deploy a published
 * change queued (#569), and reports it under `deploys`. Last, so a publish
 * this run carried out is in the build it starts. A failed deploy is retried
 * by a later run and is not a schedule that was not carried out, so the
 * workflow does not read it.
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
    const summary = await runScheduledPublishes(payload)
    let deploys = { failed: 0, succeeded: 0 }
    if (!summary.busy && !summary.more) {
      try {
        deploys = await runBposDeploy(payload)
      } catch (err) {
        // The schedules ran; this run's answer stays theirs. By name only.
        console.error(
          `[bpos] the deploy run stopped (${err instanceof Error ? err.name : 'unknown error'})`,
        )
        deploys = { failed: 1, succeeded: 0 }
      }
    }
    return NextResponse.json({ ok: true, ...summary, deploys })
  } catch (err) {
    console.error('[schedules] the run stopped', err)
    return NextResponse.json(
      { ok: false, error: 'Run failed' },
      { status: 500 },
    )
  }
}
