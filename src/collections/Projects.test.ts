// @vitest-environment node
import type { Field, PayloadRequest } from 'payload'

import { describe, expect, it } from 'vitest'

import {
  isGitHubRepositoryUrl,
  Projects,
  validateRepository,
} from '@/collections/Projects'

/**
 * Field and rule pins for the Projects case-study fields (#567).
 *
 * @remarks Asserts the exported config and the validator rather than booting
 * Payload: the migration and `payload-types.ts` are generated from this object,
 * and the validator is a plain function Payload calls on save.
 */
const findField = (name: string): Field | undefined =>
  Projects.fields.find((field) => 'name' in field && field.name === name)

// The validator, and Payload's own text check it calls first, read only these
// from Payload's options bag.
const validationOptions = () =>
  ({
    name: 'repository',
    req: {
      payload: { config: {} },
      t: (key: string) => key,
    } as unknown as PayloadRequest,
    required: false,
    siblingData: {},
  }) as never

describe('Projects case-study fields (#567)', () => {
  it('adds caseStudy, repository and coverImage, none of them required', () => {
    expect(findField('caseStudy')).toMatchObject({ type: 'richText' })
    expect(findField('repository')).toMatchObject({ type: 'text' })
    expect(findField('coverImage')).toMatchObject({
      type: 'upload',
      relationTo: 'media',
    })
    for (const name of ['caseStudy', 'repository', 'coverImage']) {
      expect(findField(name)).not.toHaveProperty('required', true)
    }
  })

  it('keeps link as its own field beside repository', () => {
    expect(findField('link')).toMatchObject({ type: 'text' })
  })

  it('keeps anonymous read access', () => {
    const read = Projects.access?.read as unknown as (args: {
      req: { user: null }
    }) => unknown
    expect(read({ req: { user: null } })).toBe(true)
  })
})

describe('repository validation (#567)', () => {
  it.each([
    'https://github.com/brandonperfetti/bp-portfolio',
    'https://github.com/brandonperfetti/agent-working-agreements',
    'https://github.com/a/b',
    'https://github.com/Some-Org/repo.name_v2',
    'https://github.com/a1-b2-c3/.github',
  ])('accepts %s', (value) => {
    expect(isGitHubRepositoryUrl(value)).toBe(true)
    expect(validateRepository(value, validationOptions())).toBe(true)
  })

  it.each([
    ['http, not https', 'http://github.com/owner/repo'],
    ['another host', 'https://gitlab.com/owner/repo'],
    ['www', 'https://www.github.com/owner/repo'],
    ['upper-case host', 'https://GitHub.com/owner/repo'],
    ['an owner alone', 'https://github.com/owner'],
    ['a trailing slash', 'https://github.com/owner/repo/'],
    ['a .git suffix', 'https://github.com/owner/repo.git'],
    ['a deeper path', 'https://github.com/owner/repo/tree/main'],
    ['a query', 'https://github.com/owner/repo?tab=readme'],
    ['a fragment', 'https://github.com/owner/repo#readme'],
    ['a dot repository', 'https://github.com/owner/..'],
    ['a leading-hyphen owner', 'https://github.com/-owner/repo'],
    ['a trailing-hyphen owner', 'https://github.com/owner-/repo'],
    ['a double-hyphen owner', 'https://github.com/own--er/repo'],
    ['a 40-character owner', `https://github.com/${'a'.repeat(40)}/repo`],
    ['a bare owner/repo', 'owner/repo'],
    ['a slashless scheme', 'https:github.com/owner/repo'],
    ['surrounding space', ' https://github.com/owner/repo'],
    ['a javascript: URL', 'javascript:alert(1)'],
  ])('refuses %s', (_label, value) => {
    expect(isGitHubRepositoryUrl(value)).toBe(false)
    expect(validateRepository(value, validationOptions())).toEqual(
      expect.stringContaining('https://github.com/owner/repo'),
    )
  })

  it('accepts a 39-character owner, GitHub’s limit', () => {
    expect(
      isGitHubRepositoryUrl(`https://github.com/${'a'.repeat(39)}/repo`),
    ).toBe(true)
  })

  it.each([undefined, null, ''])('lets an empty value (%s) save', (value) => {
    expect(validateRepository(value, validationOptions())).toBe(true)
  })

  it('refuses a non-string value rather than storing its string form', () => {
    expect(
      validateRepository(
        ['https://github.com/owner/repo'] as never,
        validationOptions(),
      ),
    ).toBe('Use a single https://github.com/<owner>/<repo> address.')
  })
})
