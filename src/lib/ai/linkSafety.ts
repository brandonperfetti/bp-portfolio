import { isInternalHost } from '@/lib/link-utils'
import { getSiteUrl } from '@/lib/site'

/** Prefixes that can only ever address the current document or origin. */
const RELATIVE_PREFIXES = ['/', '#', '?'] as const

/** A URL scheme at the start of an href, as `new URL` would read it. */
const SCHEME = /^([a-z][a-z0-9+.-]*):/i

/**
 * Base used when neither the page URL nor `NEXT_PUBLIC_SITE_URL` parses.
 *
 * @remarks `localhost` is already this site in `isInternalHost`, so this
 * grants nothing the host rules did not, and it keeps a relative link
 * internal when the configured URL is malformed, as it was before #626.
 */
const FALLBACK_BASE = 'http://localhost/'

/** Options for {@link resolveCorvusLink}. */
export interface InternalCorvusLinkOptions {
  /**
   * Host currently being served (`window.location.host`), when known.
   *
   * @remarks Omitted on the server and in tests that assert the pure
   * configured-host behaviour. Read from {@link currentUrl} when that is
   * given and this is not.
   */
  currentHost?: string
  /**
   * URL of the page the link is on (`window.location.href`), when known.
   *
   * @remarks The base a relative href resolves against, the same one the
   * browser and Next's router use. On the server, and when it is omitted or
   * does not parse, the configured site URL stands in.
   */
  currentUrl?: string
}

/**
 * The href as the WHATWG URL parser sees it before it resolves anything.
 *
 * @remarks The parser drops leading and trailing C0 controls and spaces and
 * removes every ASCII tab, LF and CR wherever it sits. This copy is used only
 * to decide which FORM the href takes (relative, or with a scheme); the
 * resolution itself always parses the raw href, so the two cannot disagree.
 */
function parserView(href: string): string {
  return href
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/[\t\n\r]/g, '')
}

/**
 * `value` as an `http(s)` URL, else undefined.
 *
 * @remarks A scheme-less setting such as `example-site.test:443` parses as an
 * opaque URL with the scheme `example-site.test:`, which cannot resolve a
 * relative path, so only an `http(s)` URL is a base (#626 review).
 */
function httpUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url
      : undefined
  } catch {
    return undefined
  }
}

/** The first of `candidates` that parses as an `http(s)` URL. */
function firstUrl(...candidates: Array<string | undefined>): URL {
  for (const candidate of candidates) {
    const url = httpUrl(candidate)
    if (url) return url
  }
  return new URL(FALLBACK_BASE)
}

/** The base an href resolves against: the page URL, else the configured site. */
function resolutionBase(options: InternalCorvusLinkOptions): {
  base: URL
  page: URL | undefined
} {
  const page = httpUrl(options.currentUrl)
  return { base: page ?? firstUrl(getSiteUrl()), page }
}

/** An href that resolves to this site, with the base it resolved against. */
interface ResolvedInternal {
  url: URL
  base: URL
  form: string
}

/**
 * Resolve an href the way the browser will, and keep it only if it lands on
 * this site. The one place the internal decision is made (#626 review).
 */
