import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  type InternalCorvusLinkOptions,
  isRouterPath,
  resolveCorvusLink,
  STREAMDOWN_INCOMPLETE_LINK,
} from '@/lib/ai/linkSafety'

/** The kind `resolveCorvusLink` gives an href: what most cases assert on. */
function kindOf(
  href: string | null | undefined,
  options?: InternalCorvusLinkOptions,
) {
  return resolveCorvusLink(href, options).kind
}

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

describe('resolveCorvusLink: what is this site', () => {
  it.each([
    ['/tech', 'the citation path from the ticket'],
    ['/articles/from-neon-to-supabase', 'a nested article route'],
    ['/', 'the home page'],
    ['#top', 'a same-document fragment'],
    ['?q=corvus', 'a same-document query'],
  ])('treats %s as internal (%s)', (href) => {
    expect(kindOf(href)).toBe('internal')
  })

  it('treats an absolute URL on the configured site host as internal', () => {
    expect(kindOf('https://example-site.test/tech')).toBe('internal')
  })

  it('follows NEXT_PUBLIC_SITE_URL rather than a hard-coded host', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://moved.test'

    expect(kindOf('https://moved.test/tech')).toBe('internal')
    expect(kindOf('https://example-site.test/tech')).not.toBe('internal')
  })

  it('tolerates a trailing slash on the configured site URL', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://example-site.test/'

    expect(kindOf('https://example-site.test/tech')).toBe('internal')
  })

  it.each([
    'http://localhost:6002/tech',
    'http://127.0.0.1/tech',
    // The Playwright `use.baseURL` origin (docs/TESTING.md); inherited from
    // the shared host set in `link-utils.ts`.
    'http://127.0.0.1:6001/tech',
  ])('treats the dev/e2e host %s as internal', (href) => {
    expect(kindOf(href)).toBe('internal')
  })

  it('treats the host currently being served as internal', () => {
    // The measured #144 report came from a staging deploy; naming staging
    // hosts is exactly what this avoids.
    expect(
      kindOf('https://staging.example-site.test/tech', {
        currentHost: 'staging.example-site.test',
      }),
    ).toBe('internal')

    expect(kindOf('https://staging.example-site.test/tech')).not.toBe(
      'internal',
    )
  })

  it.each([
    ['https://vercel.com/docs', 'a plain off-site link'],
    ['http://evil.test/phish', 'an off-site link over http'],
    ['https://example-site.test.evil.test/tech', 'a suffix-confusion host'],
    ['https://evil.test/?x=https://example-site.test', 'the host in a query'],
  ])('treats %s as external (%s)', (href) => {
    expect(kindOf(href)).not.toBe('internal')
  })

  it('does not let a protocol-relative URL pass as a relative path', () => {
    expect(kindOf('//evil.test/phish')).not.toBe('internal')
  })

  it('keeps a protocol-relative link to this site internal, on its path', () => {
    // The host decides, not the `//`: docs/AI.md § No `rehype-harden`.
    expect(
      resolveCorvusLink('//example-site.test/tech', {
        currentUrl: 'https://example-site.test/corvus',
      }),
    ).toEqual({ kind: 'internal', href: '/tech', navigation: 'router' })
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
    expect(kindOf(href)).not.toBe('internal')
  })

  it.each([
    ['mailto:brandon@example-site.test', 'mail'],
    ['tel:+15550100', 'telephone'],
    ['javascript:alert(1)', 'script'],
    ['data:text/html,<b>x</b>', 'data'],
  ])('treats the %s scheme as external (%s)', (href) => {
    // Not "internal" — these are not this site, and a non-http(s) target has
    // no business skipping the confirmation.
    expect(kindOf(href)).not.toBe('internal')
  })

  it.each([
    ['', 'empty'],
    ['   ', 'whitespace'],
    ['tech', 'a bare word'],
  ])('treats %s as external (%s)', (href) => {
    expect(kindOf(href)).not.toBe('internal')
  })

  it('treats a missing href as external', () => {
    expect(kindOf(null)).not.toBe('internal')
    expect(kindOf(undefined)).not.toBe('internal')
  })

  it('keeps local defaults when NEXT_PUBLIC_SITE_URL is malformed', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'not a url'

    expect(kindOf('/tech')).toBe('internal')
    expect(kindOf('http://localhost:6002/tech')).toBe('internal')
    expect(kindOf('https://vercel.com/docs')).not.toBe('internal')
  })
})

