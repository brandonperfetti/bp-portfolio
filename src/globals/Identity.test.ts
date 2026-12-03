// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { Identity } from '@/globals/Identity'
import { SITE_OWNER_JOB_TITLE } from '@/lib/identity'

describe('Identity global', () => {
  /**
   * Two places name the current role: this field's default, which a new
   * Identity row starts with, and `SITE_OWNER_JOB_TITLE`, which an empty value
   * falls back to (#495, #494). Pinned equal so a role change cannot move one
   * and leave the other behind. The field default is also a Postgres column
   * default, so changing it needs a migration; CI's migration check
   * (`migrate:create --skip-empty`) catches one left out, not this test.
   */
  it('defaults jobTitle to the same role the empty-value fallback uses', () => {
    const jobTitle = Identity.fields.find(
      (field) => 'name' in field && field.name === 'jobTitle',
    )

    expect(SITE_OWNER_JOB_TITLE).toBe('Senior Frontend Software Engineer')
    expect(jobTitle).toMatchObject({
      type: 'text',
      defaultValue: SITE_OWNER_JOB_TITLE,
    })
  })
})