function resolveInternal(
  href: string | null | undefined,
  options: InternalCorvusLinkOptions,
): ResolvedInternal | null {
  if (typeof href !== 'string') return null

  const form = parserView(href)
  if (form.length === 0) return null

  // Only the forms Corvus is asked to emit: a site-relative path, fragment or
  // query, or an absolute URL. A bare word (`tech`) or a leading backslash
  // (`\\host`) would also resolve against the base, but it is not a form
  // Corvus writes, and unknown keeps its confirmation.
  if (
    !RELATIVE_PREFIXES.some((prefix) => form.startsWith(prefix)) &&
    !SCHEME.test(form)
  ) {
    return null
  }

  const { base, page } = resolutionBase(options)

  let url: URL
  try {
    // The RAW href, not `form`: this is the same parse the browser and
    // `router.push` will make, so what is classified is what is visited.
    url = new URL(href, base)
  } catch {
    return null
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

  // Credentials in a link are never a citation, and a host-looking prefix
  // before an `@` is a classic way to disguise where a link goes.
  if (url.username || url.password) return null

  // A pathname that starts with `//` (`/.//host/x`, `/..//host/x`, `/%2e//`,
  // with or without the tabs and backslashes the parser drops or turns into
  // slashes) is a path on this site, but Next's full-page fallback strips the
  // origin and `location.assign`s the bare pathname, which then reads as
  // protocol-relative and leaves the site (#626 re-review). Corvus never cites
  // such a path, so it is not internal: it keeps the confirmation.
  if (url.pathname.startsWith('//')) return null

  const currentHost = options.currentHost ?? page?.host
  if ((currentHost && url.host === currentHost) || isInternalHost(url.host)) {
    return { url, base, form }
  }
  return null
}

/**
 * Fixed base {@link isRouterPath} parses a candidate against.
 *
 * @remarks `.invalid` never resolves, and the base has a path and a query so
 * that a bare `?` or `#` resolves the way it does on a real page. Nothing is
 * fetched from it; only the parse is read.
 */
const ROUTER_PATH_PROBE = new URL('https://router-path.invalid/probe/page?q')

/**
 * Can this string be handed to `router.push` without leaving the page's
 * origin, however the router reads it? (#626 re-review)
 *
 * @remarks Next 16 resolves a push against `location.href` and, when it falls
 * back to a document load on the same origin, `location.assign`s
 * `pathname + search + hash`, which the browser parses again. This answers
 * on its own, without trusting the caller to have normalized the string:
 *
 * - **No control characters or spaces.** The URL parser strips ASCII tab and
 *   newline anywhere and leading C0 controls or spaces before it looks, so
 *   any C0 control, space or DEL fails.
 * - **The shape of a same-document reference.** It starts with exactly one
 *   `/` (not `//` or `/\`, which read as protocol-relative), or with `?` or
 *   `#`.
 * - **The parse agrees.** Resolved against a fixed probe origin, it keeps
 *   that origin, and its normalized pathname does not start with `//`. That
 *   is what refuses an unnormalized string that only gains a `//` pathname
 *   when the parser removes a dot segment (`/.//host/x`, `/..//host/x`,
 *   `/%2e//host/x`, `/.\/host/x`), which the fallback's second parse would
 *   read as another host. An encoded slash is not a separator, so
 *   `/./%2F/host/x` parses to the single-slash `/%2F/host/x` and passes.
 *
 * A `?` or `#` target inherits the page's own pathname in the real parse,
 * where the probe supplies `/probe/page`, so this answer holds only on a page
 * whose pathname does not start with `//`. `resolveCorvusLink` already
 * refuses to call a link internal on such a page (its resolved pathname would
 * start with `//`).
 *
 * `resolveCorvusLink` only returns strings the parser serialized, so this is
 * the assertion `CorvusReplyLink` makes at the call; it is not a second
 * classifier, and it does not decide what is this site.
 *
 * @param target - The string about to be pushed.
 * @returns True when it is a same-origin path, query or fragment through both
 *   of Next's parses.
 */
export function isRouterPath(target: string): boolean {
  if (/[\u0000-\u0020\u007f]/.test(target)) return false
  if (!/^(?:\/(?![/\\])|[?#])/.test(target)) return false
  let url: URL
  try {
    url = new URL(target, ROUTER_PATH_PROBE)
  } catch {
    return false
  }
  return (
    url.origin === ROUTER_PATH_PROBE.origin && !url.pathname.startsWith('//')
  )
}

/**
 * How an internal link navigates, and the string it renders and acts on.
 *
 * @remarks On the page's own origin the target is `url.href` with the origin
 * sliced off, so the path, query and fragment are exactly as the parser
 * serialized them, a bare `?` or `#` included. A `?` or `#` link keeps its
 * document-relative form from that same string, since neither can leave the
 * current document. Another internal origin (a link to the configured site
 * from a preview deploy) is left to the browser as a document load of the
 * absolute URL; the router never sees it. The same-origin string is checked
 * with {@link isRouterPath} before it is returned, and one that fails it is
 * not internal.
 */
function navigationTarget({ url, base, form }: ResolvedInternal): {
  href: string
  navigation: 'router' | 'document'
} | null {
  if (url.origin !== base.origin) {
    return { href: url.href, navigation: 'document' }
  }
  const rest = url.href.slice(url.origin.length)
  let href = rest
  if (form.startsWith('#')) href = rest.slice(rest.indexOf('#'))
  else if (form.startsWith('?')) href = rest.slice(rest.indexOf('?'))
  if (!isRouterPath(href)) return null
  // Next 16.4.6 runs `decodeURIComponent` on the fragment of every push
  // (`app-router-state.js`) and does not catch it, so a fragment with a stray
  // `%` (`#100%`) throws inside the router. The browser takes such a URL
  // as written, so it goes to the browser as a document navigation of the
  // resolved, same-origin URL (#626 review).
  if (!decodes(url.hash.slice(1)))
    return { href: url.href, navigation: 'document' }
  return { href, navigation: 'router' }
}

/** Does `value` survive `decodeURIComponent`? */
function decodes(value: string): boolean {
  try {
    decodeURIComponent(value)
    return true
  } catch {
    return false
  }
}

/**
 * Where an off-site link really goes, for its confirmation.
 *
 * @remarks Resolved against the same base as an internal link, so the dialog
 * names, and Open link opens, the URL the browser would visit rather than
 * the string as written (`//host/x`, `/<tab>/host/x`). Only an `http(s)` URL
 * with a host is resolved; anything else stays as written, with no host.
 */
function externalTarget(
  href: string | undefined,
  options: InternalCorvusLinkOptions,
):
  | { kind: 'external'; href: string | undefined; host?: string }
  | { kind: 'incomplete'; href: undefined } {
  if (href === undefined) return { kind: 'external', href }
  let url: URL
  try {
    url = new URL(href, resolutionBase(options).base)
  } catch {
    // Not a URL the browser could open either (`https://` with no host):
    // `window.open` would throw on it, so it gets no destination and renders
    // as text (#626 review).
    return { kind: 'incomplete', href: undefined }
  }
  if ((url.protocol === 'http:' || url.protocol === 'https:') && url.host) {
    return { kind: 'external', href: url.href, host: url.host }
  }
  return { kind: 'external', href }
}

/**
 * The href streamdown emits for a link whose markdown has not finished
 * streaming (`parseIncompleteMarkdown`).
 *
 * @remarks Not a URL and never navigable. streamdown's own link component
 * carries the same sentinel as `data-incomplete` and refuses to act on a
 * click; {@link resolveCorvusLink} names it so our replacement component
 * (#158) can do the same instead of classifying `streamdown:` as a hostile
 * scheme and offering to open it.
 */
export const STREAMDOWN_INCOMPLETE_LINK = 'streamdown:incomplete-link'

/**
 * What kind of destination a link in a Corvus reply points at (#158).
 *
 * @remarks Four kinds, because the visitor-facing consequence differs for
 * each and the confirmation copy has to be honest about which one they are
 * about to get:
 *
 * - `internal` — this site. Navigates in the same tab, no confirmation.
 * - `mailto` / `tel` — a hand-off to another application on the visitor's
 *   device. Confirmed, but "You're about to visit an external website" was a
 *   lie about both (#158 item c); they get their own copy.
 * - `external` — a genuinely off-site page. Confirmed, new tab.
 *
 * `incomplete` is not a destination at all — see
 * {@link STREAMDOWN_INCOMPLETE_LINK}.
 */
export type CorvusLinkKind =
  'internal' | 'external' | 'mailto' | 'tel' | 'incomplete'

/**
 * A Corvus reply link's kind, and the href to render and act on.
 *
 * @remarks For `internal`, the resolved destination and how to reach it:
 * `router` for a path on the page's origin, which always passes
 * {@link isRouterPath}, and `document` for an absolute URL the browser
 * navigates to itself: one on another internal origin, or one on this origin
 * whose fragment Next's router cannot decode. For `external`, the
 * resolved URL and its host when it is `http(s)`, else the href as written.
 * For `mailto` and `tel`, the href as written; for `incomplete` (a link
 * still streaming, or one no URL parser accepts), none. See
 * {@link resolveCorvusLink}.
 */
export type CorvusLinkTarget =
  | { kind: 'internal'; href: string; navigation: 'router' | 'document' }
  | { kind: 'external'; href: string | undefined; host?: string }
  | { kind: 'mailto' | 'tel'; href: string | undefined }
  | { kind: 'incomplete'; href: undefined }

/**
 * Classify a link target in a Corvus reply, and name where it goes.
 *
 * @remarks The one decision `CorvusReplyLink` acts on, and the module's one
 * classifier. Every link Streamdown's sanitize schema keeps comes here.
 *
 * ## Why a classifier at all (#144, #158)
 *
 * streamdown `^2.5.0` guards EVERY link by default — its `Streamdown`
 * defaults are `linkSafety = { enabled: true }` (verified in
 * `node_modules/streamdown/dist/chunk-BO2N2NFS.js`, 2026-09-02) — and the
 * modal it shows is hard-coded external framing: "Open external link?" /
 * "You're about to visit an external website." So the `/tech` citation that
 * grounding (#82) works hard to produce greeted the visitor with a warning
 * that it was leaving the site, to go to the site. The fix is NOT
 * `enabled: false`: Corvus is a broad assistant (`CORVUS_SYSTEM_PROMPT`) and
 * legitimately names off-site URLs, which keep their confirmation. #158
 * replaces streamdown's link component outright (`components.a` in
 * `CorvusChat.tsx`), and this decides between a real same-tab `<a href>` and
 * our own confirmation, and which confirmation.
 *
 * ## The kinds
 *
 * - `internal` — this site. Renders the resolved, normalized destination
 *   rather than the raw href (#626 review), so the `<a href>`, the router
 *   call and the classification all name one URL, and says whether the
 *   router or the browser makes the navigation: `router` for a path on the
 *   page's own origin, which always passes {@link isRouterPath}, and
 *   `document` for an absolute URL on another internal origin. A same-origin
 *   target that would not pass is answered `external`.
 * - `external` — not positively this site. Confirmed; carries the resolved
 *   URL and host the confirmation shows and opens when it is `http(s)`.
 * - `mailto` / `tel` — a hand-off to another application. Confirmed, with
 *   honest copy (#158 item c).
 * - `incomplete` — streamdown's mid-stream sentinel, not a destination.
 *
 * ## Decided on the resolved URL (#626 review)
 *
 * The href is resolved the way the browser and Next's router will resolve
 * it — `new URL(href, currentUrl)`, or against the configured site URL on the
 * server — and the answer is about THAT URL: internal only when its scheme is
 * `http(s)` and its host is this site's. It used to be decided on the raw
 * string's prefix, which was sound only while `rehype-harden` rewrote
 * slash-prefixed hrefs first. The WHATWG parser removes ASCII tab and newline
 * anywhere in a URL, and strips leading and trailing C0 controls and spaces,
 * so a raw HTML `<a href="/&#9;/evil.example/x">` passed the prefix check and
 * resolved to `https://evil.example/x` `[measured, node 24]`. Resolving first
 * closes that class, along with `//host` and `/\host`. An encoded `%09` is
 * not stripped and stays a path on this site.
 *
 * Two same-site URLs are still not internal (#626 re-review): one whose
 * normalized pathname starts with `//` (`/.//host/x`, `/..//host/x`,
 * `/%2e//host/x`), because Next's full-page fallback strips the origin and
 * loads the bare pathname, which reads as protocol-relative; and one with
 * userinfo (`https://user@this-site/x`), which is never a citation. Both keep
 * the confirmation. An encoded slash (`/./%2F/host`) is not a separator to
 * the parser and stays a single-slash path on this site.
 *
 * Only the forms Corvus is asked to write are candidates at all: after the
 * parser's own stripping, an href must start with `/`, `#` or `?`, or carry a
 * scheme. A bare word (`tech`) or leading backslash (`\\host`) is not
 * resolved and is `external`.
 *
 * ## Where "this site" comes from
 *
 * {@link isInternalHost} in `src/lib/link-utils.ts` — the single shared
 * definition, so the site chrome and Corvus cannot drift apart. Nothing is
 * hard-coded here. `currentHost` is this module's one addition, and it is a
 * definition rather than a convenience: a link to the host the visitor is
 * already on cannot be "leaving the site", which is what makes preview and
 * staging deploys (where the measured #144 report came from) correct without
 * naming them. The caller passes it, or the page URL it is read from — this
 * module stays pure, and nothing here touches `window`.
 *
 * ## Where this deliberately DIFFERS from `isExternalHref`
 *
 * `isExternalHref` treats `mailto:` and `tel:` as internal, because its job
 * is deciding whether site chrome needs `target="_blank"` and a mail or
 * dialer link does not. This answers a different question — may this link
 * skip a safety confirmation? — and the answer for every non-`http(s)`
 * scheme is no.
 *
 * Conservative in the same direction throughout: `internal` only for what it
 * can positively identify as this site, so anything else that parses — a
 * `javascript:` URL, an `ftp:` URL — is `external` and keeps its
 * confirmation, and an href that does not parse at all (`https://`) is
 * `incomplete`: text, with nothing to open. Guessing wrong toward `external` costs one extra click;
 * guessing wrong toward `internal` silently removes the warning this guard
 * exists for.
 *
 * @param href - The link target.
 * @param options - See {@link InternalCorvusLinkOptions}.
 * @returns The link's kind and the href to use.
 */
export function resolveCorvusLink(
  href: string | null | undefined,
  options: InternalCorvusLinkOptions = {},
): CorvusLinkTarget {
  const value = typeof href === 'string' ? href.trim() : ''

  if (value === STREAMDOWN_INCOMPLETE_LINK) {
    return { kind: 'incomplete', href: undefined }
  }

  const internal = resolveInternal(href, options)
  const navigation = internal ? navigationTarget(internal) : null
  if (navigation) return { kind: 'internal', ...navigation }

  const target = typeof href === 'string' ? href : undefined

  // Scheme sniffed off the raw string rather than through `new URL`, because
  // `mailto:`/`tel:` are opaque-path URLs: `new URL('tel:+15550100').protocol`
  // is `tel:` but `.host` is empty, so nothing downstream would use the parse.
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase()
  if (scheme === 'mailto') return { kind: 'mailto', href: target }
  if (scheme === 'tel') return { kind: 'tel', href: target }

  return externalTarget(target, options)
}