/**
 * #626 review. The decision is made on the URL the browser resolves, not on
 * the raw string. The WHATWG parser strips ASCII tab and newline anywhere in
 * a URL, and leading and trailing C0 controls and spaces, before it resolves,
 * so a raw-prefix check can be shown one string while the browser navigates
 * to another.
 */
describe('resolveCorvusLink decides on the resolved URL (#626 review)', () => {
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
    expect(kindOf(href)).not.toBe('internal')
    expect(kindOf(href, { currentUrl: PAGE })).not.toBe('internal')
    expect(kindOf(href, { currentUrl: PAGE })).toBe('external')
  })

  it('keeps %09 on this site, as the parser does not strip an encoded tab', () => {
    const href = '/%09/evil.test/x'
    expect(new URL(href, PAGE).href).toBe(
      'https://example-site.test/%09/evil.test/x',
    )
    expect(kindOf(href, { currentUrl: PAGE })).toBe('internal')
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind: 'internal',
      href: '/%09/evil.test/x',
      navigation: 'router',
    })
  })

  it('still treats a bare word or a lone backslash form as external', () => {
    // Relative to a base these resolve on-site, but they are not a form Corvus
    // is asked to emit; the pre-#626 answer stands.
    expect(kindOf('tech', { currentUrl: PAGE })).not.toBe('internal')
    expect(kindOf('   ', { currentUrl: PAGE })).not.toBe('internal')
    expect(kindOf('\\\\evil.test/x', { currentUrl: PAGE })).not.toBe('internal')
  })

  it('reads currentHost from currentUrl when it is not given', () => {
    expect(
      kindOf('https://preview.test/tech', {
        currentUrl: 'https://preview.test/corvus',
      }),
    ).toBe('internal')
    expect(
      kindOf('/\t/preview.test/tech', {
        currentUrl: 'https://other.test/corvus',
      }),
    ).not.toBe('internal')
  })
})

/**
 * #626 review. An internal link renders and navigates to the resolved,
 * normalized destination, so the `<a href>`, the router call and the
 * classification all name the same URL.
 */
