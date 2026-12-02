// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { Identity } from '@/globals/Identity'

describe('Identity global', () => {
  /**
   * The default is also a Postgres column default, so it only ever reaches a
   * newly created Identity row (#495). Pinned here so a copy edit to the field
   * cannot land without the migration that moves the column default with it.
   */
  it('defaults jobTitle to the current role', () => {
    const jobTitle = Identity.fields.find(
      (field) => 'name' in field && field.name === 'jobTitle',
    )

    expect(jobTitle).toMatchObject({
      type: 'text',
      defaultValue: 'Senior Frontend Software Engineer',
    })
  })
})
