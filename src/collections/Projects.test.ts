// @vitest-environment node
import type { Field, PayloadRequest } from 'payload'

import { describe, expect, it } from 'vitest'

import {
  emptyCaseStudyToNull,
  emptyRepositoryToNull,
  isGitHubRepositoryUrl,
  Projects,
  validateRepository,
} from '@/collections/Projects'
import { refuseDraftWithoutTransaction } from '@/hooks/refuseDraftWithoutTransaction'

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

  it('binds the repository validator and the empty-to-null hook', () => {
    expect(findField('repository')).toMatchObject({
      validate: validateRepository,
      hooks: { beforeValidate: [emptyRepositoryToNull] },
    })
  })

  it('stores a cleared repository as null, and leaves other values alone', () => {
    const run = (value: unknown) =>
      emptyRepositoryToNull({ value } as Parameters<
        typeof emptyRepositoryToNull
      >[0])
    expect(run('')).toBeNull()
    expect(run(null)).toBeNull()
    expect(run(undefined)).toBeUndefined()
    expect(run('https://github.com/a/b')).toBe('https://github.com/a/b')
  })

  it('binds the empty-to-null hook to caseStudy', () => {
    expect(findField('caseStudy')).toMatchObject({
      hooks: { beforeValidate: [emptyCaseStudyToNull] },
    })
  })

  it('keeps link as its own field beside repository', () => {
    expect(findField('link')).toMatchObject({ type: 'text' })
  })
})

describe('Projects publish state (#581)', () => {
  const read = Projects.access?.read as unknown as (args: {
    req: { user: unknown }
  }) => unknown

  it('shows anonymous readers published projects only', () => {
    expect(read({ req: { user: null } })).toEqual({
      _status: { equals: 'published' },
    })
  })

  it('shows CMS staff every project, drafts included', () => {
    expect(read({ req: { user: { collection: 'users', id: 1 } } })).toBe(true)
  })

  it('keeps publish state in Payload drafts, which the read rule keys on', () => {
    expect(Projects.versions).toMatchObject({ drafts: expect.anything() })
  })

  it('validates draft saves too, so no draft holds a value publish would refuse', () => {
    expect(Projects.versions).toMatchObject({ drafts: { validate: true } })
  })

  it('carries a unique slug, so /projects/<slug> and bpOS resolve one project', () => {
    expect(findField('slug')).toMatchObject({ type: 'text', unique: true })
  })

  it('saves deliberately, with no autosave', () => {
    // Autosave would make `previousDoc` the latest draft, not the served row,
    // which the unpublish detection in the Corvus and purge hooks reads.
    const versions = Projects.versions as { drafts?: { autosave?: unknown } }
    expect(versions.drafts?.autosave).toBeUndefined()
  })

  it('refuses a withdrawal with no transaction to carry its Corvus delete', () => {
    expect(Projects.hooks?.beforeChange).toEqual(
      expect.arrayContaining([refuseDraftWithoutTransaction]),
    )
  })
})

describe('repository validation (#567)', () => {
  it.each([
    'https://github.com/brandonperfetti/bp-portfolio',
    'https://github.com/brandonperfetti/agent-working-agreements',
    'https://github.com/a/b',
    'https://github.com/Some-Org/repo.name_v2',
    'https://github.com/a1-b2-c3/.github',
    // Older accounts that predate GitHub's current signup rule.
    'https://github.com/Test-/Org_repo',
    'https://github.com/own--er/repo',
    'https://github.com/someone/topics',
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

  // Shape only, by design (see GITHUB_REPOSITORY_URL): these GitHub pages
  // share a repository's shape, and a route-name list that refused them also
  // refused real repositories such as Customer-Stories/test.
  it.each([
    'https://github.com/topics/react',
    'https://github.com/education/students',
    'https://github.com/Customer-Stories/test',
  ])(
    'accepts %s on shape alone; it cannot prove a repository exists',
    (value) => {
      expect(isGitHubRepositoryUrl(value)).toBe(true)
    },
  )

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

const paragraph = (...children: unknown[]) => ({
  type: 'paragraph',
  version: 1,
  children,
})
const text = (value: string) => ({ type: 'text', version: 1, text: value })
const doc = (...children: unknown[]) => ({
  root: { type: 'root', version: 1, children },
})
const clearCaseStudy = (value: unknown) =>
  emptyCaseStudyToNull({ value } as Parameters<typeof emptyCaseStudyToNull>[0])

describe('caseStudy empty-to-null (#567)', () => {
  it.each([
    ['no children', doc()],
    ['one empty paragraph', doc(paragraph())],
    ['a paragraph with no children key', doc({ type: 'paragraph' })],
    [
      'whitespace and a line break',
      doc(paragraph(text('  '), { type: 'linebreak' })),
    ],
    ['several blank paragraphs', doc(paragraph(), paragraph(text('')))],
    ['an empty string', ''],
  ])('stores %s as null', (_label, value) => {
    expect(clearCaseStudy(value)).toBeNull()
  })

  it.each([
    ['a paragraph with text', doc(paragraph(text('Shipped it.')))],
    ['blank paragraphs around text', doc(paragraph(), paragraph(text('x')))],
    ['an empty heading', doc({ type: 'heading', tag: 'h2', children: [] })],
    ['an upload', doc({ type: 'upload', value: 1, relationTo: 'media' })],
    ['a link in a paragraph', doc(paragraph({ type: 'link', children: [] }))],
    // A known gap by decision (2026-12-08): #568 nulls it at read time.
    ['a pasted tab alone', doc(paragraph({ type: 'tab', text: '\t' }))],
  ])('keeps %s', (_label, value) => {
    expect(clearCaseStudy(value)).toBe(value)
  })

  it.each([undefined, null, 42, { root: 'x' }, { root: { children: 'x' } }])(
    'returns %s untouched for the editor to validate',
    (value) => {
      expect(clearCaseStudy(value)).toBe(value)
    },
  )
})