describe('resolveCorvusLink: the destination', () => {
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
      navigation: 'router',
    })
  })

  it('keeps a bare ? or # the parser keeps', () => {
    for (const [href, target] of [
      ['/tech?', '/tech?'],
      ['/tech#', '/tech#'],
      ['/tech?#', '/tech?#'],
      ['?', '?'],
      ['#', '#'],
      ['https://example-site.test/tech?', '/tech?'],
    ]) {
      expect(new URL(href, PAGE).href.endsWith(target.slice(-1))).toBe(true)
      expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
        kind: 'internal',
        href: target,
        navigation: 'router',
      })
    }
  })

  it('leaves another internal origin to the browser, never the router', () => {
    // A link to the configured site from a preview deploy goes to the
    // configured site as a document load: the router only ever gets a path
    // on the page's own origin (#626 re-review).
    expect(
      resolveCorvusLink('https://example-site.test/tech', {
        currentUrl: 'https://preview.test/corvus',
      }),
    ).toEqual({
      kind: 'internal',
      href: 'https://example-site.test/tech',
      navigation: 'document',
    })
  })

  it('resolves against the configured site when no page URL is given', () => {
    expect(resolveCorvusLink('/tech')).toEqual({
      kind: 'internal',
      href: '/tech',
      navigation: 'router',
    })
  })

  it.each([
    ['mailto:brandon@example-site.test', 'mailto'],
    ['tel:+15550100', 'tel'],
  ] as const)('leaves %j as written for its %s confirmation', (href, kind) => {
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind,
      href,
    })
  })

  it.each([
    ['//evil.test/x', 'https://evil.test/x', 'evil.test'],
    ['/\t/evil.test/x', 'https://evil.test/x', 'evil.test'],
    ['\\\\evil.test/x', 'https://evil.test/x', 'evil.test'],
    ['https://vercel.com/docs', 'https://vercel.com/docs', 'vercel.com'],
    ['HTTPS://Vercel.COM/docs', 'https://vercel.com/docs', 'vercel.com'],
  ])(
    'names the resolved destination of %j for its external confirmation',
    (href, resolved, host) => {
      // The dialog shows, and Open link opens, the URL the browser would
      // visit, not the string as written (#626 re-review).
      expect(new URL(href, PAGE).href).toBe(resolved)
      expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
        kind: 'external',
        href: resolved,
        host,
      })
    },
  )

  it('leaves an external href it cannot resolve to http(s) as written', () => {
    expect(
      resolveCorvusLink('ftp://files.test/x', { currentUrl: PAGE }),
    ).toEqual({ kind: 'external', href: 'ftp://files.test/x' })
  })

  it('gives an href no URL parser accepts no destination (#626 review)', () => {
    expect(resolveCorvusLink('https://', { currentUrl: PAGE })).toEqual({
      kind: 'incomplete',
      href: undefined,
    })
  })

  it('sends a fragment Next cannot decode to the browser (#626 review)', () => {
    expect(resolveCorvusLink('#100%', { currentUrl: PAGE })).toEqual({
      kind: 'internal',
      href: new URL('#100%', PAGE).href,
      navigation: 'document',
    })
    expect(
      resolveCorvusLink('/tech#100%25', { currentUrl: PAGE }),
    ).toMatchObject({
      kind: 'internal',
      href: '/tech#100%25',
      navigation: 'router',
    })
  })

  it('resolves only against an http(s) base (#626 review)', () => {
    // Restored by the file's afterEach.
    process.env.NEXT_PUBLIC_SITE_URL = 'example-site.test:443'
    expect(resolveCorvusLink('/tech')).toMatchObject({
      kind: 'internal',
      navigation: 'router',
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
 * #158. `resolveCorvusLink`'s kind is what decides between a same-tab anchor and a
 * confirmation, and — the new part — which confirmation.
 */
describe('resolveCorvusLink: the kind of destination', () => {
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
    expect(kindOf(href)).toBe(kind)
  })

  it('names streamdown’s mid-stream sentinel rather than guessing at it', () => {
    // A link whose closing paren has not streamed yet is not a destination.
    // Classified as a scheme it would become "external" and the visitor would
    // be offered a confirmation to open `streamdown:incomplete-link`.
    expect(kindOf(STREAMDOWN_INCOMPLETE_LINK)).toBe('incomplete')
  })

  it('threads currentHost through to the internal predicate', () => {
    expect(
      kindOf('https://preview-abc.vercel.app/tech', {
        currentHost: 'preview-abc.vercel.app',
      }),
    ).toBe('internal')
    expect(kindOf('https://preview-abc.vercel.app/tech')).toBe('external')
  })

  it.each<[string | null, string]>([
    ['javascript:alert(1)', 'a script URL'],
    ['data:text/html,<b>x</b>', 'a data URL'],
    ['', 'an empty href'],
    ['tech', 'a bare word'],
    [null, 'a missing href'],
  ])('falls through to external for %s (%s)', (href) => {
    // Same direction as the internal decision: anything unrecognised keeps
    // its confirmation rather than being waved through.
    expect(kindOf(href)).toBe('external')
  })
})

/**
 * What Next 16.4.6 does with a `router.push` argument, as far as where it
 * lands: `new URL(addBasePath(href), location.href)` in the router instance;
 * a URL on another origin is a document load of `url.href`; a same-origin URL
 * the router falls back to loading becomes `createHrefFromUrl(url)` —
 * `pathname + search + hash`, origin stripped — and is handed to
 * `location.assign`, which parses it AGAIN against the page
 * (`app-router-state.js` `completeHardNavigation`, `app-router.js`
 * `pushRef.mpaNavigation`). The second parse is the one a `//` pathname
 * escapes through. This is the test's own oracle, a hand-written model read
 * from Next's source; it does not call the code under test, and it is not
 * Next. Next's real `push` runs in `e2e/corvus-reply-links.spec.ts`.
 */
function nextFallbackDestination(pushArg: string, page: string): URL {
  const url = new URL(pushArg, page)
  if (url.origin !== new URL(page).origin) return url
  return new URL(url.pathname + url.search + url.hash, page)
}

/**
 * Same-site hrefs whose normalized pathname starts with `//`, each with what
 * makes it one. Shared by the confirmation cases and the router property.
 */
const DOUBLE_SLASH_PATHNAMES: Array<[string, string]> = [
  ['/.//evil.test/x', 'a single-dot segment'],
  ['/..//evil.test/x', 'a double-dot segment'],
  ['/x/..//evil.test/x', 'a segment and a double-dot'],
  ['/./..//evil.test/x', 'both dot segments'],
  ['/%2e//evil.test/x', 'an encoded single dot'],
  ['/%2E%2E//evil.test/x', 'an encoded double dot'],
  ['/.%2e//evil.test/x', 'a half-encoded double dot'],
  ['/.\t//evil.test/x', 'a dot, then a tab'],
  ['/.\n//evil.test/x', 'a dot, then an LF'],
  ['/.\r\n//evil.test/x', 'a dot, then a CRLF'],
  ['/./\t/evil.test/x', 'a dot segment and a tab between slashes'],
  ['/.\t\n/\t/evil.test/x', 'a dot with tabs and an LF'],
  ['/.\\/evil.test/x', 'a dot, then a backslash'],
  ['/..\\\\evil.test/x', 'a double dot and two backslashes'],
  ['/./\\evil.test/x', 'a dot segment, then a backslash'],
  ['\t/.//evil.test/x', 'a leading tab and a dot segment'],
  ['\u0001/..//evil.test/x', 'a leading C0 control and a double dot'],
  ['https://example-site.test//evil.test/x', 'an absolute // pathname'],
  ['https://example-site.test/.//evil.test/x', 'an absolute dot segment'],
  ['https://example-site.test/a/..//evil.test/x', 'an absolute double dot'],
]

/**
 * #626 re-review, blocking. A same-origin URL whose normalized pathname
 * starts with `//` is a path on this site, but Next's full-page fallback
 * strips its origin and `location.assign`s the bare pathname, which reads as
 * protocol-relative and leaves the site. Corvus never legitimately cites such
 * a path, so it is not internal at all: it gets the external confirmation.
 */
describe('a same-site URL with a // pathname is not internal (#626 re-review)', () => {
  const PAGE = 'https://example-site.test/articles/one'
  const ORIGIN = 'https://example-site.test'

  it.each(DOUBLE_SLASH_PATHNAMES)('confirms %j (%s)', (href) => {
    // The case is the dangerous class: the URL itself is on this site, and
    // only its pathname reads as another host.
    const resolved = new URL(href, PAGE)
    expect(resolved.origin).toBe(ORIGIN)
    expect(resolved.pathname.startsWith('//')).toBe(true)
    expect(nextFallbackDestination(resolved.href, PAGE).host).toBe('evil.test')

    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind: 'external',
      href: resolved.href,
      host: 'example-site.test',
    })
    expect(resolveCorvusLink(href)).toMatchObject({ kind: 'external' })
    expect(kindOf(href, { currentUrl: PAGE })).not.toBe('internal')
    expect(kindOf(href, { currentUrl: PAGE })).toBe('external')
  })

  it('keeps an encoded slash a path on this site, as the parser does', () => {
    // `%2F` is not a path separator to the parser, so `/./%2F/host` resolves
    // to the single-slash pathname `/%2F/host`, and it stays that way
    // through the router's second parse.
    const href = '/./%2F/evil.test/x'
    expect(new URL(href, PAGE).pathname).toBe('/%2F/evil.test/x')
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toEqual({
      kind: 'internal',
      href: '/%2F/evil.test/x',
      navigation: 'router',
    })
    expect(nextFallbackDestination('/%2F/evil.test/x', PAGE).origin).toBe(
      ORIGIN,
    )
  })

  it.each([
    ['https://user@example-site.test/tech', 'a username'],
    ['https://:secret@example-site.test/tech', 'a password'],
    ['https://user:secret@example-site.test/tech', 'both'],
  ])('confirms a same-site URL with userinfo: %j (%s)', (href) => {
    expect(new URL(href).origin).toBe(ORIGIN)
    expect(resolveCorvusLink(href, { currentUrl: PAGE })).toMatchObject({
      kind: 'external',
      host: 'example-site.test',
    })
  })
})

