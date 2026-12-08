import { describe, expect, it } from 'vitest'

import {
  APPROVED_ACCOUNTS,
  APPROVED_ACCOUNT_OPENER,
  PUBLIC_ACCOUNT_SOURCE_REPOS,
  type ApprovedAccount,
  UnpublishableAccountError,
  approvedAccountDocId,
  assertPublishableAccount,
  chunkApprovedAccount,
  isPublicAccountSource,
} from '@/lib/ai/approvedAccounts'
import {
  CORVUS_APPROVED_ACCOUNT_COLLECTION,
  sourceUrlFor,
} from '@/lib/ai/chunking'

/**
 * Approved accounts (#559): what may enter the index, and in what shape.
 */

const entry = (over: Partial<ApprovedAccount> = {}): ApprovedAccount => ({
  slug: 'sample-account',
  title: 'A sample account',
  account: 'The team checked the thing twice and Brandon signed off.',
  notice: 'Brandon approved this account for Corvus.',
  sourceUrl: null,
  ...over,
})

describe('APPROVED_ACCOUNTS', () => {
  it('names exactly the accounts Brandon approved (#559)', () => {
    // A new account changes this test in the same pull request, so adding
    // one is never a side effect.
    expect(
      APPROVED_ACCOUNTS.map((account) => [account.slug, account.sourceUrl]),
    ).toEqual([
      [
        'release-review-coverage',
        'https://github.com/brandonperfetti/bp-portfolio/pull/557',
      ],
      ['authentication-recovery-verification', null],
    ])
  })

  it('keeps the approved date wording on the recovery account', () => {
    const [, recovery] = APPROVED_ACCOUNTS
    expect(recovery.account).toMatch(
      /which was still unresolved as of December 7, 2026\.$/,
    )
    expect(recovery.notice).toMatch(/no public page and no link of its own/)
  })

  it('passes the guard and gives distinct ids', () => {
    for (const account of APPROVED_ACCOUNTS) {
      expect(() => assertPublishableAccount(account)).not.toThrow()
    }
    const ids = APPROVED_ACCOUNTS.map((a) => approvedAccountDocId(a.slug))
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('PUBLIC_ACCOUNT_SOURCE_REPOS', () => {
  it('names exactly the repositories checked public', () => {
    // A new repository changes this test in the same pull request.
    expect(PUBLIC_ACCOUNT_SOURCE_REPOS).toEqual(['bp-portfolio'])
  })
})

describe('isPublicAccountSource', () => {
  it.each([
    '/projects',
    '/articles/some-article',
    'https://github.com/brandonperfetti/bp-portfolio/pull/557',
    'https://github.com/brandonperfetti/bp-portfolio/issues/12',
    'https://github.com/brandonperfetti/bp-portfolio/releases/tag/v2026.12.06',
  ])('accepts %s', (url) => {
    expect(isPublicAccountSource(url)).toBe(true)
  })

  it.each([
    ['another owner', 'https://github.com/someone-else/repo/pull/1'],
    ['a repository root', 'https://github.com/brandonperfetti/bp-portfolio'],
    [
      'a file path',
      'https://github.com/brandonperfetti/bp-portfolio/blob/main/README.md',
    ],
    [
      'a query string',
      'https://github.com/brandonperfetti/bp-portfolio/pull/557?x=1',
    ],
    [
      'a fragment',
      'https://github.com/brandonperfetti/bp-portfolio/pull/557#top',
    ],
    ['plain http', 'http://github.com/brandonperfetti/bp-portfolio/pull/557'],
    [
      'an unlisted repository of the owner',
      'https://github.com/brandonperfetti/some-other-repo/pull/3',
    ],
    [
      'a dot-segment repository',
      'https://github.com/brandonperfetti/../pull/557',
    ],
    [
      'a dot-segment release tag',
      'https://github.com/brandonperfetti/bp-portfolio/releases/tag/..',
    ],
    [
      'a single-dot release tag',
      'https://github.com/brandonperfetti/bp-portfolio/releases/tag/.',
    ],
    ['a private repository', 'https://github.com/brandonperfetti/build/pull/3'],
    [
      'a private repository in other case',
      'https://github.com/brandonperfetti/Build/pull/3',
    ],
    ['another site', 'https://example.com/post'],
    ['a backslash path', '/\\github.com/brandonperfetti/build'],
    ['a protocol-relative path', '//github.com/brandonperfetti/build'],
    ['an empty string', ''],
  ])('refuses %s', (_label, url) => {
    expect(isPublicAccountSource(url)).toBe(false)
  })
})

describe('assertPublishableAccount', () => {
  it.each([
    ['a slug with a space', { slug: 'two words' }],
    ['an uppercase slug', { slug: 'Sample' }],
    ['an empty title', { title: '  ' }],
    ['an empty account', { account: '' }],
    ['an empty notice', { notice: '' }],
    ['a URL in the account', { account: 'See https://example.com for it.' }],
    [
      'a github.com address in the notice',
      { notice: 'Records at github.com/x/y.' },
    ],
    ['a URL in the title', { title: 'www.example.com' }],
    ['an external source', { sourceUrl: 'https://example.com/a' }],
  ])('refuses %s', (_label, over) => {
    expect(() => assertPublishableAccount(entry(over))).toThrow(
      UnpublishableAccountError,
    )
  })

  it('accepts a sourceless account and a sourced one', () => {
    expect(() => assertPublishableAccount(entry())).not.toThrow()
    expect(() =>
      assertPublishableAccount(entry({ sourceUrl: '/how-i-work' })),
    ).not.toThrow()
  })
})

describe('chunkApprovedAccount', () => {
  it('writes the opener, the account and the notice, and nothing else', () => {
    const withExtra = {
      ...entry({ sourceUrl: '/projects' }),
      readme: 'PRIVATE NOTES',
    } as ApprovedAccount
    const chunk = chunkApprovedAccount(withExtra)
    expect(chunk.content).toBe(
      `${APPROVED_ACCOUNT_OPENER} A sample account\n` +
        'The team checked the thing twice and Brandon signed off.\n' +
        'Brandon approved this account for Corvus.',
    )
    expect(chunk).toMatchObject({
      collection: CORVUS_APPROVED_ACCOUNT_COLLECTION,
      docId: approvedAccountDocId('sample-account'),
      chunkIndex: 0,
      title: 'A sample account (approved account)',
      sourceUrl: '/projects',
      visibility: 'public',
      publishedAt: null,
    })
    expect(chunk.content).not.toContain('PRIVATE NOTES')
  })

  it('carries no citation for a sourceless account', () => {
    expect(chunkApprovedAccount(entry()).sourceUrl).toBeNull()
    expect(
      sourceUrlFor(CORVUS_APPROVED_ACCOUNT_COLLECTION, 'anything'),
    ).toBeNull()
  })

  it('refuses an entry the guard refuses', () => {
    expect(() => chunkApprovedAccount(entry({ slug: '' }))).toThrow(
      UnpublishableAccountError,
    )
  })

  it('derives a stable positive int4 id from the slug', () => {
    const id = approvedAccountDocId('sample-account')
    expect(id).toBe(approvedAccountDocId(' sample-account '))
    expect(id).toBeGreaterThan(0)
    expect(id).toBeLessThanOrEqual(2 ** 31 - 1)
    expect(approvedAccountDocId('other-account')).not.toBe(id)
  })
})
