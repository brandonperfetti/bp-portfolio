import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  classifyCorvusLink,
  isInternalCorvusLink,
  resolveCorvusLink,
  STREAMDOWN_INCOMPLETE_LINK,
} from '@/lib/ai/linkSafety'

/**
 * #144, then #158. The predicate that decides whether a link in a Corvus
 * reply is this site — and so, since #158, whether it renders as a real
 * same-tab anchor or as a button carrying a confirmation.
 *
 * @remarks `getSiteUrl()` reads `process.env.NEXT_PUBLIC_SITE_URL` on every
 * call, so these tests set it per case rather than relying on whatever the
 * shell exports — the same reason `linkSafety.ts` does not memoise its host
 * set at module scope.
 */

const ORIGINAL_SITE_URL = process.env.NEXT_PUBLIC_SITE_URL

beforeEach(() => {
  process.env.NEXT_PUBLIC_SITE_URL = 'https://example-site.test'
})

afterEach(() => {
  if (ORIGINAL_SITE_URL === undefined) {
    delete process.env.NEXT_PUBLIC_SITE_URL
  } else {
    process.env.NEXT_PUBLIC_SITE_URL = ORIGINAL_SITE_URL
  }
})

describe('isInternalCorvusLink', () => {
  it.each([
    ['/tech', 'the citation path from the ticket'],
    ['/articles/from-neon-to-supabase', 'a nested article route'],
    ['/', 'the home page'],
    ['#top', 'a same-document fragment'],
    ['?q=corvus', 'a same-document query'],
  ])('treats %s as internal (%s)', (href) => {
    expect(isInternalCorvusLink(href)).toBe(true)
  })

  it('treats an absolute URL on the configured site host as internal', () => {
    expect(isInternalCorvusLink('https://example-site.test/tech')).toBe(true)
  })

  it('follows NEXT_PUBLIC_SITE_URL rather than a hard-coded host', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://moved.test'

    expect(isInternalCorvusLink('https://moved.test/tech')).toBe(true)
    expect(isInternalCorvusLink('https://example-site.test/tech')).toBe(false)
  })

  it('tolerates a trailing slash on the configured site URL', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://example-site.test/'

    expect(isInternalCorvusLink('https://example-site.test/tech')).toBe(true)
  })

  it.each([
    'http://localhost:6002/tech',
    'http://127.0.0.1/tech',
    // The Playwright `use.baseURL` origin (docs/TESTING.md); inherited from
    // the shared host set in `link-utils.ts`.
    'http://127.0.0.1:6001/tech',
  ])('treats the dev/e2e host %s as internal', (href) => {
    expect(isInternalCorvusLink(href)).toBe(true)
  })

  it('treats the host currently being served as internal', () => {
    // The measured #144 report came from a staging deploy; naming staging
    // hosts is exactly what this avoids.
    expect(
      isInternalCorvusLink('https://staging.example-site.test/tech', {
        currentHost: 'staging.example-site.test',
      }),
    ).toBe(true)

    expect(isInternalCorvusLink('https://staging.example-site.test/tech')).toBe(
      false,
    )
  })

  it.each([
    ['https://vercel.com/docs', 'a plain off-site link'],
    ['http://evil.test/phish', 'an off-site link over http'],
    ['https://example-site.test.evil.test/tech', 'a suffix-confusion host'],
    ['https://evil.test/?x=https://example-site.test', 'the host in a query'],
  ])('treats %s as external (%s)', (href) => {
    expect(isInternalCorvusLink(href)).toBe(false)
  })

  it('does not let a protocol-relative URL pass as a relative path', () => {
    expect(isInternalCorvusLink('//evil.test/phish')).toBe(false)
  })

  it.each([
    ['/\\evil.test/phish', 'slash-backslash'],
    ['/\\\\evil.test/phish', 'slash and two backslashes'],
    ['\\\\evil.test/phish', 'two leading backslashes'],
  ])('does not let %s pass as a relative path (%s)', (href) => {
    // WHATWG treats `\` as a path separator for special schemes, so these
    // resolve to `https://evil.test/phish` against this site's origin — a
    // protocol-relative URL wearing a disguise `startsWith('//')` cannot see.
    expect(
      new URL(href, 'https://brandonperfetti.com/corvus').host,
      'the disguise is real, not hypothetical',
    ).toBe('evil.test')
    expect(isInternalCorvusLink(href)).toBe(false)
  })

  it.each([
    ['mailto:brandon@example-site.test', 'mail'],
    ['tel:+15550100', 'telephone'],
    ['javascript:alert(1)', 'script'],
    ['data:text/html,<b>x</b>', 'data'],
  ])('treats the %s scheme as external (%s)', (href) => {
    // Not "internal" — these are not this site, and a non-http(s) target has
    // no business skipping the confirmation.
    expect(isInternalCorvusLink(href)).toBe(false)
  })

  it.each([
    ['', 'empty'],
    ['   ', 'whitespace'],
    ['tech', 'a bare word'],
  ])('treats %s as external (%s)', (href) => {
    expect(isInternalCorvusLink(href)).toBe(false)
  })

  it('treats a missing href as external', () => {
    expect(isInternalCorvusLink(null)).toBe(false)
    expect(isInternalCorvusLink(undefined)).toBe(false)
  })

  it('keeps local defaults when NEXT_PUBLIC_SITE_URL is malformed', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'not a url'

    expect(isInternalCorvusLink('/tech')).toBe(true)
    expect(isInternalCorvusLink('http://localhost:6002/tech')).toBe(true)
    expect(isInternalCorvusLink('https://vercel.com/docs')).toBe(false)
  })
})