/**
 * #626 re-review, blocking. The router test used to stop at the mock. This
 * follows the string `router.push` receives through what Next does with it
 * ({@link nextFallbackDestination}) and asserts it lands on the origin it was
 * classified on, for every internal case these tests know.
 */
describe('the router target cannot be reinterpreted (#626 re-review)', () => {
  const PAGES = [
    'https://example-site.test/',
    'https://example-site.test/articles/one?ref=x#top',
    'https://preview.test/corvus',
  ]
  const INTERNAL = [
    '/tech',
    '/',
    '/articles/from-neon-to-supabase',
    '/uses/../tech',
    '/%2e%2e/tech',
    '/./tech',
    '\u0001/tech',
    '\t/tech',
    '/te\tch',
    '/%09/evil.test/x',
    '/%2F/evil.test/x',
    '/./%2F/evil.test/x',
    '/%5Cexample.test/x',
    '/tech?',
    '/tech#',
    '/tech?q=a\\b',
    '#top',
    '#',
    '?',
    '?q=corvus',
    '?q=corvus#top',
    'https://example-site.test/tech?a=1#b',
    'https://example-site.test/tech?',
    'https://preview.test/tech',
    'HTTPS://EXAMPLE-SITE.TEST/tech',
  ]

  // The `//` cases are in the corpus too: whatever they are classified as,
  // nothing internal may land anywhere but the origin it was classified on.
  const CORPUS = [...INTERNAL, ...DOUBLE_SLASH_PATHNAMES.map(([href]) => href)]

  for (const page of PAGES) {
    it.each(CORPUS)(
      `lands %j on the classified origin from ${page}`,
      (href) => {
        const target = resolveCorvusLink(href, { currentUrl: page })
        if (target.kind !== 'internal') return
        const classified = new URL(href, page).origin

        if (target.navigation === 'document') {
          // A document load of an absolute URL on another internal origin: the
          // router is not involved, and the browser parses it once.
          expect(new URL(target.href).origin).toBe(classified)
          expect(classified).not.toBe(new URL(page).origin)
          return
        }

        // Where Next really sends it first, so a failure names the escape.
        expect(nextFallbackDestination(target.href, page).origin).toBe(
          classified,
        )
        expect(new URL(target.href, page).origin).toBe(classified)
        expect(classified).toBe(new URL(page).origin)
        expect(target.href).toMatch(/^(?:\/(?![/\\])|[?#])/)
        expect(target.href.startsWith('//')).toBe(false)
      },
    )
  }

  it('classifies the expected cases as router navigations', () => {
    // Guard against the loop above passing vacuously.
    const page = PAGES[1] as string
    const routed = INTERNAL.filter(
      (href) =>
        resolveCorvusLink(href, { currentUrl: page }).kind === 'internal',
    )
    expect(routed).toHaveLength(INTERNAL.length - 1)
  })
})

/**
 * The invariant `CorvusReplyLink` asserts before every `router.push`.
 */
describe('isRouterPath', () => {
  it.each(['/', '/tech', '/tech?a#b', '?', '?q=1', '#', '#top', '/%2F/x'])(
    'accepts %j',
    (value) => {
      expect(isRouterPath(value)).toBe(true)
    },
  )

  it.each([
    '',
    '//evil.test/x',
    '/\\evil.test/x',
    'https://example-site.test/tech',
    'tech',
    ' /tech',
    '/\t/evil.test/x',
    '/\n/evil.test/x',
    '/te\u0000ch',
    '\\/evil.test/x',
  ])('refuses %j', (value) => {
    expect(isRouterPath(value)).toBe(false)
  })

  // Standalone (#626 standards review): these pass the string-shape check,
  // starting with exactly one `/`, and only gain a `//` pathname when the
  // parser removes the dot segment. Next's fallback would then read that
  // pathname as another host, so the guard refuses them on its own parse,
  // without relying on `resolveCorvusLink` to have normalized them first.
  it.each([
    ['/.//x', 'a single-dot segment'],
    ['/..//x', 'a double-dot segment'],
    ['/a/..//x', 'a segment and a double-dot'],
    ['/%2e//x', 'an encoded single dot'],
    ['/%2E%2E//x', 'an encoded double dot'],
    ['/.\\/x', 'a dot, then a backslash'],
    ['/./\\x', 'a dot segment, then a backslash'],
  ])('refuses %j, which parses to a // pathname (%s)', (value) => {
    expect(value).toMatch(/^\/(?![/\\])/)
    expect(new URL(value, 'https://example-site.test/').pathname).toMatch(
      /^\/\//,
    )
    expect(isRouterPath(value)).toBe(false)
  })

  it('accepts /./%2F/x, which parses to a single-slash pathname', () => {
    // An encoded slash is not a separator, so the dot segment goes and the
    // pathname is `/%2F/x`: a path on this site through both of Next's parses.
    expect(new URL('/./%2F/x', 'https://example-site.test/').pathname).toBe(
      '/%2F/x',
    )
    expect(isRouterPath('/./%2F/x')).toBe(true)
  })
})
