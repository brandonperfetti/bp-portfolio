// @vitest-environment node
import type { CollectionConfig } from 'payload'

import { describe, expect, it } from 'vitest'

import { Pages } from '@/collections/Pages'
import { Posts } from '@/collections/Posts'
import { Projects } from '@/collections/Projects'
import { AUTOSAVE_COLLECTIONS } from '@/hooks/corvusEmbeddings'
import { CORVUS_DRAFTED_COLLECTIONS } from '@/lib/ai/chunking'

/**
 * `AUTOSAVE_COLLECTIONS` must match the configs (#581).
 *
 * @remarks The Corvus hook skips an `?autosave=true` request only for these
 * collections. Listing one that does not autosave would let a flagged REST
 * unpublish skip its delete; missing one that does would embed every
 * keystroke batch.
 */
const autosaves = (config: CollectionConfig) => {
  const drafts =
    config.versions && typeof config.versions === 'object'
      ? config.versions.drafts
      : undefined
  return Boolean(drafts && typeof drafts === 'object' && drafts.autosave)
}

describe('AUTOSAVE_COLLECTIONS', () => {
  it.each([
    ['pages', Pages],
    ['posts', Posts],
    ['projects', Projects],
  ] as const)('matches %s’s autosave config', (slug, config) => {
    expect(CORVUS_DRAFTED_COLLECTIONS).toContain(slug)
    expect(AUTOSAVE_COLLECTIONS.has(slug)).toBe(autosaves(config))
  })
})