/**
 * #626 review. The decision is made on the URL the browser resolves, not on
 * the raw string. The WHATWG parser strips ASCII tab and newline anywhere in
 * a URL, and leading and trailing C0 controls and spaces, before it resolves,
 * so a raw-prefix check can be shown one string while the browser navigates
 * to another.
 */
describe('isInternalCorvusLink decides on the resolved URL (#626 review)', () => {
  const PAGE = 'https://example-site.test/corvus'

  it.each([
    ['/\t/evil.test/x', 'a tab after the first slash'],
    ['/\n/evil.test/x', 'an LF after the first slash'],
    ['/\r/evil.test/x', 'a CR after the first slash'],
    ['/\t\n/evil.test/x', 'a tab and an LF between the slashes'],
    ['/\r\n/evil.test/x', 'a CRLF between the slashes'],
    ['/\t\\evil.test/x', 'a tab, then a backslash'],
    ['/\\\t\\evil.test/x', 'a backslash, a tab and a backslash'],
    ['\t//evil.test/x', 'a leading tab'],
    [' //evil.test/x', 'a leading space'],
    ['\u0001//evil.test/x', 'a leading C0 control'],
    ['\u001f/\t/evil.test/x', 'a leading C0 control and an inner tab'],
  ])('treats %j as external (%s)', (href) => {
    expect(
      new URL(href, PAGE).host,
      'the browser really resolves it off-site',
    ).toBe('evil.test')
    expect(isInternalCorvusLink(href)).toBe(false)
    expect(isInternalCorvusLink(href, { currentUrl: PAGE })).toBe(false)
    expect(classifyCorvusLink(href, { currentUrl: PAGE })).toBe('external')
  })

  it('keeps %09 on this site, as the parser does not strip an encoded tab', () => {
    const href = '/%09/evil.test/x'
    expect(new URL(href, PAGE).href).toBe(
      'https://example-site.test/%09/evil.test/x',
    )
    expect(isInternalCorvusLink(href, { currentUrl: PAGE })).toBe(true)
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind: 'internal',
      href: '/%09/evil.test/x',
    })
  })

  it('still treats a bare word or a lone backslash form as external', () => {
    // Relative to a base these resolve on-site, but they are not a form Corvus
    // is asked to emit; the pre-#626 answer stands.
    expect(isInternalCorvusLink('tech', { currentUrl: PAGE })).toBe(false)
    expect(isInternalCorvusLink('   ', { currentUrl: PAGE })).toBe(false)
    expect(isInternalCorvusLink('\\\\evil.test/x', { currentUrl: PAGE })).toBe(
      false,
    )
  })

  it('reads currentHost from currentUrl when it is not given', () => {
    expect(
      isInternalCorvusLink('https://preview.test/tech', {
        currentUrl: 'https://preview.test/corvus',
      }),
    ).toBe(true)
    expect(
      isInternalCorvusLink('/\t/preview.test/tech', {
        currentUrl: 'https://other.test/corvus',
      }),
    ).toBe(false)
  })
})

