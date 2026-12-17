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

/** Options for {@link isInternalCorvusLink}. */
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

/** The first of `candidates` that parses as a URL. */
function firstUrl(...candidates: Array<string | undefined>): URL {
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      return new URL(candidate)
    } catch {
      // Try the next one.
    }
  }
  return new URL(FALLBACK_BASE)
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

  let page: URL | undefined
  try {
    page = options.currentUrl ? new URL(options.currentUrl) : undefined
  } catch {
    page = undefined
  }
  const base = page ?? firstUrl(getSiteUrl())

  let url: URL
  try {
    // The RAW href, not `form`: this is the same parse the browser and
    // `router.push` will make, so what is classified is what is visited.
    url = new URL(href, base)
  } catch {
    return null
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

  const currentHost = options.currentHost ?? page?.host
  if ((currentHost && url.host === currentHost) || isInternalHost(url.host)) {
    return { url, base, form }
  }
  return null
}

/**
 * The string an internal link renders as its `href` and hands the router.
 *
 * @remarks Always derived from the resolved URL, never the raw href. A
 * fragment or query keeps its document-relative form, since neither can leave
 * the current document. A path on the current origin is
 * `pathname + search + hash`, unless the pathname itself begins with `//`
 * (`/.//host/x` normalizes to that): read again as a bare path, that string is
 * protocol-relative, so it goes absolute. Another internal origin (a link to
 * the configured site from a preview deploy) stays absolute, as
 * `router.push` of the absolute URL always did.
 */
function navigationTarget({ url, base, form }: ResolvedInternal): string {
  if (form.startsWith('#') && url.hash) return url.hash
  if (form.startsWith('?') && url.search) return url.search + url.hash
  if (url.origin === base.origin && !url.pathname.startsWith('//')) {
    return url.pathname + url.search + url.hash
  }
  return url.href
}

/**
 * Does this href in a Corvus reply stay on this site? (#144)
 *
 * @remarks streamdown `^2.5.0` guards EVERY link by default — its
 * `Streamdown` defaults are `linkSafety = { enabled: true }` (verified in
 * `node_modules/streamdown/dist/chunk-BO2N2NFS.js`, 2026-09-02) — and the
 * modal it shows is hard-coded external framing: "Open external link?" /
 * "You're about to visit an external website." So the `/tech` citation that
 * grounding (#82) works hard to produce greeted the visitor with a warning
 * that it was leaving the site, to go to the site.
 *
 * The fix is NOT `enabled: false`. Corvus is a broad assistant
 * (`CORVUS_SYSTEM_PROMPT`) and legitimately names off-site URLs; those should
 * keep their confirmation. What was wrong is that the guard could not tell
 * the two apart, and this predicate is the definition that does.
 *
 * #144 fed it to streamdown's `linkSafety.onLinkCheck`, which removed the
 * modal from internal links but left them rendering as a `<button>` that
 * `window.open`s a new tab. #158 replaces streamdown's link component
 * outright (`components.a` in `CorvusChat.tsx`), so the same predicate now
 * decides between a real same-tab `<a href>` and our own confirmation — see
 * {@link classifyCorvusLink}.
 *
 * ## Decided on the resolved URL (#626 review)
 *
 * The href is resolved the way the browser and Next's router will resolve
 * it — `new URL(href, currentUrl)`, or against the configured site URL on the
 * server — and the answer is about THAT URL: internal only when its scheme is
 * `http(s)` and its host is this site's. It used to be decided on the raw
 * string's prefix (a leading `/`, but not `//` or `/\`), which was sound
 * only while `rehype-harden` rewrote slash-prefixed hrefs first. The WHATWG
 * parser removes ASCII tab and newline anywhere in a URL, and strips leading
 * and trailing C0 controls and spaces, so a raw HTML
 * `<a href="/&#9;/evil.example/x">` passed the prefix check and resolved to
 * `https://evil.example/x` `[measured, node 24]`. Resolving first closes
 * that class, along with `//host` and `/\host`, which resolve off-site
 * too. An encoded `%09` is not stripped and stays a path on this site.
 *
 * Only the forms Corvus is asked to write are candidates at all: after the
 * parser's own stripping, an href must start with `/`, `#` or `?`, or carry a
 * scheme. A bare word (`tech`) or leading backslash (`\\host`) is not
 * resolved and answers `false`.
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
 * dialer link does not. This predicate answers a different question — may
 * this link skip a safety confirmation? — and answers `false` for every
 * non-`http(s)` scheme, so a `mailto:` Corvus emits keeps its prompt rather
 * than silently opening a mail client. {@link classifyCorvusLink} gives that
 * prompt honest copy.
 *
 * Conservative in the same direction throughout: it answers `true` only for
 * what it can positively identify as this site, so anything unparseable — a
 * `javascript:` URL, an empty string, a bare word — falls through to `false`
 * and keeps its confirmation. Guessing wrong toward `false` costs one extra
 * click; guessing wrong toward `true` silently removes the warning this guard
 * exists for.
 *
 * @param href - The link target streamdown is about to open.
 * @param options - See {@link InternalCorvusLinkOptions}.
 * @returns True when the link stays on this site.
 */
export function isInternalCorvusLink(
  href: string | null | undefined,
  options: InternalCorvusLinkOptions = {},
): boolean {
  return resolveInternal(href, options) !== null
}

/**
 * The href streamdown emits for a link whose markdown has not finished
 * streaming (`parseIncompleteMarkdown`).
 *
 * @remarks Not a URL and never navigable. streamdown's own link component
 * carries the same sentinel as `data-incomplete` and refuses to act on a
 * click; {@link classifyCorvusLink} names it so our replacement component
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
 * @remarks For `internal`, the resolved destination (see
 * {@link resolveCorvusLink}); for the confirmed kinds, the href as written;
 * for `incomplete`, none.
 */
export type CorvusLinkTarget =
  | { kind: 'internal'; href: string }
  | { kind: 'external' | 'mailto' | 'tel'; href: string | undefined }
  | { kind: 'incomplete'; href: undefined }

/**
 * Classify a link target in a Corvus reply, and name where it goes.
 *
 * @remarks Built ON the same resolution as {@link isInternalCorvusLink}:
 * that is the conservative "is this definitely this site" answer and stays
 * the only place the host rules live. This adds two things. It tells the
 * three flavours of "not this site" apart, so the confirmation can say
 * something true; anything it cannot positively identify as `mailto:`/`tel:`
 * is `external`. And for an internal link it returns the resolved,
 * normalized destination rather than the raw href (#626 review), so the
 * `<a href>`, the router call and the classification all name one URL.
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
  if (internal) return { kind: 'internal', href: navigationTarget(internal) }

  const target = typeof href === 'string' ? href : undefined

  // Scheme sniffed off the raw string rather than through `new URL`, because
  // `mailto:`/`tel:` are opaque-path URLs: `new URL('tel:+15550100').protocol`
  // is `tel:` but `.host` is empty, so nothing downstream would use the parse.
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase()
  if (scheme === 'mailto') return { kind: 'mailto', href: target }
  if (scheme === 'tel') return { kind: 'tel', href: target }

  return { kind: 'external', href: target }
}

/**
 * Classify a link target in a Corvus reply.
 *
 * @remarks The kind alone, from {@link resolveCorvusLink}.
 *
 * @param href - The link target.
 * @param options - See {@link InternalCorvusLinkOptions}.
 * @returns The link's kind.
 */
export function classifyCorvusLink(
  href: string | null | undefined,
  options: InternalCorvusLinkOptions = {},
): CorvusLinkKind {
  return resolveCorvusLink(href, options).kind
}