/**
 * #626 review. An internal link renders and navigates to the resolved,
 * normalized destination, so the `<a href>`, the router call and the
 * classification all name the same URL.
 */
describe('resolveCorvusLink', () => {
  const PAGE = 'https://example-site.test/articles/one?ref=x'

  it.each([
    ['/tech', '/tech'],
    ['/uses/../tech', '/tech'],
    ['\u0001/tech', '/tech'],
    ['/te\tch', '/tech'],
    ['/%5Cexample.test/x', '/%5Cexample.test/x'],
    ['#top', '#top'],
    ['?q=corvus', '?q=corvus'],
    ['?q=corvus#top', '?q=corvus#top'],
    ['https://example-site.test/tech?a=1#b', '/tech?a=1#b'],
  ])('resolves %j to %j on this site', (href, target) => {
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind: 'internal',
      href: target,
    })
  })

  it('keeps another internal origin absolute', () => {
    // A link to the configured site from a preview deploy goes to the
    // configured site, as `router.push` of the absolute URL always did.
    expect(
      resolveCorvusLink('https://example-site.test/tech', {
        currentUrl: 'https://preview.test/corvus',
      }),
    ).toEqual({ kind: 'internal', href: 'https://example-site.test/tech' })
  })

  it('never returns a path that reads as protocol-relative', () => {
    expect(new URL('/.//evil.test/x', PAGE).pathname).toBe('//evil.test/x')
    expect(resolveCorvusLink('/.//evil.test/x', { currentUrl: PAGE })).toEqual({
      kind: 'internal',
      href: 'https://example-site.test//evil.test/x',
    })
  })

  it('resolves against the configured site when no page URL is given', () => {
    expect(resolveCorvusLink('/tech')).toEqual({
      kind: 'internal',
      href: '/tech',
    })
  })

  it.each([
    ['//evil.test/x', 'external'],
    ['/\t/evil.test/x', 'external'],
    ['https://vercel.com/docs', 'external'],
    ['mailto:brandon@example-site.test', 'mailto'],
    ['tel:+15550100', 'tel'],
  ] as const)('leaves %j as written for its %s confirmation', (href, kind) => {
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind,
      href,
    })
  })

  it('gives the mid-stream sentinel no destination', () => {
    expect(resolveCorvusLink(STREAMDOWN_INCOMPLETE_LINK)).toEqual({
      kind: 'incomplete',
      href: undefined,
    })
  })
})

/**
 * #158. `classifyCorvusLink` is what decides between a same-tab anchor and a
 * confirmation, and — the new part — which confirmation.
 */
describe('classifyCorvusLink', () => {
  it.each([
    ['/tech', 'internal'],
    ['#top', 'internal'],
    ['https://example-site.test/tech', 'internal'],
    ['https://vercel.com/docs', 'external'],
    ['//evil.test/phish', 'external'],
    ['mailto:brandon@example-site.test', 'mailto'],
    ['MAILTO:brandon@example-site.test', 'mailto'],
    ['tel:+15550100', 'tel'],
  ] as const)('classifies %s as %s', (href, kind) => {
    expect(classifyCorvusLink(href)).toBe(kind)
  })

  it('names streamdown’s mid-stream sentinel rather than guessing at it', () => {
    // A link whose closing paren has not streamed yet is not a destination.
    // Classified as a scheme it would become "external" and the visitor would
    // be offered a confirmation to open `streamdown:incomplete-link`.
    expect(classifyCorvusLink(STREAMDOWN_INCOMPLETE_LINK)).toBe('incomplete')
  })

  it('threads currentHost through to the internal predicate', () => {
    expect(
      classifyCorvusLink('https://preview-abc.vercel.app/tech', {
        currentHost: 'preview-abc.vercel.app',
      }),
    ).toBe('internal')
    expect(classifyCorvusLink('https://preview-abc.vercel.app/tech')).toBe(
      'external',
    )
  })

  it.each<[string | null, string]>([
    ['javascript:alert(1)', 'a script URL'],
    ['data:text/html,<b>x</b>', 'a data URL'],
    ['', 'an empty href'],
    ['tech', 'a bare word'],
    [null, 'a missing href'],
  ])('falls through to external for %s (%s)', (href) => {
    // Same direction as `isInternalCorvusLink`: anything unrecognised keeps
    // its confirmation rather than being waved through.
    expect(classifyCorvusLink(href)).toBe('external')
  })
})
