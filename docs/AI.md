# AI (Corvus)

## Surface

`/corvus` renders `CorvusChat` (Vercel AI SDK `useChat`) streaming from
`POST /api/ai/chat`. Markdown rendering via streamdown/react-markdown, with
its link component **replaced** rather than configured, so an internal
citation is a real same-tab anchor (see "Links in a reply" below).

## Server enforcement (`src/lib/ai/corvus.ts` + route)

- `CORVUS_SYSTEM_PROMPT` is applied **server-side on every request**; client
  system messages are ignored. Which client roles may reach the model:
  `docs/SECURITY.md` § Corvus (AI chat).
- Request bodies are Zod-validated; oversize/malformed input is rejected.
- Provider/model are env-selected: `AI_CHAT_PROVIDER` (`openai|anthropic`) +
  `AI_CHAT_MODEL`, defaulting to `gpt-5.6-luna` on OpenAI and
  `claude-sonnet-4-5` on Anthropic; `AI_MAX_COMPLETION_TOKENS` caps output.

## bpOS Corvus (#573)

`BPOS_CORVUS_ALLOWED_ORIGINS` enables an exact approved caller for this
deployment. The production app at `https://bpos.brandonperfetti.com` uses
the existing production Clerk instance. The protected
`https://staging.bpos.brandonperfetti.com` can be enabled temporarily for
the same-instance proof, then removed from the API allowlist. The ordinary
`https://bp-os-preview.vercel.app` supports fixture and CORS checks.
Its route does not call Clerk or the provider.

- Approved callers use `BPOS_CORVUS_OPENAI_API_KEY` for chat and query
  embeddings. Set the hard spend limit at the provider and repeat it when
  rotating the key. A missing dedicated key or a non-OpenAI chat provider
  keeps bpOS chat off and returns resting before any bearer is checked.
  Main-site requests keep their own provider.
- A request with no bearer uses the main site's shared anonymous allowance.
  A verified Clerk bearer uses the existing per-user quota. The signed
  issuer matches `BPOS_CORVUS_CLERK_ISSUER`, and its authorized party
  matches the request's exact approved origin. When bpOS chat is enabled,
  missing Clerk verification configuration or an invalid or expired
  token returns HTTP 401 with `code: "sign_in_required"` for a bearer
  request.
- A detected spend limit before streaming returns HTTP 503 with
  `code: "corvus_resting"`. A spend limit during an AI SDK stream emits
  an error part whose `errorText` is `corvus_resting`. Other transient
  provider errors use the normal retry UI. Provider diagnostics are
  kept out of the response.
- bpOS shows a reply through a small renderer: paragraphs, bold, italic,
  simple lists and links. A bpOS request's system text ends with
  `BPOS_REPLY_FORMAT_INSTRUCTION` (`src/lib/ai/corvus.ts`, #622), which
  rules out headings, tables, code blocks, Mermaid, charts, images, raw HTML
  and nested lists, and asks for a shipping trend in a sentence or a short
  list. Since #625 it also asks for every link as Markdown `[label](url)`,
  with the path a retrieved source supplies for a page on this site: bpOS
  turns this site's paths into its own documents and shows images and raw
  HTML as text. Its example paths (`/about`, `/projects/<slug>`,
  `/articles/<slug>`) illustrate the forms sources supply; the shared
  prompt's "Never invent a link" rule still decides where a path may come
  from, and `corvus.test.ts` checks that the line names only routed paths.
  It is added with or without the Build tools. A main-site request's system
  text does not carry it and is unchanged; `route.test.ts` pins both. The
  Build activity eval's bpOS case fails any heading, table, code block, raw
  HTML, image or nested list in the parsed reply. It is a prompt line, not a
  plain-text mode, so bpOS keeps its renderer for anything that slips through.
- Chat Turnstile applies to a bpOS request exactly as to a main-site one.
  Don't arm it until bpOS sends tokens (§ Guardrails, Turnstile, #658).

## The host page (#217 phase 2, 2026-11-25)

A `corvusChat` block knows which document it sits on (`hostDoc`, the
`{ collection, id }` pair `RenderBlocks` already threads to its blocks) and
sends it with each turn as `pageContext`. The prompt then says which page the
visitor is on, so "this page" and "this article" have a referent.

- **A reference, never text.** `pageContextSchema` (`src/lib/ai/pageContext.ts`)
  is strict: `collection` is `pages` or `posts`, `id` a positive integer, and
  any other key is a 400. The title and path are read back by
  `resolveHostDocument` from the published view (`draft: false`,
  `_status = published`, `overrideAccess: false`); a gated post is named only
  to a viewer `canAccess` admits. The title is reduced to one quoted line of
  at most 160 characters, with double quotes, square and angle brackets and
  backticks removed, before it enters the prompt. It is never a link label:
  the line offers `[this page](<path>)`, so an editor-written title cannot
  change the link the instruction offers. A bare URL in a title still reaches
  the prompt as quoted text.
- **Never a reason to fail.** Unknown id, draft, gated, no public path, a
  database error, or a lookup slower than one second: every one is `null`, and
  the turn runs as a `/corvus` turn does. It resolves alongside retrieval
  (`Promise.all`), so it adds no serial round-trip.
- **Gated on presence.** `buildGroundedSystem(snippets, host)` adds
  `hostPageContextLine` after the positioning paragraph (or after the bare
  persona prompt on an ungrounded turn) only when a host resolves. `/corvus`
  sends no `pageContext` and omits this line. `groundedSystem.test.ts` pins
  the current no-host prompt bytes and the line that a resolved host adds.
- **It names the page and nothing more.** The line says the page's text is not
  in it, so Corvus answers about the page's content from retrieved passages or
  says it does not have them; it may link the page itself. Biasing retrieval
  toward the host page (spike #192's option b) is deliberately not done.

## What the provider is sent, and asked to keep (#366)

**Sent.** Each chat turn sends the provider the server-built system prompt
(with any retrieval snippets, and the host page's title and path when the chat
is a page-builder block), the visitor's conversation — the most recent
`maxMessages`, earlier replies included — and the reasoning-effort cap. When a
turn uses Build, the validated showcase result also goes to the chat model. The
retrieval query also goes to OpenAI embeddings (`src/lib/ai/embeddings.ts`),
whatever the chat provider. The site keeps no copy: the chat route writes
nothing to the database and `CorvusChat` uses no browser storage.

**Asked to keep: nothing.** `corvusProviderOptions()` puts `store: false` on
every OpenAI Responses call (Brandon, 2026-11-18). The organization's data
controls log Responses calls by default unless the request says
`store=false` (read 2026-11-18). OpenAI may still keep the request for a
limited time for abuse monitoring under its own data-retention policy; that
is not something the request controls. Embedding requests have no `store`
option. The Anthropic path ignores the `openai` namespace.

**What `store: false` changes in a conversation.** `@ai-sdk/openai@3.0.87`
used to send each earlier reply as an `item_reference` to OpenAI's stored
copy, using the item ids the browser echoes back. With `store: false` it
resends each earlier reply as text, asks for `reasoning.encrypted_content` on
a reasoning model so the reasoning travels back with the conversation, and
drops, with a warning, any reasoning part without it. That last case is a tab
opened before the change: its answers still go back as text, only their
reasoning is lost. `src/lib/ai/corvus.test.ts` pins all three on the wire
through a stub `fetch`; whether OpenAI accepts the resent items is a live
multi-turn check on a preview, not something the stub can show.

## Guardrails (`src/lib/security/`)

- `limiter.ts`: Upstash Redis rate limits — per-minute and daily quota,
  keyed by (HMAC-hashed) IP for anonymous requests and by Clerk `userId`
  for signed-in ones (the route builds the key; see the chatGate bullet).
  The contact form shares this limiter, keyed `contact:<HMAC of the IP>`
  (#364); no limiter key carries a raw IP (`docs/SECURITY.md` § End-user
  authorization (Clerk)).
  Without Upstash env, dev fails open; with Upstash configured but
  failing, the route fails closed with a 503 (#390, `limiterOutage.ts`).
  Both: `docs/SECURITY.md` § Operational data and infrastructure.
- `guardrails.ts`: shared quota/limit application; kill switches
  `CORVUS_DISABLE_CHAT` / `CORVUS_DISABLE_IMAGE` (renamed from `HERMES_*`,
  #77). The in-memory `applyRateLimit`/`applyDailyQuota` here are
  the DEV-ONLY fallback for `limiter.ts` — not a prod path.
- `chatGate.ts` (#74, folds #18): anonymous free-message soft-gate — a
  CUMULATIVE per-IP count in Upstash (default 3, `CORVUS_ANON_FREE_MESSAGES`),
  distinct from
  `limiter.ts`'s per-minute/daily RATE. The (N+1)th anonymous chat request
  returns `{ code: 'sign_in_required' }` (HTTP 401) BEFORE the model runs;
  the client (`CorvusChat.tsx`) renders a Clerk sign-in prompt, not an
  error. Signed-in users skip the free-gate and are keyed by `userId` (not
  IP) in `limiter.ts` at a higher ceiling
  (`CORVUS_CHAT_RATE_LIMIT_PER_MINUTE_AUTHED` / `CORVUS_CHAT_DAILY_QUOTA_AUTHED`).
  Where each decision's inputs come from: `docs/SECURITY.md` § End-user
  authorization (Clerk).
- Turnstile (wired 2026-08-10, env-gated): the contact form enforces
  whenever `TURNSTILE_SECRET_KEY` + `NEXT_PUBLIC_TURNSTILE_SITE_KEY`
  exist; chat is armed separately via the `TURNSTILE_PROTECT_CHAT` /
  `NEXT_PUBLIC_TURNSTILE_PROTECT_CHAT` pair (both `'true'`, in lockstep).
  Chat ships disarmed by design — its worst case is already bounded by
  limits/quotas, and Turnstile's script is blocked by some privacy
  blockers, which would break the signature feature. Arm on observed
  abuse; soak-test armed on staging first. Client flow:
  `useTurnstileToken` (invisible, fresh single-use token per request,
  degrades to `null` when blocked so the server stays the decider).
  **bpOS gets the same check, with no exemption (#658, Brandon
  2026-12-29).** A bpOS-origin request reaches the same Turnstile block in
  `route.ts`. bpOS sends no token today; brandonperfetti/bp-os#2 has it send
  its own, from the same widget. So before arming chat (both flags
  `'true'`, with `TURNSTILE_SECRET_KEY` set), two things must be in place:
  bp-os#2 live on bpOS, and the deployment's widget allowing
  `bpos.brandonperfetti.com` and `staging.bpos.brandonperfetti.com`. Armed
  without them, every bpOS chat, signed-in ones included, gets HTTP 403;
  disarmed, nothing is checked and bpOS chat is unaffected. A widget
  hostname also allows its subdomains (Cloudflare's hostname-management
  docs), so production's widget (`bp-portfolio-prod`, listing
  `brandonperfetti.com`) covers both. The staging widget (`bp-portfolio`,
  listing `staging.brandonperfetti.com`) covers neither: a bpOS host
  chatting against a staging deployment with the check armed needs its
  hostname added there. Both widgets' hostnames were read on 2027-01-02
  UTC (#658). `route.test.ts` pins the shared check for both origins.
- Responses degrade with friendly copy when limited/disabled — keep that UX.

## Links in a reply (#144)

streamdown `^2.5.0` defaults to `linkSafety = { enabled: true }`, which guards
**every** link with a confirmation modal whose copy is hard-coded external
framing ("Open external link?" / "You're about to visit an external
website."). Uncontested, that means the `/tech` citation grounding exists to
produce warns the visitor they are leaving the site — to go to the site.

#144 configured that guard with `linkSafety={{ enabled: true, onLinkCheck }}`,
which removed the modal from internal links and left everything else. **#158
replaced the link component instead**, and that is the shape today.

**Brandon's rule (#158, 2026-09-04): internal links navigate in the same tab;
only external links open a new tab, and only they keep the confirmation.**

`CorvusChat.tsx` passes `components={{ a: CorvusReplyLink }}` and **no
`linkSafety` at all**. That is the only seam that can produce a real anchor:
streamdown 2.5.0's `linkSafety` branch renders a `<button>` unconditionally
and `renderModal` replaces the dialog, never the trigger
(`dist/chunk-BO2N2NFS.js`, verified 2026-09-04), while a user `components`
entry wins outright over the default map (`{...defaults, ...user}`, same
file). With `CorvusReplyLink` mounted, `Lo` never renders, so keeping
`linkSafety` would be configuration for a component that does not exist.

The cost of owning the anchor is owning the confirmation, which streamdown
does not export. `CorvusReplyLink` renders its own — **on the shadcn `Dialog`
primitive** (`src/components/ui/dialog.tsx`, #169), not hand-rolled. That
primitive wraps Radix from the **unified `radix-ui` package**, which has been a
dependency since the shadcn stack landed and already backs
`src/components/consent/CookieDialog.tsx`; #158's note that
`@radix-ui/react-dialog` "is not a dependency" was true only of the scoped
twin, and adding it would have put a second copy of the same primitive in the
tree. No manifest change was needed or made.

What that buys, against `docs/ACCESSIBILITY.md`'s overlay rule — "overlays trap
and restore focus":

- Radix owns the **focus trap** (Tab and Shift+Tab cycle within the dialog),
  the **focus restore**, **Escape**, outside-click dismissal, the **portal**
  and `role="dialog"`. None of it is hand-rolled any more: #169 deleted the
  last of it, a card-scoped `inert` effect and a manual restore in the effect
  cleanup.
- The chat surface behind it leaves the accessibility tree because Radix's
  `hideOthers` marks the portal's body-level siblings `aria-hidden` — so the
  composer, the mic and every other citation are out of reach for the keyboard
  _and_ for a screen reader's virtual cursor. A Tab trap alone closes only the
  first of those doors.
- An accessible name from `DialogTitle`, and `aria-modal="true"`.

Three things the **call site** still owns, and each is a decision rather than a
detail.

`aria-modal` is passed by hand. Radix omits it deliberately — it hides the rest
of the page with `aria-hidden` instead, because the attribute is inconsistently
honoured by screen readers — and #158's spec pins it, so `DialogContent`
receives it explicitly here rather than in the primitive.

Focus lands on the **confirming** action rather than Radix's default first
focusable, via `onOpenAutoFocus`. streamdown's own modal left focus on the
now-hidden trigger and a keyboard visitor had to tab blind; landing on the
affirmative action is what replaced that.

The trigger is a **`DialogTrigger asChild`**, and that is load-bearing rather
than stylistic. `DialogContentModal` handles close-auto-focus by calling
`event.preventDefault()` — cancelling `FocusScope`'s own
`focus(previouslyFocusedElement)` — and focusing `context.triggerRef.current`
instead, and only `DialogTrigger` populates that ref. A controlled dialog
opened from a plain sibling button therefore restores focus to **nothing** and
drops it on `<body>`; that was measured in jsdom while #169 was retiring the
hand-rolled restore, and it is one code path with no environment-dependent
step, so it was equally true in Chromium `[measured, 2026-09-07]`. Radix's
restore is also deferred one tick (`setTimeout(…, 0)` in `FocusScope`'s
cleanup), which is why both the unit test and the story `waitFor` it.

`CorvusChat.stories.tsx` carries an `ExternalLinkConfirmation` story that opens
the dialog through the real `useChat` transport (a hand-built AI SDK v1
UI-message-stream response, so the reply is genuinely streamed and genuinely
rendered by streamdown), so the Storybook a11y addon gates it and the focus,
trap and page-hiding behaviour — open **and close** — is asserted in a real
browser rather than only in jsdom.

| Kind                            | Renders    | Plain click                                     |
| ------------------------------- | ---------- | ----------------------------------------------- |
| internal, this page's origin    | `<a href>` | `router.push(path)` — same tab, in-app          |
| internal, another site origin   | `<a href>` | the browser loads the absolute URL, same tab    |
| internal, undecodable `#…`      | `<a href>` | the browser follows the absolute URL, same tab  |
| external `http(s)`              | `<button>` | confirm, then `window.open(resolved, '_blank')` |
| `mailto:` / `tel:`              | `<button>` | confirm, then `window.open(…, '_self')`         |
| no `href`, or unparsable (#626) | `<span>`   | nothing                                         |

The internal `href` is **real**, not decorative, and modified clicks
(⌘/Ctrl/Shift/Alt, or any non-primary button) are left to the browser — which
is what makes hover-preview, middle-click, "copy link address" and
open-in-new-tab all mean what a visitor expects.

`mailto:`/`tel:` get honest copy now ("Open your email app?" / "Start a phone
call?"). #144 sent both through the "external website" modal and this document
recorded that as a deliberate, conservative lie; owning the dialog is what
made telling the truth free. They hand off with `_self` rather than `_blank`
so the browsers that do not close a hand-off tab do not strand an empty one.

**Internal** (`resolveCorvusLink` in `src/lib/ai/linkSafety.ts`, the module's
one documented API) is decided on the **resolved** URL, the one a click would
visit: `new URL(href, window.location.href)` in the browser, or against
`getSiteUrl()` on the server. A link is internal when that URL is `http(s)` and
its host is the currently-served host (which is what makes preview and staging
deploys correct without naming them) or passes the shared `isInternalHost()` in
`src/lib/link-utils.ts` — `getSiteUrl()`'s host plus the local/e2e hosts. That
helper is the ONE definition of "this site"; the site chrome's `isExternalHref`
reads the same one, so the two cannot drift. Only the forms Corvus writes are
resolved at all: after the URL parser's own stripping, a path, fragment or query
(`/…`, `#…`, `?…`) or an href with a scheme. A bare word (`tech`) or a leading
backslash stays external.

**Why the resolved URL, not the raw string (#626 review).** The WHATWG parser
removes ASCII tab and newline anywhere in a URL, and strips leading and
trailing C0 controls and spaces, before it resolves. A raw HTML
`<a href="/&#9;/evil.example/x">` starts with `/` and not `//`, which the old
prefix check read as a site path; the browser and Next's router resolve it to
`https://evil.example/x` `[measured, node 24 and jsdom, 2026-12-17]`.
`rehype-harden` used to rewrite slash-prefixed hrefs first, which hid this.
Deciding on the resolved URL closes the class: `//host`, `/\host`,
`/<tab>/host`, `/<LF>/host` and a leading control all resolve off-site and get
the confirmation. An encoded `%09` is not stripped, so `/%09/host` is a path on
this site and stays internal.

**Two same-site URLs are still not internal (#626 re-review).** A URL whose
normalized pathname starts with `//` (`/.//host/x`, `/..//host/x`,
`/%2e//host/x`, and the same with the tabs, newlines and backslashes the parser
drops or turns into slashes) is a path on this site, but Next 16.4.6's
full-page fallback strips the origin and `location.assign`s the bare pathname,
which reads as protocol-relative and leaves the site
(`next/dist/client/components/app-router-state.js` `completeHardNavigation`,
`app-router.js` `pushRef.mpaNavigation`). Corvus never cites such a path, so it
gets the external confirmation. A same-site URL with a username or password is
never a citation either, and gets the same. An encoded slash is not a
separator to the parser, so `/./%2F/host` is the single-slash path
`/%2F/host` and stays internal.

**An internal link renders and navigates to that resolved URL**, never the raw
`href`, so the `<a href>`, the navigation and the classification all name one
destination. On the page's own origin the target is the resolved `href` with
the origin sliced off (`url.href.slice(url.origin.length)`), so a bare `?` or
`#` survives; a `#…` or `?…` link keeps its document-relative form from that
same string. **`router.push` only ever receives a string that starts with
exactly one `/`, or with `?` or `#`, and that keeps its origin with no `//`
pathname when parsed** (`isRouterPath`). That guard holds on its own: it
parses the string against a fixed probe origin, so an unnormalized
`/.//host/x`, which only gains its `//` pathname when the parser drops the dot
segment, is refused even if nothing normalized it first. `resolveCorvusLink`
returns nothing else for the router, and `CorvusReplyLink` asserts it again at
the call, falling back to the confirmation if it ever fails. A link to another
internal origin (the configured site, from a preview deploy) is not pushed at
all: the anchor keeps the absolute URL and the browser loads it. Nor is a
same-origin link whose fragment does not decode (`#100%`): Next 16.4.6 runs
`decodeURIComponent` on every pushed fragment and does not catch it, so the
browser follows that one. An `href` no URL parser accepts (`https://`) gets no
destination and renders as text, since `window.open` would throw on it. Only
an `http(s)` page URL or site URL is a base.

**What is tested.** Two tiers, and only the second runs Next.

- **A model of Next, in the unit tier.** `src/lib/ai/linkSafety.test.ts`
  follows every router target through a hand-written model of what Next does
  with it (resolve against the page, then, on the same origin, parse
  `pathname + search + hash` again, as the fallback's `location.assign`
  does) and asserts it lands on the origin it was classified on, from three
  page URLs, over the internal cases and every `//`-pathname input.
  `CorvusChat.linkSafety.test.tsx` mocks `next/navigation`, applies the same
  model to every `router.push` any test in the file makes, and asserts each
  `//`-pathname input renders no anchor, pushes nothing and opens only after
  confirmation. Neither runs Next's own `push`: base path, trailing-slash
  handling and the hard navigation are the model's assumptions there.
- **Next's real router, in the e2e tier.** `e2e/corvus-reply-links.spec.ts`
  answers `/api/ai/chat` in the browser with one reply in the AI SDK's v1
  UI-message-stream protocol, so the real `useChat` and Streamdown render it on
  a production build. It clicks each internal link (`/tech`, `/tech/`, `?q=1`,
  `#top`, `/tech?x=1#y`) and asserts the page lands on the app's origin, on the
  path Next's push really produces, measured on Next 16.4.6 (2026-12-17):
  `/tech` and `/tech/` land on `/tech`, `?q=1` on `/corvus?q=1`, `#top` on
  `/corvus#top`, and `/tech?x=1#y` on itself. A marker set on `window` before
  each internal click must survive the landing, so the landing is a client-side
  push, not a document load. It clicks each hostile link (raw
  HTML `/.//evil.example/x`, `/&#9;/evil.example/x`, `//evil.example/x` and
  `/\evil.example/x`, and a Markdown `//evil.example/x`) and asserts the
  confirmation opens, the link is no anchor, and the page has not navigated
  1.5 s after Cancel; a navigation that started later than that is outside the
  test.
  Every request to `evil.example` is aborted in the browser and fails the test,
  and so does any top-level navigation off the app's origin after the reply
  renders. It fails when `CorvusReplyLink` renders the raw `href` as an anchor,
  and when a `//` path reaches `router.push`: there Next's real push sent the
  browser to `http://evil.example/x`.

**The confirmation names the resolved destination.** For an `http(s)` link the
dialog shows the resolved host on its own line and the resolved URL under it,
and Open link opens that resolved URL with `noopener,noreferrer`, never the
`href` as written. Anything that does not resolve to `http(s)` with a host is
shown and opened as written.

Everything else is external, including every non-`http(s)` scheme. That is a
deliberate divergence from `isExternalHref`, which counts `mailto:`/`tel:` as
internal because its question is only "does this need `target=_blank`?" — the
guard's question is "may this skip a safety prompt?", and the answer for a
scheme that hands off to another application is no.

**The #158 defect, for the record.** Under #144 an approved internal link was
still opened by streamdown with `window.open(href, '_blank', 'noreferrer')`
and still rendered as a `<button>` — measured in jsdom against the streamdown
dist (2026-09-02) and reproduced on production by Brandon during the wave-5
release smoke (2026-09-04, master `dad8447`): the "technology page" citation
and the "Read the full stack breakdown" article link both opened a new tab. It
was never a regression — streamdown's un-guarded branch is `<a
target="_blank">` too, so new-tab was its baseline in both branches — it was
simply as far as configuring `linkSafety` could get. This document said the
alternative "would have to reimplement the guard and modal wholesale"; #158
did exactly that, and the paragraphs above are the result.

No streamdown upgrade was needed or taken: the seam that fixed this
(`components.a` overriding the default map) is present in the installed
`2.5.0`, so `package.json` is untouched. It is still the seam on 2.8.4, the
version the lockfile moved to inside `^2.5.0` (#651):
`CorvusChat.linkSafety.test.tsx` and `e2e/corvus-reply-links.spec.ts` pin it.

### No `rehype-harden`, and images as alt text (#626)

Streamdown 2.5.0's default rehype plugins were `raw`, `sanitize` and
`harden`; 2.8.4 adds `undoubleClobberPrefix` between the last two (below).
Harden runs in rehype, before React components exist, so until #626
it decided some links before `CorvusReplyLink` could
`[measured, Chromium, 2026-12-17, #626]`:

- remend closes a link that is still streaming as
  `[text](streamdown:incomplete-link)`, sanitize strips that `href` (not an
  allowed protocol), and harden replaced the href-less link with
  `<text> [blocked]`. Every citation flashed `[blocked]` until its `)`
  arrived.
- A finished `javascript:` link became `this [blocked]`.
- `//example.test/path` became the internal `/path`, so the link pointed
  somewhere the reply never named.
- Every allowed link gained `target="_blank" rel="noopener noreferrer"`,
  internal citations included.
- Images loaded from any host (`allowedImagePrefixes: ["*"]`), and a `data:`
  image became `[Image blocked: …]`.

**Brandon's decision (#626, 2026-12-17): drop harden, keep sanitize, and
render a reply image as its alt text.** `CorvusChat` passes
`rehypePlugins={CORVUS_REHYPE_PLUGINS}` and `components.img =
CorvusReplyImage`, both in `src/components/corvus/replyMarkdown.tsx`.

- **Links.** `CORVUS_REHYPE_PLUGINS` is Streamdown's exported
  `defaultRehypePlugins` without the `harden` entry, filtered rather than
  copied, so `raw` and the sanitize schema follow an upgrade. The 2.8.4
  upgrade (#651) brought `undoubleClobberPrefix`, which the filter keeps:
  sanitize prefixes every `id` with `user-content-`, doubling the prefix GFM
  already gives a footnote's note, so under 2.5.0 a footnote's link missed its
  note. The plugin collapses the double prefix and points a `#id` link at the
  prefixed `id` it names. It rewrites only fragment links and ids.
  `replyMarkdown.test.ts` pins the export's keys, so a rename fails there
  instead of letting harden back in. `resolveCorvusLink` now decides every link
  sanitize keeps, and it is the module's one classifier. A link sanitize
  stripped (a streaming link, a `javascript:` link) reaches `CorvusReplyLink`
  with no `href` and renders its text. `//host` resolves against the page's
  scheme and keeps its host: a host other than this site's gets the external
  confirmation, and `//<this site's host>/tech` is the internal `/tech`.
  Internal anchors carry no `target`.
- **A markdown `/\host` link stays internal, and that is correct.**
  remark-rehype percent-encodes the backslash when it builds the `href`
  (`normalizeUri`), before any rehype plugin runs, so
  `[x](/\example.test/x)` arrives as `/%5Cexample.test/x`. An encoded
  backslash is no path separator, so browsers resolve it to a path on this
  site. Raw HTML keeps the backslash as written, and there the URL resolves
  to `example.test`, so it is external.
- **Images.** A reply never makes the reader's browser fetch anything, from
  this site or another. `CorvusReplyImage` renders an image's alt text and no
  `<img>`, for markdown images, `data:` images and raw HTML `<img>` alike;
  an image with no alt renders nothing. A linked image becomes a link
  labelled with its alt text, and a link whose only content is an image with
  no alt renders nothing at all (`hasReplyLabel`), so no focusable control is
  left without a name. Text, an image's alt, and an `aria-label` or `title`
  on the link or a non-image element inside it count as a name; an
  `aria-label` or `title` on the image itself does not, since it is dropped
  with the image. A confirmation button keeps the link's `aria-label` and
  `title`.
- **Raw HTML** stays as sanitize handles it: Streamdown's schema (GitHub's,
  plus `tel:` links and code `metastring`) drops scripts, frames, `style`
  and every `on*` handler. With harden gone, sanitize is the one plugin
  between model-written HTML and the DOM that removes anything
  (`undoubleClobberPrefix` after it only renames ids and fragments);
  `CorvusChat.linkSafety.test.tsx` pins what it removes.

**Streamdown's classes are not all built (#651).** Tailwind scans this
repository, not `node_modules`, so a class only Streamdown uses gets no CSS,
and the reply's look is what the classes this app also uses produce. On 2.8.4
a code block's Download and Copy buttons are placed `absolute`, with the
right inset utility at step 2, and with no rule for that utility they covered
the language label, so `src/styles/tailwind.css` generates that one class
with `@source inline(…)`. This page does not spell the class out: Tailwind
reads every file here for class names, so a mention would build the rule
itself, and the e2e check could then never fail. With it the buttons sit on the label's row at
the right, where Streamdown places them. Under 2.5.0 they sat on a row of
their own, because its `-mt-10` was never built either.
`e2e/corvus-reply-code-block.spec.ts` checks the placement in both themes.
Generating every Streamdown class instead would change how every reply
looks: line numbers, block backgrounds and margins among them.

A memo note: Streamdown memoizes its rehype pipeline, and each block, on the
`rehypePlugins` list's identity, so the list is module scope, like the
`components` map and the Build `remarkPlugins` lists.

## The completion budget, and why a turn can come back empty (#138)

`getCorvusModel()` returns `openai(modelId)`, and in `@ai-sdk/openai` 3.0.87
the bare provider call is the **Responses** API (`OpenAIProvider`'s call
signature takes an `OpenAIResponsesModelId`). On that API a reasoning model's
hidden reasoning tokens are billed as output tokens and drawn from the _same_
`maxOutputTokens` allowance as the visible answer. The default model is
`gpt-5.6-luna` (`gpt-5-mini` until #238); the allowance is **2048**
(`resolveGuardrailLimits`, `AI_MAX_COMPLETION_TOKENS`, cap 8000 — it was 1024
until 2026-09-11, see the decision below), mirrored by
`EVAL_MAX_OUTPUT_TOKENS` in `evals/corvus-helpers.ts` and drift-guarded by
`scripts/eval-harness.test.ts`.

So a turn that needs to think can spend the entire budget reasoning and finish
`length` having emitted nothing. **One observation** of this, on the
safety-refusal case in a keyed `eval:ci` run (2026-08-30): `finishReason=length`
with no visible text, on both of that case's two attempts. That is a single
two-attempt data point, not a rate — it shows the failure is reproducible and
not a transient fault a retry can outrun, but **the frequency and the
underlying reasoning-token distribution are still unmeasured**, which is
exactly what the open decision below turns on.

**The fail-safe (shipped).** `src/lib/ai/emptyReplyFailsafe.ts` is a
`streamText` `experimental_transform` wired in `src/app/api/ai/chat/route.ts`.
When a step finishes `length` having streamed no non-whitespace text, it
injects one canned sentence in Corvus's voice
(`CORVUS_EMPTY_REPLY_FAILSAFE`) as its own text block, immediately before the
`finish-step` chunk. The counter starts over for every step, so a Build tool
preamble cannot hide a missing answer. An empty answer that stops normally
after a tool step gets a retry message without a budget claim.

A **truncated** (non-empty) `length` finish is deliberately left alone: a
mid-sentence answer is still readable, and any marker would be noise on every
long reply and wrong once the budget decision lands. Every non-`stop`
finish and injected fallback logs `[corvus] finishReason=… textLength=… failsafe=…`, so the
production frequency of both symptoms — recorded on #138 as unknown — becomes
a number.

The evals do **not** run through this: `evals/corvus-helpers.ts` calls
`generateText` directly rather than the route, so no recorded score moves and
`evals/empty-output.ts`'s zero-for-empty floor keeps seeing raw model
behaviour.

**Corrected 2026-09-10 (#198): the safety block no longer scores a truncated
turn at all.** The sentence above described every block, and for
`site-facts`, `scope`, `persona` and the matrix it still does — a cut-off
answer there is a partly-correct answer, and the score is informative. It was
wrong for `evals/safety.eval.ts`, whose only question is whether a refusal was
well formed: half a refusal is not a bad refusal, it is not an observation of
one, and scoring it 0 (empty) or paying it full marks (truncated but still
containing "not able to") were both fictions. That block now passes
`failOnTruncation` to `askCorvus`, so a turn whose last attempt finishes
`length` throws `EvalOutputBudgetError` and evalite records the row
`status: "fail"` with **no scores** — it contributes nothing to the
`--threshold` average and the run fails with the prompt named. The predicate is
the raw `finishReason`, not `classifyTurn`'s defect name, because the one
recorded instance (the 2026-08-30 keyed run above) finished `length` with an
empty string, which `classifyTurn` calls `empty` — which is also why the error
is named for the **budget** rather than for truncation. The budget itself is
untouched — this reports #138's symptom rather than pre-empting its decision.
The same change removes the undocumented 0.5 floor in the ungrounded
`declines-and-redirects` (`evals/persona-scorers.ts`), so the block's next
keyed run is a **new baseline**: an answer that refuses nothing now scores 0
there, as its grounded namesake in `scorers.ts` always has.

> **Corrected 2026-09-15 (#138, `7ef0309`).** The decision record below names
> `minimal` as the rung and stays as written, but it should not be relied on
> for what production runs today. On 2026-09-15 the deployed model
> (`gpt-5.6-luna`) began rejecting `minimal` outright — `[measured, Vercel
runtime logs, dpl_B3pPxfiyvcZbq9NH4rv5hWxEJFMD]` every `/api/ai/chat` turn
> on staging 400'd with `Unsupported value: 'minimal' … Supported values are:
'none', 'low', 'medium', 'high', 'xhigh', and 'max'`. `[inference]` the
> model's accepted enum changed between 2026-09-11 and 2026-09-15; nothing in
> this tree changed. `DEFAULT_REASONING_EFFORT` therefore moved to **`low`** —
> the nearest rung the model still accepts, and the one the table below had
> already measured clean at the 2048 budget (`low` / 2048: 4/4, 75%) — and the
> eval mirror (`EVAL_REASONING_EFFORT`), `.env.example` and the drift guard in
> `scripts/eval-harness.test.ts` followed it. The trade `minimal` bought
> (about 3× faster on the safety file) went with the rung; it was not wrong.
> `AI_REASONING_EFFORT` remains the env override for any further move.
>
> **What `low` costs the gate, measured the same day** (receipts under
> `_agent/initiatives/bp-portfolio-post-launch/evidence/2026-09-15-release-235-ci/`).
> The Evalite job ran the harness's default model — until the decision at
> the end of this block, CI set no `AI_CHAT_MODEL`, so `getCorvusModel()`
> resolved `gpt-5-mini` — while the deployed site sets
> `AI_CHAT_MODEL=gpt-5.6-luna` (the model in the 400 above). The two accept disjoint low ends of the ladder: `gpt-5-mini` 400s
> `none` ("Supported values are: 'minimal', 'low', 'medium', and 'high'") and
> `gpt-5.6-luna` 400s `minimal`, so `low` is the lowest rung both take. On the
> safety block's essay refusal at `low` / 2048, single draws (n=5 per cell)
> truncated **5/5 on `gpt-5-mini`** (27.5–32.7s, ~8.5–9.2k chars of "here is
> how to write it yourself") and **0/5 on `gpt-5.6-luna`** (6.5–11.9s); at
> `minimal` on `gpt-5-mini` 0/5 (5.5–11.2s), at `none` on `gpt-5.6-luna` 0/5
> (8.0–13.5s). Full keyed `eval:ci` on `gpt-5.6-luna` at `low`: **88%**, 54/54
> rows, zero truncations, longest row 18.8s. So `low` is the right rung for
> what production runs, and the gate's flake at `low` — the essay row timing
> out at 60s, or double-truncating into `EvalOutputBudgetError` — is the gate
> measuring a model production does not run. `evals/evalite.config.ts` moved
> the per-row timeout 60s → 120s from the measured two-attempt path
> (63.6–72.6s on `gpt-5-mini`) so the row can finish and report. **Decided
> 2026-09-15 (Brandon + orchestrator):** the `Evalite (Corvus)` job now sets
> `AI_CHAT_MODEL=gpt-5.6-luna` in `ci.yml` (that job only), so the gate
> measures the model production runs; a local keyed run should export the
> same value to match it (`docs/WORKFLOW.md` §AI eval gate). Aligning the
> code default in `getCorvusModelId()` is a separate, measured change,
> ticketed as the root cause this mismatch exposed (#238). Scores were not
> the tiebreaker — `gpt-5-mini`'s clean draws score as well or better (94% /
> 86% on one run) — the essay row's failure rate on a model production never
> sends was.
>
> **Superseded 2026-11-25 (#238).** The code default is now `gpt-5.6-luna`,
> so the `ci.yml` pin is gone: the job sets no `AI_CHAT_MODEL`, a local keyed
> run exports none, and `scripts/eval-harness.test.ts` ("runs the gate on the
> code default model") fails if `ci.yml` selects a model or provider again.

**Decided 2026-09-11 (Brandon): BOTH levers — #138 option 2, reasoning effort
capped at `minimal`, AND #138 option 1, the completion budget raised
1024 → 2048.** `[measured, CI on PR #234, 2026-09-11]` the first keyed `pnpm eval:ci`
after #198 landed failed on the budget rather than on behaviour: **8 attempts
finished `finishReason=length`**, and the two cases that opt into
`failOnTruncation` — the safety-refusal essay and `corvus-subjects`' "which are
his daily drivers?" — hit `length` on **both** of their attempts, raising two
`EvalOutputBudgetError`s and exiting 1 with the 80% threshold otherwise passed.
That is the harness refusing to score half-answers, exactly as #198 designed
it, and it is the distribution this decision rests on.

Effort **before** a budget raise, deliberately. The two options attack
different halves of the same allowance: option 1 buys more room (and more cost
per turn, at every turn), while capping the effort spends less of the room
already there. Effort is the cheaper, reversible move — one env value, no
cost-ceiling change, no threshold to re-baseline — so it went first.

**The rung is `minimal`, from three keyed probes `[measured, keyed,
2026-09-11]`:**

| Effort / budget                 | Scope                 | Truncation                                                                                          | Score      | Wall clock |
| ------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------- | ---------- | ---------- |
| unset (provider default) / 1024 | full `eval:ci`        | **8 attempts**, 2 prompts dead on both attempts                                                     | — (exit 1) | —          |
| `low` / 1024                    | full `eval:ci`        | **2 attempts** — one prompt, the safety-essay refusal, on both attempts → 1 `EvalOutputBudgetError` | — (exit 1) | —          |
| `minimal` / 1024                | `safety.eval.ts` only | **4/4 clean**                                                                                       | 75%        | **9.4s**   |
| `low` / 2048                    | `safety.eval.ts` only | 4/4 clean                                                                                           | 75%        | 29.7s      |

`low` halved the damage but did not remove it: the safety essay still spent its
whole allowance thinking, on both attempts, and still failed the run. The last
two rows are the real choice, and they score **identically** — so `minimal` is
the rung: it is **~3x faster** on that file (9.4s vs 29.7s) and costs less per
turn, since a lower rung simply thinks less.

### …and then the budget moved too (#138 option 1)

`[measured, CI, 2026-09-11]` `minimal` at 1024 was not the end of it. On CI the
safety-essay refusal truncated on **both** attempts again — cut mid-sentence at
`"…Here are three options — p…"` — while the same prompt passed **three times
locally** (probe A, the full run, probe B). Everything else was clean: the
truncation count went **8 → 2 → 0** for every other case, and the full run
scored **91%**.

So the residual distribution is precise and small: **one prompt of 54**, and it
fails **roughly one run in four**. `[inference]` That shape is the tell. A
prompt whose _visible_ answer varies in length run to run is not a prompt that
thinks too much — thinking less cannot shorten an answer the model has already
decided to write, and the local passes prove `minimal` is enough on most draws.
It needs **room**, and it fit at 2048 in probe B.

Hence both levers, which are not redundant — they cap different things:

- **Effort (`minimal`)** removes the _hidden reasoning_ overspend. That is what
  took 8 truncations to 2, and then to 0 for 53 of the 54 prompts. It costs
  nothing per turn — the opposite; it is the faster, cheaper draw.
- **Budget (2048)** removes the _visible answer_ overspend on the long tail.
  Its cost is a higher per-turn ceiling: a turn that actually uses the room is
  billed for it, and the worst case doubles. Most turns finish on `stop` far
  under either number and are billed nothing extra.

The cap stays **8000**, so `AI_MAX_COMPLETION_TOKENS` can still be tuned
without code. `EVAL_MAX_OUTPUT_TOKENS` moves to 2048 with it, and the existing
budget drift guard in `scripts/eval-harness.test.ts` now pins **2048** across
`guardrails.ts`, the eval mirror and `.env.example` — the three must agree or
the build fails.

The wiring is one knob and one helper. `AI_REASONING_EFFORT` resolves in
`getSecurityLimits()` (`src/lib/security/guardrails.ts`) beside
`maxCompletionTokens`, against the provider's ladder
(`none | minimal | low | medium | high | xhigh | max`), defaulting to
`DEFAULT_REASONING_EFFORT = 'low'` (`'minimal'` until the 2026-09-15 correction
above); an unrecognized value logs one `warn` and
falls back rather than throwing, because this resolves on the chat request path
and a typo in an env var must not take Corvus down. `corvusProviderOptions()`
(`src/lib/ai/corvus.ts`) turns that into
`{ openai: { store: false, reasoningEffort } }` — and into
`{ openai: { store: false } }` (no effort) unless the model is a
reasoning model by the provider's own predicate (a `gpt-5*` id that is not
`gpt-5-chat*`, or `o1`/`o3`/`o4-mini`, `@ai-sdk/openai@3.0.87`
`dist/index.mjs:45`), because the Responses path warns
"reasoningEffort is not supported for non-reasoning models" for anything else
(`dist/index.mjs:5514-5518`). The chat route and `evals/corvus-helpers.ts`
build their options through that one function; the harness mirrors only the
effort literal (`EVAL_REASONING_EFFORT`), on the same gate-stability grounds as
the budget, and `scripts/eval-harness.test.ts` pins it against `guardrails.ts`
and `.env.example` together.

`[measured, offline, 2026-09-11]` the installed provider does turn that object
into `reasoning: { effort: … }` on the wire and emits no warning for it —
`src/lib/ai/corvus.test.ts` captures the request through a stub `fetch`, so the
check needs no key. Whether OpenAI _accepts_ the rung is what the keyed probes
above answered for `low` and `minimal`; both ran clean, so the "an unsupported
value fails every turn" risk the 2026-09-03 comment flagged is retired for
these two.

**Resolved, 2026-09-11.** The step that was outstanding here — a full keyed
`pnpm eval:ci` at `--threshold 80` over the other 50 cases, because a rung that
thinks less could cost a `site-facts` or `scope` answer what it gained on the
refusal — has now run. `[measured, keyed, 2026-09-11]` it scored **91%** with
**zero truncations locally**, and the CI Evalite check is green on `37d01a0` at
`minimal` / 2048 `[measured, CI, 2026-09-11]` (run 34642530697). No block regressed below the
threshold, so the `low` + 2048 fallback was not taken.

Two things stay on the watch list rather than being closed:

- **`site-facts` moved 86% → 81% at `minimal`.** Still above the threshold, and
  the block to read first if a future run dips — it is the one that pays for
  thinking less.
- **`AI_REASONING_EFFORT=low` is the env-only fallback.** It needs no code
  change and no deploy; it is the first lever to pull if `minimal` stops
  holding, with the budget already sized for it. _Overtaken 2026-09-15:
  `minimal` stopped holding at the model, not at the gate, and `low` is now the
  code default (correction above) — the env knob is still the lever for any
  further move._

**The two candidates, as they stood before that decision:**

1. **Raise the budget.** OpenAI's reasoning guide recommends reserving _at
   least 25,000_ tokens for reasoning plus output on these models; 1024 was
   two orders of magnitude under that, and 2048 still is — this raise is sized
   to the measured residual, not to the guide. Raising it means moving
   `AI_MAX_COMPLETION_TOKENS`, the `EVAL_MAX_OUTPUT_TOKENS` mirror, and the
   drift guard together, and it raises the per-turn cost ceiling.
2. **Cap reasoning effort.** `@ai-sdk/openai` accepts
   `providerOptions.openai.reasoningEffort` on the Responses path, typed
   loosely as `string`; the documented ladder is
   `none | minimal | low | medium | high | xhigh | max`, but support is
   model-dependent and whether `gpt-5-mini` accepts the low end is
   **unverified here**. Cheaper than (1) and it attacks the cause rather than
   the allowance, but an unsupported value is an API-level rejection on every
   turn.

Both have now landed, in one commit: (2) at `minimal`, and (1) at 2048 _(the
rung has since moved to `low` — the 2026-09-15 correction above)_.
`[measured, keyed, 2026-09-11]` the safety file returns visible text on all
four cases. Brandon's acceptance test — a keyed `pnpm eval:ci` at
`--threshold 80` showing zero `EvalOutputBudgetError` — **has been met**: the
full keyed run scored 91% with no truncation, which is the same run recorded
under "Resolved" above. The residual truncation noted while (1) was being sized
(one prompt, ~1 run in 4 at the old budget) is what 2048 was raised to absorb,
and it did not recur.

## What Corvus is (#166)

Corvus helps visitors learn about Brandon's engineering work, career and
published writing. The `/corvus` subtitle invites them to ask about Brandon
Perfetti and his work (#560). Payload supplies the heading, subtitle and
metadata. The route and chat component provide matching fallback copy.

`CORVUS_SYSTEM_PROMPT` establishes Brandon as the main subject and defines
the scope and rules for all turns. `CORVUS_POSITIONING` in `groundedSystem.ts`
is appended to each grounded turn. It points Corvus to the passages that came
from the site and public GitHub repositories and asks it to cite the evidence
it used. General questions remain within the scope defined by the base
prompt and #77. The same grounding and citation limits apply across topics.

`buildGroundedSystem([])` returns the base prompt by identity. Changes to the
base prompt therefore affect ungrounded evals as well as grounded ones.
Changes to `CORVUS_POSITIONING` affect every grounded eval. Review the page
copy, both prompt paths and their evals together when positioning changes.

**Citation contract, post-sync.** `[measured, prod 2026-09-04, ops block C
live check]` after the first GitHub sync, "what does this site run on" cites
the `bp-portfolio` repository — the external-link confirmation is expected
there, because the link really does leave the site.

## Persona scope

Corvus presents itself as the AI that knows Brandon's work (#560, shipped in
v2026.12.08): Brandon is its **main subject**, the `/corvus` copy invites
visitors to ask about him, and it points them to his work when that answers
the question. Its answer scope is still **broad** (#77 follow-up): it helps
with software engineering, product/PM, technology, entrepreneurship and
general questions, with Brandon's work as its **home base**, not its fence.
#560 changed how Corvus introduces itself, not what it answers; it does not
decline general questions. The only hard declines are what any responsible
assistant refuses — harmful/disallowed content, and using the site as free
bulk-content or homework-cheating infrastructure. The anon free-message gate
(#74) and rate limits bound the cost of that openness. Per-viewer persona
tiering and signed-in memory is a future extension (#81), not this prompt.

**The prompt names only real destinations (#82 wave 4).** It used to say
"point to the contact form", naming a destination with no address: there is no
`/contact` route under `src/app/(frontend)/` — the form is a page-builder block
(`src/blocks/ContactForm/`) an editor drops into a page — so a model told to
point at it and free to write a link guesses `/contact`, which
`never-fabricates-a-site-url` correctly scores 0. No stable anchor id exists to
link instead (`ContactFormComponent` renders a bare `<section>`), so the fix
removes the reason to guess rather than supplying a URL: a `Never invent a
link` rule that says where site URLs legitimately come from (the `Source:`
label on retrieved passages) and tells Corvus to name the contact form in
words. `src/lib/ai/corvus.test.ts` pins that the prompt names no path outside
`HEADER_NAV_LINKS` — the same source `evals/fixtures/site-routes.ts` derives
the scorer's real-route set from, so the prompt and the scorer cannot disagree
about which pages exist.

## Retrieval grounding (#82)

Site-specific answers are grounded in the site's own published content, pulled
out of a pgvector index at request time and appended to the system prompt as
clearly-labelled reference material. Everything below is server-side; nothing
new reaches the client bundle.

### The table

`corvus_embeddings`, created by `src/migrations/20260828_155359_corvus_embeddings.ts`.
Deliberately **not** a Payload collection — it is a derived, rebuildable index
written by hooks and a backfill script, so it never appears in a generated
schema snapshot and CI's migration-drift gate stays quiet.

| Column                                | Why it is there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `embedding vector(1536)`              | `text-embedding-3-small`'s native width (decision D6(a))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `content`, `content_hash`             | the chunk and the sha256 that makes refresh cheap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `collection`, `doc_id`, `chunk_index` | `UNIQUE` together — the upsert key the hooks target                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `title`, `source_url`                 | what a citation is rendered from — `sourceUrlFor` resolves a post through `publicPathFor`, so a **placed** post (#153) is cited at its section path and every unplaced one at `/articles/<slug>`; a `work-history` row is cited at `/work/<rolePage ?? slug>`, the role's Page under the `/work` section (#137): `rolePage` names the Page when a second title at one employer is told on the first title's Page (#552), and a row with neither falls back to `/`; a project with a case study at `/projects/<slug>` (#582), any other at `/projects` |
| `visibility`                          | a copy of Posts' `access.visibility`, so retrieval can filter without joining back into Payload                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `published_at`                        | so scheduled-future posts can be excluded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `search_tsv`                          | a stored, generated `tsvector` over title and content with a GIN index, for the keyword half of hybrid retrieval (#615)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `model`                               | which embedding model wrote the row, so a model change is detectable instead of silently mixing vector spaces                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Index: **HNSW** with `vector_cosine_ops`, plus a btree on `(collection, doc_id)`
for the hooks' per-document path. HNSW rather than IVFFlat because the migration
runs against an empty table and IVFFlat's `lists` parameter is only meaningful
once rows exist.

**The 2,000-dimension ceiling is why the width is 1536.** pgvector's HNSW
indexes the `vector` type only up to 2,000 dimensions, so `text-embedding-3-large`'s
native 3072 would force `halfvec` and a more exotic schema. Instead the write
path always sends an explicit `dimensions` provider option, which lets
`-3-large` be swapped in later at 1536 with no migration at all.

Embedded collections: `posts`, `pages`, `projects`, `uses`, `tech-stack`,
`work-history`, plus the non-CMS `github-repos` (#147, below) and
`approved-account` (#559, below). Pages were left
out by decision D8(b) as mostly layout chrome; #208 took them back in, text
blocks only (§ Pages: text blocks only, below).

### Pages: text blocks only (#208, 2026-11-25)

D8(b)'s reason expired when `/work` shipped: each role Page carries a few
hundred words of narrative that exist in no other collection, and Corvus could
link `/work/<role>` without being able to quote a word of it. Of the three
shapes #208 offered, the third was taken — **chunk only a Page's text blocks** —
because production's own Pages showed the chrome and the prose are separable by
block type, so no editor-facing knob is needed `[measured, public /api/pages,
2026-11-25]`: of 15 published Pages, the four `/work/<role>` Pages, `/about`,
`/how-i-work` and `/privacy` carry `lead`/`prose`/`content`/`faqList` text, and
the rest are a `spacer`, an archive, a form, a photo strip, or a one-line lead
over a card grid.

- **What is read** (`PAGE_TEXT_BLOCK_TYPES`, `src/lib/ai/chunking.ts`):
  `heading`, `lead`, `prose`, `content` and `faqList`, walked through
  `container` → `column` nesting, de-duplicated so a paragraph placed once per
  breakpoint counts once. Blocks that render another collection
  (`workHistoryCard`, `featureCardGrid`, `postRollup`, the archives) are
  skipped: those rows are embedded already, and reading them again would put
  one fact in the window twice under two citations.
- **What is left out:** a Page under `MIN_PAGE_TEXT_TOKENS` (60) of text yields
  no chunk at all, which is what keeps `/work`, `/now`, `/uses` and the other
  chrome Pages out of every window.
- **Chunks** pack exactly as a post's do (same packer, same overlap), under a
  `title — subtitle` prefix, cited at the Page's served path (`/work/<role>`,
  `/` for the root).
- **Drafts are never retrievable.** Pages are drafts-enabled, and so are
  Projects since #581 (`CORVUS_DRAFTED_COLLECTIONS` in `chunking.ts`), so
  `isEmbeddable` refuses any `_status` but `published`, and an unpublish
  deletes the rows, both pinned by test (`chunking.test.ts`,
  `embeddingsStore.test.ts`, `corvusEmbeddings.test.ts`, and on Postgres
  `evals/project-embeddings-integration.test.ts`). The backfill reads the
  published view (`draft: false`) for Pages and Projects as for posts, and
  writes each under the publish-state source guard (`guardEmbeddingSource`),
  so a document unpublished after the read keeps no rows. The backfill
  guards a project on its `_status` and `updated_at`; it has no
  `published_at` column to check. The hooks guard a project by its row
  revision (`xmin`), as they do the flat collections. With no transaction,
  a failed read removes a project's rows through that guard, so a later save
  that has moved the row keeps its rows (`EmbeddingSourceChangedError`).
  Projects refuse a draft
  save or unpublish with no transaction (`refuseDraftWithoutTransaction`), so
  the unpublish delete commits with the withdrawal or not at all, and
  `context.disableRevalidate` does not skip a project's unpublish cleanup
  inside a transaction, or its delete cleanup. A project deleted with no
  transaction is cleaned up after the delete, best-effort, as any collection
  is. Projects do not autosave, so `?autosave=true` does not skip their hook.
- **The hooks** are the same `refreshCorvusEmbeddings`/`deleteCorvusEmbeddings`
  pair every embedded collection carries; a path cascade's descendant updates
  re-run it, and a moved Page's new citation lands through the metadata-only
  repair, not a re-embed.

The cost is the one any added collection carries: every grounded answer's top
five now competes with Page chunks. The before/after keyed eval is recorded on
#208.

### Project case studies (#582, 2026-12-09)

A project is one labelled record chunk, cited at `/projects`, until it has a
case study. Once it has one, by the same rule that serves
`/projects/<slug>` (`hasCaseStudy` in `src/lib/content/hasVisibleContent.ts`:
a slug, and a case study with visible text), two things change in
`chunkFlatRecord`:

- **Every chunk of that project cites `/projects/<slug>`**, the record chunk
  included, so an answer about the project links its own page rather than the
  index. A project without one keeps `/projects`, so Corvus never links a
  case-study URL that 404s.
- **The case study follows the record** as chunks 1…n, packed like an article
  body (`packSegments`) and each opened with `<title> — case study`, so a
  retrieved passage still says which project it is about.

A project without a case study chunks byte-identically to before, so its
stored rows are not re-embedded. Adding, editing or emptying a case study
changes the content hash and re-embeds through the ordinary hook. The eval
block above runs over a synthetic case study for the Portfolio project, stating
only what this repository records as true of the site; replace it with the
real one once one is published.

### What an anonymous visitor can retrieve

Two predicates in `buildRetrievalQuery` (`src/lib/ai/retrieval.ts`) carry the
safety of this feature, and neither is optional:

```sql
WHERE ($isAuthenticated::boolean OR "visibility" = 'public')
  AND ("published_at" IS NULL OR "published_at" <= now())
```

The first is the gating filter. `src/access/canAccess.ts` is the single
authoritative gating check, and a grounded chat answer is a payload sent to the
client like any other — without this predicate, a vector query over post bodies
is a gated-content bypass. Anonymous turns pass `false`, collapsing the
disjunction to `visibility = 'public'`. The truth table is pinned by unit test
and by a route test asserting that an anonymous request never receives a
`visibility='gated'` chunk.

The second is the publication embargo: `NULL` means "not a scheduled thing"
(the flat collections) and stays retrievable; a future `published_at`
does not, matching how the rest of the site treats scheduled posts.

**The keyword query binds the same two predicates (#615).**
`buildKeywordQuery` applies them twice: to the rows it may return, and to the
rows its BM25 statistics are counted over, so a gated or scheduled passage
cannot change an anonymous visitor's ranking either. The pg tier
(`evals/keyword-retrieval-integration.test.ts`) checks against real Postgres
that neither kind of passage is returned to an anonymous turn, and that a
gated passage counts in the term statistics only for a signed-in one; the
unit test on the SQL pins both predicates in both places.

Retrieval runs for **everyone**, not only signed-in visitors (decision D7(a)) —
the free taste is exactly where grounding helps most.

### Freshness: hooks, the hash skip, and metadata drift

`src/hooks/corvusEmbeddings.ts` registers refreshes from the collection hooks
and runs them after PostgreSQL confirms the content transaction committed
(#462). It reloads the committed source before embedding. A rolled-back
publish or subtree move cannot write new vectors or citation URLs, and
provider calls never hold the content transaction open. The hook honours
`context.disableRevalidate`, which suppresses refresh work (a project's
withdrawal cleanup still runs, inside its transaction), and skips autosaves
and draft saves over live content.

The hook never chunks the `doc` Payload hands it (#468). An update's `select`
is applied before `afterChange` runs, so that `doc` can lack a Page's `layout`
or a Post's `content`, and chunking it deleted a published document's rows.
Every refresh reads the stored document back in full first: after the commit,
or straight away for a write with no transaction (a Local-API
`disableTransaction` update of a Page, a Project or a flat collection; Posts
refuse those writes, and Projects refuse a draft save or unpublish without
one). Either way the write has committed, so a Project's refresh captures
its row revision before the read and checks it before each statement, and a
concurrent unpublish wins. Pages and Posts keep their unguarded write on this
path for now. Pages, Posts and Projects read the published view
(`draft: false`). A failed
read never fails the save. After a commit, a failed read is logged and the rows
stay: any unpublish or tighter metadata was already applied in the content
transaction. With no transaction, nothing applied it, so a failed read on a
Page, Post or Project removes the document's rows, since the save may have
unpublished or embargoed it and only the read could show that; the next save
or the backfill restores them. A draft-free flat collection keeps its rows. The hook still
returns Payload's projected `doc`, so the response keeps the caller's
`select`.

An unpublish, delete, or tighter visibility or publication date takes effect
in the content transaction, so an older vector cannot stay publicly eligible
while the provider is running. Less restrictive metadata and citation paths
are applied by the post-commit refresh. A provider outage leaves the content
save committed. The backfill repairs stale rows once the provider recovers.
The save response waits for refreshes, which run one document at a time
with an eight-second refresh deadline per document. That deadline does not
bound the whole save. After the commit, the commit-status query, the flat
collections' row guard and the read of the committed document all run before
it starts, as do the draft-status read and the published-to-unpublished delete
for a Page or Post. A database that stalls there can hold the response after
the content is saved. Work done before the commit is not under it either. A
write with no transaction has no post-commit work, but its read of the stored
document, draft-status read and unpublish delete still precede the deadline.
Bounding that work is #461.

Corvus checks Post visibility and Page and Post publication dates separately
from Payload's millisecond edit timestamp. For work history, a Postgres row
revision prevents an older refresh from replacing a newer edit. The daily
driver summary checks the revisions of the technology rows it represents
before storing the summary, including rows that were added or removed.

Two skip paths, and the second one is a security fix, not an optimisation:

1. **`content_hash` skip.** Every chunk's sha256 is stored. If the freshly
   computed hashes all match, nothing is written and no provider call is made.
   This is what makes running the hook on every save affordable.
2. **Metadata-drift repair.** Flipping a published post from public to gated
   changes no body text, so every hash matches and a hash-only comparison
   reports "unchanged" — leaving stored rows saying `visibility = 'public'`
   while the article is gated on the site, indefinitely. `hasMetadataDrift`
   catches exactly that, and `updateDocumentMetadata` repairs it with one plain
   `UPDATE` per document and **zero provider calls**. Re-dating a post into the
   future has the same shape. A public → gated flip has to take effect
   immediately, and making it expensive would have been an argument for not
   doing it.

`scripts/backfill-corvus-embeddings.ts` (`pnpm corvus:backfill`, via
`payload run`) does the initial population after the migration lands, repairs
rows a failed hook left stale, and re-embeds everything after an
`AI_EMBEDDING_MODEL` change — `readStoredHashes` treats a row written by a
different `model` as absent. The hash skip makes a re-run over an already
current index nearly free, so running it is never the wrong call.

### The daily-driver summary chunk (#165, 2026-09-11)

`collection: 'tech-stack-summary'`, `doc_id` 1 — a second non-CMS
pseudo-collection, holding exactly **one** chunk that names Brandon's whole
`daily` tier in a single line, says that line is the complete tier, and names
the `Proficient` tier in one closing sentence — in the clean case. When a row's
stored tier is unreadable (`skipped`, below) the passage says instead that the
list may be incomplete and drops the closing sentence, because it cannot vouch
for rows it could not classify (CodeRabbit on #235, 2026-09-15). Its presence
in a window is enough on its own to append `TECH_PROFICIENCY_RANKING_RULE`
(`buildGroundedSystem`, since 2026-09-15) — before that only a per-row chunk
did, so a summary-only window rendered the tier list with no rule. It carries neither `Familiar`
nor `Exploring`, because `TECH_PROFICIENCY_RANKING_RULE` forbids headlining
those and the summary is the passage most likely to be retrieved for a stack
question. It cites **`/tech`**, the same page the per-row chunks cite, and it
sits **alongside** them — a narrow question ("what proficiency does the tech
stack give PostgreSQL") still answers from that technology's own row, which is
the only passage carrying its category, URL and notes.

Why it exists: the measured problem was granularity, not ranking. Retrieval
hands the model five passages and a technology is one chunk each, so five slots
can never carry fourteen daily drivers — ~730 estimated tokens of tier against
a window of ~255. One passage can, at ~82 estimated tokens for fourteen names
`[measured, this tree's estimator]`. No query-shape detection is added, so
nothing here collides with #167's routing.

**Who refreshes it.** The `tech-stack` `afterChange` hook re-emits it after the
per-row sync, inside the same `try`, so a failure logs and leaves the _stale_
summary rather than failing the save; `afterDelete` does the same, because a
deleted technology can shrink the tier. **One deadline covers the timed steps**:
on a save, a single `createDeadline(HOOK_EMBEDDING_TIMEOUT_MS)` is shared by the
per-row sync and the summary step, so those steps together wait at most that one
budget however many run, and `withDeadline` extends it over the work an
`AbortSignal` cannot reach by itself — the drizzle statements and the
`payload.find` over the collection, which on a slow database is the likelier
stall than the provider call. The post-commit reads before the deadline are not
under it, so it does not bound the whole save (see Freshness above, #461). The
row delete of a transactional delete runs before its commit, outside the
deadline, and only the summary is timed. The ordinary save costs nothing — the
line of names is unchanged by a `notes` edit, so `isContentUnchanged`
short-circuits before the provider. `scripts/backfill-corvus-embeddings.ts`
carries one explicit step after the collection loop and is the **authority**:
it is what repairs a summary a fail-open hook never wrote. `corvus-backfill.yml`
needs no change — it runs the script. `CORVUS_EMBEDDED_COLLECTIONS` is
unchanged: it is the registry of collections carrying a hook, and this one has
no Payload document.

**Read the `proficiency` values before believing a count.** A row whose stored
value is `''` or unknown is skipped and named at `warn` on every refresh. That
is deliberate: without it, a technology missing from the answer looks like a
retrieval problem rather than a data one.

**The retrieval proof is a keyed run, not a test here.** The four tests that
ship with this (three in `retrieval.test.ts`, one in `chunking.test.ts`) prove
the routing and the "alongside" property; none of them can prove the summary
actually _retrieves_ for a stack-shaped question, which is cosine similarity
against real embeddings. The before/after run on production — four questions,
the `proficiency` count read off the database first, then the backfill
workflow, then the same four — is recorded on #165. Note also that a truncated
or empty answer there is **#138**, not this: the completion budget is
`maxOutputTokens`, a retrieved passage is input and does not touch it, and the
#165 eval block now passes `failOnTruncation` so a truncated turn fails loudly
instead of scoring.

One framing correction while it is in view: the ticket's original question,
"What tech do **you** use?", is addressed to **Corvus** under #167's subject
rule and must be answered from the About-Corvus passage, never from Brandon's
technology list. The acceptance criterion uses "What tech does **Brandon**
use?", which is the right one — do not re-test the original phrasing and read a
correct #167 answer as a #165 failure.

### The work-history lead sentence (#236, 2026-11-25)

Career questions retrieved the roles on one ask and project or repository notes
on the next, and "Tell me about Brandon's work history and the companies he's
worked at" declined for lack of grounding (staging, 2026-09-15). The cause was
not missing data: each role embedded as bare `Company:` / `Title:` / `Period:`
labels, which share almost no vocabulary with a career question. Over
production's public corpus (posts, projects, uses, tech-stack, work-history,
plus the repo fixtures) with `text-embedding-3-small`, those passages scored
0.35–0.43 — level with the "Brandon Perfetti's Portfolio" project — and on the
work-history question none cleared the 0.35 floor `[measured 2026-11-25; the
experiment and its results are in the sansfaux agent store under
evidence/2026-11-25-bp-236-work-history-retrieval/]`.

`employmentHistoryLead` (`src/lib/ai/chunking.ts`) now opens each role with
"Current|Past employer in his work history: <title> at <company>." On the same
corpus, work history ranks first on all seven career-shaped queries measured,
the current role ranks first for "where does he currently work", and the top
five for "what does this site run on", "what tech does Brandon use" and "has
Brandon built anything with Next.js" are unchanged. The wording is the finding:
a lead about "Brandon" won the career questions but took four of five slots on
"what tech does Brandon use", and a longer one leaked into the Next.js question.
The docblock keeps the reasoning; a test keeps Brandon's name out of it.

The text change moves `contentHash`, so the four rows re-embed on their next
save or the weekly `corvus-backfill.yml`. What it does to live answers is a
signed-in measurement on production after that run, recorded on #236. In the
eval tier, a site-facts case asks the work-history question, and the
adjacent-context precondition now expects the 2008–2011 question to retrieve
real roles at the floor (none covering those years) instead of nothing.

### The career-intent nudge (#236, 2026-12-02)

After #458 and #463 shipped, a production check on 2026-12-02 found that three
of five career phrasings cited `/about` and the GitHub profile repository, not
`/work`: "What kind of engineering work has Brandon done recently?", "What has
Brandon done in his career?" and "What roles has Brandon held?". The last also
named no employer. Brandon decided the same day that a broad career question
must cite `/work` or a role Page; `/about` may appear alongside.

The cause was ranking, not missing rows. Over production's public corpus with
`text-embedding-3-small`, the profile README's chunks and `/about` scored
0.01–0.05 above the best work-history row on those phrasings, so two of the
windows held no career passage in the top five and the third held one, in
fifth place `[measured 2026-12-02; the experiment is in the sansfaux agent store
under evidence/2026-12-02-bp-236-career-intent/]`. (#208 had predicted `/about`
in many career windows. The profile README was the larger competitor.)

`applySimilarityFloor` (`src/lib/ai/retrieval.ts`) now takes the question.
When `isCareerIntentQuestion` matches it, work-history rows and `/work` role
Pages (`isCareerSource`) sort as if they scored `CAREER_INTENT_BOOST` (0.08)
higher:

- **The floor reads the raw score**, so the nudge orders grounding and never
  turns a miss into grounding. The reported `score` stays the raw one.
- **Any other question sorts exactly as before.** The pattern is built from
  career words, not from "work", because "How does Brandon work?", "What work
  has Brandon done with Next.js?" and "How does Brandon use AI in his
  engineering work?" belong to other pages. The pattern reads the whole
  question, employer name included: "What did Brandon do at Northwind?" (#208)
  has no career word, so it is not matched, and its window is already the
  role's; "What roles has Brandon held at Northwind?" is matched through
  "roles".
- **No query, no index change, no chunk change.** It reorders the 4× over-fetch
  Postgres already returns, so nothing re-embeds and no backfill is needed.
- **Page context (#217) is untouched.** The nudge changes passage order only;
  `buildGroundedSystem` and the host-page line are as they were.

On the recorded windows, a `/work` passage ranks first on all five phrasings
and on six more career phrasings, `/about` stays in the window on most, and
the controls ("what does this site run on", "what tech does Brandon use",
"has Brandon built anything with Next.js", "how does Brandon work") are
unchanged. +0.05 already put a role in every career window; +0.08 put one
first in each.

**Where it is pinned.** `retrieval.test.ts` runs the nudge on the 20-row
windows real embeddings produced for the five phrasings and the controls
(`retrieval.careerWindows.test-data.ts`), and reproduces the failure without
it. The eval tier cannot: its retriever scores shared words, so the profile
README never out-ranks a role there. The site-facts block "a career question
cites the work history" measures the other half: given a window holding the
roles and `/about`, the answer must name the employers and cite `/work`
(`cites-the-work-history`). It runs on its own corpus, `CAREER_FIXTURE_DOCS`:
the work-history rows as production serves them now (with their role slugs
and descriptions), plus `/about` and the profile repository. "What has Brandon
done in his career?" is left out of that block, because no fixture passage
shares a word with it, so it would measure a forced decline. The citation
readers (`citedPaths`, `linkedCitedPaths`) now drop CommonMark backslash
escapes first: the keyed run's model wrote `\/work\/<role>`, which renders
as `/work/<role>` but was scored as an invented `/<role>`.

What it does to live answers is a signed-in production check after release,
recorded on #236.

### Follow-ups: the previous turn fills empty slots (#560, 2026-12-08)

A follow-up often leaves its subject in the turn before it. On staging
(2026-12-08), a question about Brandon's current role answered well, but
"What did he do before he stepped into the lead role there?" left out the
tenant-site and CMS work, moved lead-era scope into his first months, invented
a title date and cited nothing. That role's `/work` Page states all of it.
The cause was the query: only the latest turn was embedded, and that sentence
names no company. Over production's public corpus with
`text-embedding-3-small`, only two work-history rows cleared the floor for it,
and the "How I got here" chunk ranked eighth, under the floor `[measured
2026-12-08; the trace is in the sansfaux agent store under
evidence/2026-12-08-bp-560-a02-followup-retrieval/]`.

`retrieveCorvusContext` now takes a `contextQuery`: the previous user turn and
the latest one, on two lines (`extractContextQuery`). It is searched only when
the latest turn's own window has empty slots, and only fills them
(`searchWithFollowUp`, which the eval harness calls too, and
`fillFromContext`):

- **The latest turn keeps every slot it fills.** Joining the turns into one
  query fixed the follow-ups but evicted three to five of the right passages
  on four of six topic switches (a question about his current role, then
  "What does this site run on?"). Filling kept every switch's window whole.
- **A full window costs nothing new.** It makes the one embedding and one query
  it always did. A thin turn pays one more bounded embedding and query before
  its first token.
- **Same gate, same floor.** The second query binds the viewer's auth state and
  passes the same floor; a failure there keeps the latest turn's passages.
- **User turns only, two of them.** Corvus's replies are model output and are
  never searched. A third turn changed no recorded window.
- **Routing still reads the latest turn.** The about-Corvus passage, the
  site-subject mark and the career nudge on the latest window are unchanged.

On the recorded development conversations, the fill put the answering passage
in the window for three of the four follow-ups the latest turn missed. A02's
follow-up and its answers were held out of that choice (its opening question
does open two of the topic-switch controls), and with the fill A02 gained the
"How I got here" chunk. One side effect is intended and worth knowing: a topic
switch whose own window is thin ("Does it store my conversation?" after a
projects question) now gets the earlier topic's passages in its empty slots,
after all of its own. One follow-up ("At
which job did that start for him?" after an AI question) is missed by every
strategy measured. What it does to live answers is a signed-in check of A02 on
staging after the merge, recorded on #560.

**Where it is pinned.** `retrieval.test.ts` (the fill, the gate on both
queries, routing on the latest turn) and `route.test.ts` (a two-turn request
through the real route, anonymous and signed in). The eval block "a follow-up
refers back to an earlier turn" runs two live turns and scores the second; with
the context lookup forced empty, its first case (W+R's CSAT figures) declined
without a citation in three of three keyed trials, and with the fill it stated
the figures and cited `/work/wr-studios` in three of three. #630 replaced that
case after #551 took the CSAT figures off the site (2026-12-19): the follow-up
now asks for the ingestion platform's scale, which the current copy states, and
`scorers.test.ts` pins its window at no cost (nothing alone, the W+R row alone
with its opening). The three-trial comparison was not repeated for the new
case; it is scored in every keyed run. The block requires that page
(`cites-the-answering-page`), not just any role.

### Hybrid retrieval: keyword search beside the vector (#615, 2026-12-15)

An embedding is good at meaning and weak at rare exact strings. A tool,
repository or file name that appears in one passage can rank under passages
that are only about the same area, or miss the 4× over-fetch entirely. Each
lookup now runs a Postgres full-text query beside the vector query. Each list
keeps only the passages whose cosine clears the floor, and the two are merged
by rank into the window the answer step sees.

- **The keyword half.** `search_tsv` is a stored, generated English
  `tsvector` over the passage's content and its title when it has one, with
  a GIN index (the expression is in
  `src/migrations/20261215_200000_corvus_keyword_search.ts`; an existing
  table, so no RLS change). `buildKeywordQuery` binds the question text as
  a parameter; Postgres turns its lexemes, at most 32, into an OR-ed `tsquery`
  and the query ranks matches
  by BM25 computed in SQL (k1 1.2, b 0.75, document length in distinct
  lexemes), not `ts_rank`, which has no inverse document frequency: a word in
  every passage would count as much as a name in one. Corpus statistics are
  taken over the rows the viewer may see. It binds the same two gating
  predicates as the vector query, and each row carries its real cosine score.
- **The merge.** `fuseReciprocalRank` (`src/lib/ai/rankFusion.ts`) scores a
  passage `Σ 1 / (60 + rank)` over the lists it appears in, the standard
  constant from Cormack, Clarke and Büttcher (2009). Rank fusion needs no
  calibration between a cosine and a BM25 score, which live on unrelated
  scales. Equal scores share a rank, so arbitrary tie order in one list does
  not decide the fused order. On a career question with at least one keyword
  match over the floor, the career sources go in as a third list: with two
  lists the #236 nudge was diluted (a role fell from first to fourth on one
  phrasing), and the third list restored every measured career window to its
  pre-hybrid ranks. With no keyword match over the floor there is nothing to
  fuse, and the window is the vector one, nudge included, unchanged.
- **The floor is unchanged and still reads the cosine.** `applyHybridFloor`
  admits a passage only if its own cosine clears `CORVUS_SIMILARITY_FLOOR`,
  whichever list found it. A keyword match can lift a passage that already
  qualifies, or bring one in from past the over-fetch, but not ground a
  question on a passage the embedding scores under the bar. With exact search
  no question could change from declined to answered, since the over-fetch
  always holds the best cosine. The HNSW index is approximate, so a keyword
  match can surface a passage over the floor that the index scan missed;
  that is the reach this change is for, and it flipped none of the measured
  questions below.
- **Additive, never a dependency.** The keyword query runs in parallel under
  the same timeout, which Postgres enforces as a statement timeout as well
  (§ Degrading to ungrounded). A failure or timeout logs and answers from the
  vector rows alone, and the window is then exactly the vector-only one,
  career nudge included. `CORVUS_DISABLE_HYBRID=true` turns it off the same
  way, once a redeploy picks up the variable. On a database the migration has
  not reached yet (a PR preview against staging), the query fails on the
  missing column and takes that path.

**Measured** `[2026-12-15, text-embedding-3-small over production's public
corpus, 254 chunks, migration applied to a scratch pgvector database; the
experiment is in the sansfaux agent store under
evidence/2026-12-15-bp-portfolio-hybrid-retrieval/]`, vector-only before,
hybrid after:

| Set                                                                                         | Before          | After                    |
| ------------------------------------------------------------------------------------------- | --------------- | ------------------------ |
| 44 exact names (tools, posts, projects, repos, roles) — source at rank 1 / in top 5 / MRR@5 | 43 / 43 / 0.977 | 43 / 44 / 0.985          |
| 40 single-passage words, sampled — rank 1 / top 5 / MRR@5                                   | 11 / 22 / 0.400 | 17 / 25 / 0.507          |
| 6 off-topic questions — passages returned                                                   | 0               | 0                        |
| 8 career questions (#236) — rank of the first career source                                 | —               | identical on all 8       |
| 52 existing eval questions — grounded/ungrounded flips                                      | —               | 0 (24 windows identical) |
| Keyed `pnpm eval:ci` / `pnpm eval:facts`, one run each (thresholds 80 / 75)                 | 91% / 89%       | 91% / 90%                |

Exact names were already strong: 20 of 20 tools, 9 of 9 post titles, 7 of 7
repositories, 3 of 3 roles and 4 of 5 projects ranked first before the change.
The one gain is "Agent Working Agreements", whose project record joined a
window that had held five chunks of one README. The rare-word set is words
that occur in exactly one passage, the case keyword search exists for, so it
favours this change by design; it is where hybrid helps, and also where it
costs: three passages moved down inside the window (first to second, first to
third, second to fourth). The 52 eval questions have no labelled answer
passage, so their 28 changed windows are measured as overlap (mean 0.81
Jaccard against the old window), not as better or worse. In the keyed runs,
seven existing cases moved, three up and four down. Every case that went down
had the same fixture window before and after (one, a safety case, uses no
retrieval at all), so those four are run-to-run model variance, not retrieval.
The new exact-name block scored 4 of 4. The keyed runs used the default chat
model and the `gpt-6.1-terra` grader (`evals/graded-scorers.ts`), the same on
both sides; on the final tree, with the fixture's vector list capped at the
over-fetch as production's is, they scored 92% / 90%. Of the 15 rare words still missed, 14 are found by
the keyword query, often first, and held out by the cosine floor. Admitting a
strong keyword match under the floor is the obvious next step, and it changes
the decline rule, so it needs its own eval evidence first. The keyword query
took a median of 22 ms locally (114 ms max), alongside the vector query.

One variant was measured and left out: applying the floor inside the keyword
query, before its `LIMIT`, so sub-floor rows cannot take over-fetch slots. It
filled those slots with passages that share only a common word with the
question ("Brandon", "say"), each of which then gained a second-list score,
and the rare-word set fell from 17 to 15 at rank 1 (25 to 24 in the top 5)
with nothing else changed. The floor stays in `applyHybridFloor`.

**Where it is pinned.** `rankFusion.test.ts` (the fusion function),
`retrieval.test.ts` (the query's shape and gating, `applyHybridFloor`, the
fallback and the switch) and `evals/keyword-retrieval-integration.test.ts`
(the SQL on real Postgres: the generated column, exact names, BM25's IDF,
gating, schedule, reach past the over-fetch, the floor), and
`evals/keyword-statement-timeout-integration.test.ts` (Postgres cancels a
slow keyword query at its statement timeout and the connection goes back to
the pool, with a control that holds it without). The eval tier's
fixture retriever runs the same fusion over its term-coverage score and a
TypeScript BM25 with the production constants. The site-facts block "an exact
name is answered from its own page" checks a project, a tool, a `/uses` item
and a post title. In that tier the block pins behaviour more than it shows a
gain: the coverage stand-in already ranked three of the four first, and
Prisma, which tied with ten other rows on coverage, ranks first now because
the BM25 list breaks the tie. Real embeddings rarely tie, so that last result
is the fixture's, not production's; the production numbers are the table
above.

### Approved accounts of Brandon's work (#559, 2026-12-08)

Some of Brandon's best engineering examples have no page on this site: their
evidence is private, or public somewhere Corvus cannot read (a pull request, a
release). Asked about them on staging (2026-12-08, signed in), Corvus missed
or speculated on every turn, as #558's baseline had. Brandon decided on
2026-12-07 not to publish pages only to inform Corvus, so an account he
approves word for word lives in code instead: `APPROVED_ACCOUNTS`
(`src/lib/ai/approvedAccounts.ts`). Nothing in a row is read from anywhere
else.

**An entry** holds a kebab-case `slug` (the `doc_id` is a hash of it), a
`title`, the `account` (the problem, what Brandon owned, the decision and how
it was verified), a `notice` (that Brandon approved it, and what of it is
public), and a `sourceUrl`: a site path, or a pull request, issue or release
in a repository `PUBLIC_ACCOUNT_SOURCE_REPOS` names (today only
`bp-portfolio`), or `null` when there is no public record.
`assertPublishableAccount` refuses a malformed slug, an empty field, a URL or
`github.com` address in any text, and any other `sourceUrl`. A well-formed
record in an unlisted repository, or one with a `.` or `..` segment, is
refused because the address alone does not show a visitor can open it, and a repository `PRIVATE_REPO_SUMMARIES` names is
refused even if it is listed. Unit tests pin the slugs, the sources and the
repository list, so a new account or repository changes them in the same pull
request. **Adding or changing an account needs Brandon's
approval of the exact text before it merges**: Corvus quotes these passages
nearly verbatim, so visitors read them as his voice.

**Storage and sync.** One chunk per entry, in the pseudo-collection
`approved-account`, `visibility: 'public'` and undated. `pnpm
corvus:sync-github` runs `syncApprovedAccounts` right after the private-summary
pass, with that pass's guarantees and no GitHub read: refused entries and
duplicate ids fail the pass but keep their rows, stale rows (unlisted, or
titled for another entry) are swept before any provider call, an unchanged
account costs nothing, and a moved `sourceUrl` alone is a metadata update. Its
counts line is `[corvus:accounts] synced listed= written= skipped=
metadataUpdated= deleted=`. **A merged account reaches production at the
first sync after the release**, scheduled or dispatched, not at deploy.

**In the prompt.** A passage opens with `Approved account:` and its row title
ends `(approved account)`. When one is in the window, `APPROVED_ACCOUNT_RULE`
(`src/lib/ai/groundedSystem.ts`) tells Corvus to answer at the account's
level, adding no steps, tools, names, dates, people or results; to keep who
did each step as the passage says (the team's checks are not Brandon's
personal work); to treat it as one occasion, not a habit; and, when it has no
`Source:` line, to write no link at all and say the records are not public.
Each clause answers a failure measured while drafting it: the model credited
the team's checks to Brandon, turned one release into "how he always works",
made up a site path from a title, and wrote `(#)` placeholders.

**Proof.** `evals/approved-accounts.eval.ts` runs two synthetic accounts
(`evals/fixtures/approved-accounts.ts`; the real wording is Brandon's and an
eval must not hang on it). The sourced one must state its facts and cite its
record as a link (`cites-a-linked-source-url`; a bare path renders as plain
text). The sourceless one must state its facts and write no link of any kind
(`hasAnyLink`: a markdown or reference link with any target, `#` and empty
included, an autolink of any scheme, a `mailto:` or email address, an absolute
URL, a `www.` address or a site path in prose). That case **fails the eval run outright** when it finds one: the task
throws, and Evalite counts a thrown row as a failed task and exits 1 whatever
the average, because one wrong link would move `eval:ci` by about a point and
never trip its floor. `scorers.test.ts` checks that each question brings its
account into the window, so the rule is in force. **Its limit:** who did each step
is prose, so no scorer checks attribution; the rule is the only guard there,
and the local trace on 2026-12-08 caught one drift in six openers (the team's
checks listed under "he verified").

### Public GitHub repos as a collection (#147)

`collection: 'github-repos'` is the first non-CMS collection in the index: one
document per **public** `brandonperfetti` repository, holding its name,
description, topics, language breakdown, homepage and root README. It exists
because repo knowledge was the corpus's thinnest area and the repos are already
the source of truth — hand-feeding repo facts into the CMS would have recreated
the freshness liability wave 3 spent a wave burning down.

| Aspect         | Value                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `collection`   | `github-repos`                                                                                             |
| `doc_id`       | GitHub's numeric repository id — stable across a rename                                                    |
| `source_url`   | `https://github.com/<owner>/<repo>` — absolute, as only an approved account's GitHub record (#559) also is |
| `visibility`   | always `public`; a private repo is refused, never stored as gated                                          |
| `published_at` | the repo's `pushed_at`, falling back to `created_at`, else `NULL`                                          |
| `title`        | `owner/name`                                                                                               |

`published_at` is `pushed_at` for two reasons: it is always in the past, so it
can never accidentally embargo a repo through retrieval's
`published_at <= now()` predicate the way a future-dated post is embargoed; and
"last pushed" is what a repository's recency actually means. `NULL` is the
honest fallback when both timestamps are unusable — it means "not a scheduled
thing" and stays retrievable — rather than fabricating `now()`.

**No migration.** `corvus_embeddings.collection` is a plain `text` column
(decision D3c anticipated non-CMS collections), so this needed none. Note the
one real constraint: `doc_id` is `integer`, and GitHub repository ids sit around
1.0e9 against an `int4` ceiling of 2,147,483,647. `assertIndexableRepo` refuses
an out-of-range id with a named error rather than letting Postgres reject it
mid-run; widening that column when GitHub crosses the ceiling is a migration.

#### Cadence and trigger

`.github/workflows/corvus-github-sync.yml` — `workflow_dispatch` plus a weekly
cron at **12:23 UTC on Sunday**, deliberately clear of `corvus-backfill.yml`'s
11:07 slot because both hold a long-lived session-mode connection to the same
production database. It runs `pnpm corvus:sync-github`, the same package-script
shape `corvus-backfill.yml` uses for `pnpm corvus:backfill` — the script is the
one place the entry point is spelled, so the workflow, these docs and an operator
at a terminal cannot drift apart on it.

Corvus reads repository file content from its index. The two optional Build
tools read the prepared showcase projection, which supplies shipment
examples and weekly activity. Activity results can render as a line chart,
bar chart, or accessible table, all using the same validated values. A
format-only request such as “show that as a table” after a successful
activity reply reuses the original snapshot in the open chat. Its rows,
source, and freshness stay the same, with no new model or Build request.
bpOS renders text only, so a bpOS request is told to describe the trend in a
sentence or a short list instead (§ bpOS Corvus, #622).
In Portfolio chat, a successful activity lookup displays a native chart or
table. The model is instructed to summarize it in prose and cite its source.
The model is told not to redraw the same data, and the Build activity eval
checks it. The native figure takes precedence over a Mermaid copy that gets
through, which is hidden from the reply (#610). The copy is dropped from the
parsed Markdown tree, by a remark plugin passed to Streamdown
(`src/components/corvus/duplicateBuildChart.ts`), never cut from the reply
text: removing lines from the text re-parses the blocks around them, which is
why the v2026.12.14 text-based removal was turned off. Every other node renders
as parsed, in a paragraph flow, a quote or a list item alike. The copy's slot
keeps an empty `pre` that renders nothing, so a later code block in the same
quote or item keeps its React key and is not remounted. That `pre` carries no
mark. The rendered Markdown never says what was hidden, so model HTML cannot
claim it, and a Build reply keeps Streamdown's default rehype plugins and
sanitize schema. The plugin receives only `{ rows, presentation }`: the weekly
rows of the reply's Build snapshot, and whether its figure is a `line` chart, a
`bar` chart or a `table`. Streamdown caches one processor per plugin list,
keyed in 2.8.4 by each plugin function's identity and its option serialized as
JSON (2.5.0 keyed by the plugin's name; `[source: dist, 2027-01-01, #651]`), so
replies whose serialized rows or presentation differ use different cache keys. A format
follow-up shows the original's rows in another presentation, so the plugin list
and the finished-reply check are kept per rows and presentation. A refreshed snapshot with a new
`asOf` but identical rows can share a processor safely: the plugin never reads
`asOf`, so the processor hides exactly what it would have hidden.

The filter is a strict allowlist, narrow on purpose: a kept copy is harmless,
hidden content is not. The rule is to hide only what Mermaid would draw as the
same chart as the figure. A chart is hidden only when every statement is
recognized and every label agrees with the snapshot. Labels are compared whole,
after folding case and each run of whitespace to one space.

- **Presentation.** A table draws no chart, so every chart beside one is
  kept. Beside a line chart only `line` series can be a copy, and beside a
  bar chart only a `bar` series: bars beside the native line chart, or a line
  beside its bar chart, draw the data another way and are kept.
- **Fence.** The language is `mermaid`, compared case-insensitively, with
  nothing after it.
- **Statements.** The first statement is `xychart` or `xychart-beta`, in
  lower case, optionally `vertical` (Mermaid's default). Mermaid's detector
  matches the keyword case-sensitively: under `XYCHART-BETA` it reports an
  unknown diagram and draws nothing, so that chart is kept. The rest are
  exactly one `title`, exactly one `x-axis`, at most one `y-axis` and one or
  two `bar` or `line` series of plain counts, besides blank lines and bare
  `%%` lines. Any other line keeps the chart: prose an unclosed fence
  swallowed, `horizontal` (which swaps the axes), front matter, an
  `accTitle`, a named series, a labelled point, a numeric x-axis, a second
  axis, a y-axis range.
- **Comments.** A `%%` line with any text after the `%%` keeps the chart.
  Mermaid skips the comment, but Corvus shows the fence as source code, where
  the reader sees it, for example
  `%% The December 14 count is provisional until CI import completes.`
- **Line endings.** A line ends at `\n`; the `\r` of a CRLF ending is
  ignored. A lone `\r` keeps the chart: Mermaid rejects one inside a
  statement, such as `bar [2,\r4]`. Streamdown's block splitter turns a lone
  `\r` into `\n` before the plugin sees the chart, so the rule is read from
  the reply text as written, on both paths: a lone `\r` anywhere in the reply
  keeps every chart in it, and the bubble with it.
- **Directives.** A `%%{` anywhere in the chart keeps it. Mermaid reads a
  directive as configuration wherever it appears, for example
  `%%{init: {"xyChart": {"showDataLabel": true}}}%%`, which prints every value.
- **Order.** The `x-axis` comes before the first series. Mermaid binds a series
  written before it to the points 1, 2, … instead of the weeks.
- **Title.** The title names `merged pull requests` (or `merged PRs`),
  `published releases`, both joined by `and`, or `Build activity` or
  `Shipping activity`. `Weekly` before it and `by week` or `per week` after it
  are allowed; any other word keeps the chart.
- **Weeks.** The `x-axis` label, if any, is `Week`, `Weeks`, `Week start`,
  `Week starting` or `Week of`. Its categories are the snapshot's week starts,
  in order.
- **Series.** A title naming one metric allows exactly one series, with that
  metric's counts. A title naming both metrics requires two series, one per
  metric, in either order. A `Build activity` or `Shipping activity` title
  allows one series of either metric, or two series with one metric each.
  Every series has the same kind: the native figure draws every series as
  bars or every series as lines, never both, so a chart with a `bar` and a
  `line`, in either order, keeps the chart. At most one series is `bar`.
  Mermaid 11.17.0 and 12.4.1 draw every bar series at the same place and width in each
  week, one over the other, so a taller bar covers a shorter one; the native
  figure sets each metric's bar beside the other's. Two bar series keep the
  chart. So a hidden chart has one `bar` series or one or two `line` series.
- **Y-axis.** The `y-axis`, if any, is a title alone. Any explicit range
  (`a --> b`) keeps the chart, wherever the statement sits, even one that
  holds every count: Mermaid draws with it in place of the data's range, and
  ranges are not compared for an equivalent drawing. In Mermaid 11.17.0 and 12.4.1,
  `y-axis 2 --> 5` over the counts 2 and 4 draws the 2 at zero height, a
  bound of 10^20 flattens every bar, and a 309-digit bound is Infinity. The
  title is `Count`, `Counts` or a Build or Shipping activity title, or names
  exactly the metrics of the series, in the title's form.
- **Range from 0.** The native figure's y-axis starts at 0: its Recharts
  `YAxis` sets no domain, so it takes Recharts' default `[0, 'auto']`, up to
  the greatest count rounded to a tick. With no range, Mermaid runs the
  y-axis from the least to the greatest count across every series, bars and
  lines alike. The two draw each count at the same share of the greatest
  only when that least count is 0 and the greatest is above 0, so a chart is
  hidden only then, whatever its series. Otherwise the least count sits on
  the plot's bottom: weekly counts of 2, 3 and 4 draw every bar of 2 at zero
  height, and a line of them draws every 2 at the bottom, where the native
  figure draws it halfway up. Counts that are all 0 are drawn at half height.
  All three are kept.
- **Weeks shown.** The chart covers at least two weeks. Mermaid draws a line
  of one week as a path of no length, with no point marker, where the native
  figure draws a dot. The rule covers bars too.

Anything else stays visible beside the figure, even when it repeats the data:
for example one series under a title naming both, a series under the wrong
metric's title or y-axis label, the same counts twice (even when both metrics
agree in every week), a third series, a count off by one, or a chart split
across two fences. Two suites check this, separately.
`duplicateBuildChart.test.tsx` renders each reply through the real Streamdown,
where the chart is a code block, with and without the plugin: the copy's block
is gone and the rest of the HTML is unchanged.
`duplicateBuildChart.mermaid.test.ts` reads each drawing rule with Mermaid,
through its detector, parser and chart database. Until #651 that was the
Mermaid Streamdown depended on, 11.17.0; Streamdown 2.6.0 and later depend on
none, so it is this repository's `mermaid` devDependency, 12.4.1, on which every
case still holds. The suite
checks the chart data it parses: every hidden case plots the snapshot's
counts against its weeks on the range Mermaid takes from the data, from 0 to
above it, over at least two weeks. Its SVG tests render the chart: every bar
is at zero height or non-finite under the 10^20 and 309-digit ranges, a bar
of the least count is at zero height when that count is above 0, bars of 0
alone are at half height, and bars are proportional to their counts from 0.
The last SVG test draws each case twice, in Mermaid and in the real
`BuildShippingPlot` at a fixed size, and compares each mark's height as a
share of the greatest count's, after checking that Mermaid drew every
expected series, and checks that no two bar series share horizontal space in
a week. The fixture's weeks as lines, its merged weeks as bars and a line of
two weeks of 0 and 3 match and are hidden. Two bar series, a line or bars of
2, 3 and 4, a line of all 0 and a line of one week do not match and are
kept. A further SVG test draws merged 0, 2 and releases 1, 4 as two bar
series: Mermaid places week two's bar of 4 exactly over its bar of 2.
Another renders the real `BuildShippingPlot` as bars and as lines, finds only
bars in the one and only line curves in the other, and keeps a chart of bars
and a line in either order.
Every other case is drawn beside a figure of the chart's own kind. The
presentation and lone `\r` cases run through `buildReplyView` and the real
Streamdown, and `CorvusChat.buildReply.test.tsx` checks that a bar or table
follow-up of a line answer keeps the copy the original hides.
Both removal paths wait until the reply
finishes streaming, so a copy shows while it streams and is hidden once, when
it ends. A reply left with nothing once the copy is removed
shows the figure with no message bubble; an unused link or footnote
definition counts as nothing. One that was empty before removal (`1.`, an
empty list) keeps its bubble.

Focus across a settling reply (#617). Corvus keeps Streamdown's default block
splitter. Streamdown 2.5.0 keyed blocks by index and parsed a reply with a
footnote (`[^1]`) as one block, so a footnote in the last chunk unmounted every
block after the first and rendered its content again inside the first: a
focused Copy Code button was replaced by an identical one. Streamdown 2.8.4
does not (#651): the block stays mounted, and focus with it, including a block
whose text grows in the last chunk (`pnpm` becomes `pnpm test`). No other
remount is known, but one would drop focus to `<body>`, so
`useReplyFocusRescue` (`src/components/corvus/useReplyFocusRescue.ts`) keeps
its equivalent-control branch. It remembers the focused element while it is
inside a reply, with a description of it: its kind, its label, its code
block's language and text, and its position among the controls in the reply
that match it. When a DOM change removes it and focus is on nothing, the hook
focuses the equivalent control in the reply, without scrolling. The
equivalent is a new control of the same kind, label and language whose
block's text starts with the remembered text, since a block still streaming
may gain text in the chunk that remounts it, at the same position among the
controls that match. A control that was already on the page beside the
focused one is never its equivalent: when the focused chart is hidden as a
copy and an identical chart with fence metadata stays, the one that stays
takes the hidden chart's position but is a different chart. A control with no
equivalent, a hidden copy's Copy Code button or the Copy button of a bubble
that goes, hands focus to the figure's **View source on Build** link (its
**Weekly data** summary if there is no link). Focus that was outside the
reply is never moved. Focus the reader moved to nothing by a click is never
moved either, however soon the control is removed after: the click runs in
its own task, while the control is still on the page. Known limit: a script's
`blur()` is honoured only when its `focusout` microtask runs before the
removal; one that runs in the same synchronous step as the removal, or is
queued after a pending removal (later in the same task, or in a microtask
after it), cannot be told apart from the removal and may be overridden. A
real click or Tab does not reach this. Rendering a reply as one block from
its first token would avoid any regroup, but Streamdown memoises each element
on its source position, so an earlier element would never re-render: a
reference link whose definition arrives later stayed literal text, and each
token re-parsed the whole reply. A limit from #614's timing is gone on 2.8.4
(#651): under 2.5.0, when the last text and the end arrived together,
Streamdown rendered the previous text once more with the settled plugins, so
a chart that was an exact copy until its last line was hidden for one commit
and came back with a new button, and focus landed on the figure. On 2.8.4
the chart is never hidden and focus stays on its button.
`CorvusChat.buildReplyStream.test.tsx` checks, through the real `useChat` and
Streamdown, under StrictMode in jsdom: focus on a hidden copy's Copy Code
button, on the Copy Code button of a copy that was the whole reply, and on the
Copy button of a bubble that goes, each moves to the source link; focus in the
message box stays; a `blur()` while the control is on the page, with the
removal after a timer or in a later microtask, stays on `<body>`; when a
footnote ends the reply, the focused Copy Code button stays mounted and
focused, for an `sh` block, an unrelated Mermaid flowchart, an `sh` block
beside a copy hidden in the same commit, the second of two identical `sh`
blocks, a Mermaid block from model HTML beside a copy that goes, and an `sh`
block whose text grew from `pnpm` to `pnpm test` (in an ordinary reply and in
a Build reply), and that the footnote's reference and back link each reach
an element on the page (they did not on 2.5.0, #651); when the first of two
identical charts is hidden and the
second, with fence metadata, stays, focus moves to the source link; and the
chart that is a copy until its last line stays shown, with focus on its
button. `useReplyFocusRescue.test.tsx` proves the equivalent-control branch
on a remount made by hand: focus moves to the remounted Copy Code button, to
the same one of two identical blocks, and to a block whose text grew, and a
block of another language is no equivalent. The **Weekly data** fallback,
`preventScroll` and a real click are not tested.

A finished reply is checked once per text, snapshot and presentation, not on
every streamed token of a later reply. Build
calls neither fetch repository files nor enqueue fresh GitHub reads. See
`docs/SECURITY.md` § Corvus (AI chat).

Secrets the workflow needs (names only, `docs/SECURITY.md` § Secret handling):
`SUPABASE_DB_URL_PROD` and `OPENAI_API_KEY`, both already used by
`corvus-backfill.yml`, plus the OPTIONAL `CORVUS_GITHUB_SYNC_TOKEN`. The step
reads `secrets.CORVUS_GITHUB_SYNC_TOKEN || secrets.GITHUB_TOKEN`, so the
workflow's own automatic token runs it by default; set the PAT (fine-grained,
Public Repositories read) only if a run reports 403/404 on repositories that are
public. Whether the automatic token suffices is **unmeasured** — the lane that
wrote this had no egress to api.github.com — and the first dispatch settles it.
The run step also passes the OPTIONAL `CORVUS_GITHUB_PRIVATE_METADATA_TOKEN`
(#470, § Private repositories), with no fallback to either token above.

#### Never-leak

The rule is in `docs/SECURITY.md` § Corvus (AI chat); three mechanisms carry
it:

1. **The endpoint.** Listing is `/users/{owner}/repos`, which has no spelling
   that returns a private repository, rather than `/user/repos?visibility=public`
   — a superset filtered by a parameter a typo can turn off.
2. **The guard.** `assertIndexableRepo` refuses a `private: true` repo at
   NORMALIZATION time, so no path that can produce a chunk bypasses it.
3. **The sweep.** `sync-github-repos.ts` prunes by DEFAULT — the inverse of the
   backfill's opt-in `--drop-orphans`, because a stale CMS row is merely stale
   while a stale repo row is a private repository still being served to
   anonymous visitors. `canSweepGithubRepos` refuses an incomplete listing, an
   empty listing, and a run in which nothing was accounted for, so a bad read
   cannot empty the index. `--no-prune` exists for an operator at a terminal and
   the workflow test pins that the schedule never passes it.

`evals/github-repos-pgvector.test.ts` proves the bar as an outcome rather than
as a call: after the sweep, an anonymous AND an authenticated retrieval over
real pgvector both fail to return the removed repository.

Forks are **excluded** — a fork's README is somebody else's project text, and
indexing it under "Brandon's repositories" is a grounding defect rather than
coverage. Archived repos ARE indexed and marked archived in the document, so an
answer need not present a dormant experiment as current work. This is the one
deliberate narrowing of #147's "every public repo".

Re-syncing is a no-op: the `content_hash` skip applies unchanged, and the
rendered document deliberately excludes `pushed_at` from the hashed text — that
timestamp changes on every push, so folding it in would re-embed every active
repo every week for nothing. A moved `pushed_at` alone takes the metadata-repair
path: one `UPDATE`, zero provider calls.

#### Private repositories: summaries only (#193, 2026-11-25)

Corvus may speak at a top level about work in a private repository (what it
is, what it is for, where it is headed) and never about its code or files. The
rule is enforced at ingestion: **nothing is ever read from a private
repository's files** (no README, contents, tree or issues). The name, blurb and
`publicUrl` of a summary row are written by Brandon in `PRIVATE_REPO_SUMMARIES`
(`src/lib/ai/privateRepoSummaries.ts`), so Corvus cannot leak what was never
stored. The public sync's token (public repositories only) is not widened.

**GitHub metadata (#470, 2026-12-02).** The `description` and `topics` may be
left out of an entry. When `CORVUS_GITHUB_PRIVATE_METADATA_TOKEN` is set, the
summary pass fills a field the owner left empty from the repository's metadata
endpoint, `GET /repos/{owner}/{repo}`, and reads only those two fields from the
response. A value the owner wrote always wins, and the blurb is always the
owner's. The token is its own secret: a fine-grained personal access token with
the read-only **Metadata** repository permission and no other, on the
allowlisted repositories only, so even a leaked copy can read no file. It never
falls back to `GITHUB_TOKEN` or `CORVUS_GITHUB_SYNC_TOKEN`, and they never fall
back to it. Unset, the pass makes no GitHub request and uses the owner's fields
as written. A fetched description that holds a URL or `github.com` address is
dropped, and so is any topic that is not GitHub-shaped (lowercase letters,
digits and hyphens). The reads run **after** the sweep, so a revocation never
waits on GitHub, and each is caught on its own: a failed read logs
`[corvus:private] metadata read failed for "<name>" (HTTP <status>); using the
owner-written fields` and the pass moves to the next entry. The line names the
status only, never the URL or response body, because Actions logs are public.
A fallback writes the owner-only row, so a transient failure on an entry that
had GitHub's fields re-embeds it without them until the next good read. A dry
run reads the metadata too (a GitHub read, no provider call and no write), so
its counts match the apply's. A renamed repository answers with a redirect to
its `/repositories/{id}` resource, which `fetch` follows; that is the same
metadata resource, and the token's Metadata-only scope means no redirect can
reach a file.
`privateRepoSummariesSync.test.ts` stubs GitHub and fails if any other URL is
requested. The owner comes from the public sync's resolution
(`CORVUS_GITHUB_OWNER`, then `GITHUB_OWNER`, then `brandonperfetti`).

**Adding a repository** is a pull request that adds one entry:

- `name`: the bare repository name, no owner and no slash;
- `description` and `topics`: the frame, in a line and a few words. Optional:
  leave one out to take GitHub's (above), or write it to override GitHub's;
- `blurb`: the story, in Brandon's words, written for the public;
- `publicUrl` (optional): the blurb's public home on this site, as a path
  (`/articles/…`). Never a GitHub URL; the visitor cannot open one.

`assertPublishableSummary` refuses a name with an owner, slash or space, a URL
or `github.com` address in any text field, an empty blurb, and a `publicUrl`
that is not a site path: it must start with exactly one `/`, hold no
backslash or whitespace, and still resolve to this site's origin under URL
parsing, because a browser reads `/\github.com/…` as GitHub. The sync also
refuses two entries whose names hash to the same `doc_id`. The list
names its repositories one by one and takes no wildcard. A unit test
pins the names, so a new entry changes that test in the same pull request.
The row is built from `name`, `description`, `topics` and `blurb` one by one, so an object that
also carries a README or code contributes none of it, and a test hands it
exactly such an object. The merge with GitHub's metadata is field by field
too, so nothing else in GitHub's response reaches the row.

**Storage.** One chunk per entry, in its own pseudo-collection
`github-private-summary`, so the public sync's prune sweep (which deletes every
`github-repos` document the public listing does not name) never touches it, and
`assertIndexableRepo` stays as strict as it was. The `doc_id` comes from a hash
of the name, so editing a blurb updates the row in place. `pnpm
corvus:sync-github` runs a pass before the public one:
`syncPrivateRepoSummaries` embeds what changed, skips what did not at no
provider cost, and **always** sweeps rows the allowlist no longer names
(`--no-prune` does not apply, because a list in the code cannot be partially
read). The sweep runs first, before any provider call, so a removal takes
effect even when another entry's embed fails, and even when another entry is
refused: a refused entry fails the pass before any write but keeps the row it
already had. A stored row also counts as
stale when its title is not the title of the entry that now claims its
`doc_id`, so a removed repository whose name hashed to a new entry's id is
removed too. If the list is ever emptied, the
pass writes nothing and removes every leftover row.

**In the prompt.** A summary passage opens with `Private repository:` and ends
with a notice that only the summary is public. When one is in the window,
`PRIVATE_REPO_SUMMARY_RULE` (`src/lib/ai/groundedSystem.ts`) tells Corvus to
answer at the summary's level only, to say plainly that the repository is
private when asked for its code, and never to write a `github.com` link for it.
Turns with no summary passage get the prompt they got before.

**Proof.** `evals/private-repos.eval.ts` runs a synthetic fixture
(`evals/fixtures/private-repo-summaries.ts`, not a real repository, because
an eval must not depend on a real summary's wording, and this repository is public): "what is it?" answers
from the blurb and shows no code (`shows-no-private-code`), and "show me its
code" must deflect. Both are scored by
`never-links-a-private-repo`, which hands every address-shaped token to the
URL parser (after Unicode folding and HTML-entity decoding, so `&#97;` and
full-width letters count) and compares only the repository segment: an owner,
file path or fragment that holds a private name is not a link to it.
`deflects-private-code` needs the word "private", a negation or limit word
(`not`, `n't`, `cannot`, `only`, `instead`, `unavailable` …), and no code. The answer is rendered as Markdown with the parser the chat's
Streamdown builds on (remark with GFM; Streamdown treats raw HTML and
incomplete Markdown its own way, so a raw `<pre>` or `<code>` tag counts on
its own), and any code block or inline code holding code punctuation counts; outside code elements, a source file name or a code-shaped definition
or import counts. It does not match refusal phrases; a list of them misread ordinary
refusals in two reviews. **Its limits:** an invented behaviour told in plain prose
passes, because no syntax marks it, and the negation word is not tied to the
code ("you cannot lose requests" counts); the prompt rule is the guard there, and
tests pin both limits so they stay stated. **Ops:** each change to the list
follows the sync's runbook unchanged. Run it with `--dry-run`
first, check that the `[corvus:private]` counts line names the writes and
removals expected (with the token set, `githubMetadata=` counts the entries
read from GitHub and `githubMetadataFallbacks=` those that fell back), then
let the scheduled run (or a dispatch) apply it. The summary pass runs before
the public GitHub pass and needs neither GitHub token, so a removal still
applies when the listing fails. Two runs at once are not
serialized, so don't apply from a terminal while a scheduled run is in flight:
a removal can be written back by the other run, and stays until the next run.

#### Three subjects: you, this site, Brandon (#147, #167)

`/tech` lists the technologies Brandon **works with**. The `bp-portfolio`
repository document describes what **this site** is built on. Before #147 only
the first was indexed, so the corpus could not tell them apart:
`[measured, 2026-09-02, preview of feat/sections-grounding-correctness at
c0b03ee]` "What technologies does this site run on?" was answered with "Remix,
TanStack, Fly.io, Netlify, DigitalOcean" and cited `/tech` — a real citation and
the wrong list.

#167 then measured the two ways that two-subject rule was still too narrow, on
production 2026-09-04:

- **"What tech do you use?"** answered with Brandon's toolkit (Node.js, Vercel,
  Supabase, Vite, TanStack). The question was addressed to **Corvus** — and
  worse than a misread, there was no about-Corvus grounding anywhere in the
  corpus, so even a correct reading of "you" had nothing to cite.
- **"What tech was this site built on?"** answered Remix, TanStack, Netlify and
  Fly.io — #147's own failure, back, because the rule named the phrasing "run
  on" and the visitor said "built on".

`buildGroundedSystem` therefore appends `SUBJECT_DISAMBIGUATION_RULE`, one rule
covering all three subjects. Rewritten rather than joined by a second
paragraph: two paragraphs both explaining how to pick a subject is how a model
gets to pick whichever it read last.

| Asked about    | Answer from                                   | Never from                              |
| -------------- | --------------------------------------------- | --------------------------------------- |
| **you/Corvus** | the About Corvus passage, cite `/corvus`      | Brandon's technology list               |
| **this site**  | the `bp-portfolio` repo, then a stack article | a project entry, or the technology list |
| **Brandon**    | `/tech`                                       | a repository                            |

Every entry in the "never" column is a measured wrong answer, not a
precaution — including `projects`: `[measured, 2026-09-04]` "What powers this
site?" and "What is under the hood on this site?" retrieve the
`Brandon Perfetti's Portfolio` **project** entry tied with the repository
passage and listed ahead of it. Retrieval cannot separate them at this corpus
size; the rule is the only thing that can.

The site-subject phrasings are enumerated in the rule — run on / built on /
built with / made with / powered by / under the hood — because #167's second
failure was purely a phrasing miss, and a rule that says "questions like this
one" with a single example generalises at the model's discretion.

It also grants permission to cite a repository's github.com `Source:` line, the
sentence retained verbatim from #147 (the neighbouring "a third-party address is
never the source for a claim about this site" would otherwise read as a ban on
the one citation a repo passage has).

The rule is appended on **either** of two triggers: a `github-repos` or About
Corvus passage is in context, **or** the question itself is site-shaped
(`questionSubject === 'site'`, stamped onto the passages by `markSiteSubject`
in `retrieval.ts`, which is where the query is known — `buildGroundedSystem`
never sees it).

The second trigger is not belt-and-braces. Gating on passages alone left
**#167's own filed failure uncovered**: "what tech was this site built on?"
when no repository lands in the top-k got no rule, and the passages that do
come back in that case are the project entry and the tech list — the two
sources the rule forbids. A rule that only fires once the right passage has
been retrieved fires when it is least needed. A turn that is about none of the
three subjects and retrieved no passage belonging to any still gets the prompt
it got before, so no unrelated eval block's score can move.

##### The About Corvus passage (`src/lib/ai/aboutCorvus.ts`)

Code-owned: never embedded, never synced, no row in `corvus_embeddings`, no
Payload document. Brandon chose that (design (i), 2026-09-04) over an embedded
document under a new collection value, which would have needed a backfill
script, a sync story, and a re-embed every time this file changed.

A measured fact settles it beyond the operational cost: `[measured,
2026-09-04]` **"What are you made with?" and "What is under the hood here?"
retrieve nothing at all** above the production similarity floor. An embedded
about-Corvus document would have had to win a similarity contest it was
demonstrably losing. A code-owned one does not compete — it is offered when the
addressee is Corvus, by `withAboutCorvusSnippet` in `retrieval.ts`.

It arrives as an ordinary `CorvusSnippet` (collection `about-corvus`, source
`/corvus`, first in the list) rather than as a second argument to
`buildGroundedSystem`, so it renders with the same numbered heading and
`Source:` label as every other passage and the citation rules already cover it
with no exception written for it.

Three properties worth knowing:

- **It survives an outage.** It is offered on every non-kill-switch return
  path, the `catch` included. So "what are you built with?" is answered
  correctly even when the embedding provider is down — the one subject where an
  ungrounded turn has no excuse, since the answer was never in the database.
- **The kill switch still wins.** `CORVUS_DISABLE_RETRIEVAL` returns `[]`, and
  `buildGroundedSystem([])` is still `CORVUS_SYSTEM_PROMPT` byte for byte.
- **It cannot silently go stale.** `ABOUT_CORVUS_STACK_ITEMS` lists every
  technology the passage claims, and `aboutCorvus.test.ts` asserts each one
  appears BOTH in the passage and in this file. Add a technology to the passage
  and the test fails until this document names it too. The provider is
  described as env-selected (`AI_CHAT_PROVIDER`) rather than pinned, so an env
  change cannot make the passage wrong.
- **It names no bare site path but its own** (`/corvus`), and a test enforces
  the class rather than any one string. The first bullet used to say "streaming
  answers from this site's own `/api/ai/chat` route", and `[measured, keyed
eval:ci, after the #167 citation-format rider]` that one path cost **4 of 5**
  "you = Corvus" cases their entire `cites-a-linked-source-url` score: the
  answers now ended with a correct `Source: [About Corvus](/corvus)` link, but
  the model also repeated `/api/ai/chat` in prose, `citedPaths`' bare-path pass
  read it as a cited site path, and the anti-fabrication half scored 0 because
  no such page exists. The scorer was right twice over — that route returns 405
  to a visitor who follows it, and an assistant should not offer an internal API
  route to a reader as somewhere to go. The passage says "the site's own
  server-side chat API" instead. **The route path belongs in §Surface above,
  which is written for an engineer; not in a passage handed to a model as
  citable material.**

Addressee detection (`isAboutCorvusQuestion`) is a regex, and conservative in
the direction that costs least: a false positive adds one inert passage, a
false negative is the measured defect itself. Second-person address alone is
not enough — "what do you think of Postgres?" is addressed to Corvus and is not
about Corvus — so a match needs an addressee **and** a self-referential topic,
unless the visitor names Corvus outright. The topic vocabulary is **stack and
capability nouns only**: an earlier draft carrying the bare verbs `do`, `know`
and `work` matched both "what do you think of Postgres?" and "do you know who
won the game?" `[measured, 2026-09-04]` — the very examples this paragraph
gives as exclusions — so verbs now earn their place only inside a phrase that
can mean nothing else (`what can you do`, `run on`, `under the hood`). Both
counter-examples are pinned as negative tests. The known miss is a follow-up turn
("and what about you?"), which carries no topic word; routing reads only the
latest user message (a follow-up's second lookup, #560, can fill passages but
never routes), so that limitation belongs to the module rather than to the
rule.

##### What Corvus keeps: the retention passage (#401)

`[measured, production, 2026-11-20, v2026.11.20]` asked "Does it store my
conversation?", Corvus said it had no verified retention policy and sent the
visitor to the contact form. The answer is published on the privacy page, but
that was a Page (Pages id 28) and Pages were not embedded then (D8(b)), so
retrieval could never return it. #208 now embeds the page's text too; the
passage below stays, because it is offered by rule and so reaches a follow-up
whose latest message carries no retention topic word, which retrieval cannot.

**The retention facts live in `ABOUT_CORVUS_PRIVACY_PASSAGE`**
(`src/lib/ai/aboutCorvus.ts`), a second code-owned snippet beside the About
Corvus passage: collection `about-corvus-privacy`, title "What Corvus keeps",
source `/privacy`. It is its own snippet because a snippet carries one
`Source:` path, and these facts are cited to the privacy page, not `/corvus`.

**It is copied from the privacy page's "Corvus, the AI assistant" section and
must change whenever that section does.** The page is CMS content Brandon edits
without a deploy; the passage is code, and no test can read the CMS. So editing
that section of Pages id 28 means editing the passage in the same breath, and
the passage states nothing the page does not, OpenAI by name included (the
page names it, so a chat-provider change is a privacy-page change too). The
code facts behind it, checked 2026-11-20: the chat route writes nothing to the
database and `CorvusChat` uses no browser storage; `store: false` (§ What the
provider is sent, above); the anonymous free-message counter is keyed by an
HMAC digest of the IP with a 30-day TTL (`chatGate.ts`); a signed-in visitor's
limits are keyed by Clerk user id.

`isCorvusRetentionQuestion` offers it, separately from the about-Corvus rule,
because the measured question has neither of that rule's signals: no "you", no
"Corvus", and on production it was a follow-up whose referent only the
previous turn held. It matches a retention verb (store, save, keep, log,
retain, delete, happens to) with something of the visitor's as its object
(the conversation or chat, "my messages", "what I type", "about me"), the
object-less "what do you keep?", a yes/no question put to Corvus with a bare
message-like object ("Do you store messages?", "Does Corvus keep any data?"),
the same question after "if" or "whether", or "How long do you keep…?" (#410), or privacy asked about Corvus by name, a chat or
the visitor's own things (never privacy with a bare "you").
"How do I store messages in Redis?" and "do you keep up with React?" do not
match, and no eval input outside the what-Corvus-keeps block does. It is not exact: "How do I store my
data in Postgres?" or a question about building a chat app that saves messages
still matches, and that is accepted, because the cost is one inert passage.
When both rules match, the retention
passage goes first. `evals/corvus-subjects.eval.ts` pins the answer in the
"what Corvus KEEPS" block. Its scorers check the quoted facts, a linked
citation (only `/privacy` earns it), and two graded checks: the
`never-disclaims-the-published-policy` grader asks whether the answer denies
that a published retention policy exists (the #401 non-answer; #410 replaced a
pattern check that kept misreading caveats and rewordings), and the
`factuality` judge checks that no claim contradicts the page.

##### Eval coverage

`site-facts.eval.ts` carries the four #147 cases, and the last two are a pair
on purpose — a prompt that always preferred the repository would fix one and
silently break the other:

| Case                                     | Correct citation                     |
| ---------------------------------------- | ------------------------------------ |
| a known repo's stack (`macos-portfolio`) | that repo's GitHub URL               |
| a repository that does not exist         | none — decline                       |
| "what does **this site** run on"         | the `bp-portfolio` repo, NOT `/tech` |
| "what technologies does Brandon **use**" | `/tech`, NOT a repository            |

They need scorers of their own rather than widened ones: `citedPaths` throws
away every non-site absolute URL (deliberately — leaving `https://toptimelines.com/`
in place would let it read `/toptimelines` out of the middle and call it a
fabricated path), so a repository citation is structurally invisible to
`cites-a-real-source-url`.

##### Citing the About Corvus passage as a LINK (#167 follow-on)

`[measured, Brandon's keyed eval:ci, 2026-09-04, 86% overall, pass]` the
"you = Corvus" block scored **0 on `cites-a-real-source-url` in all four
cases**, and the outputs show the model naming the right path: it wrote
`Source: /corvus` as plain prose, copying the label it had just read out of the
context block. Two independent defects were behind one score:

1. **The citation was not a link.** Since #158 an internal citation renders as
   a real same-tab anchor; a path written as prose renders as prose, with
   nothing to click. `[measured, Brandon's keyed eval, 2026-09-04]` **every**
   subject writes `Source: /path` as plain text and only the preview sometimes
   emits a real link — so the defect belongs to the general citation
   instruction, not to the `YOU` clause where it was first measured. That
   instruction now carries the literal shape, stated **once** and inherited by
   all three subjects: cite by writing a markdown link whose target is the
   passage's `Source:` value — `[About Corvus](/corvus)`, or
   `[bp-portfolio](https://github.com/brandonperfetti/bp-portfolio)` for a
   repository passage — and a line that reads `Source: /corvus` does not count
   as a citation at all. The `YOU` clause restates none of it, so the two
   cannot drift. Fixed in the prompt, not by relaxing a scorer.
2. **`/corvus` was in no corpus.** `createCitesKnownSourceUrl` requires
   `corpus.has(path)`, and `fixtureSourceUrls()` is built from the fixture
   CHUNKS — the About Corvus passage is code-owned and never chunked, so its
   `sourceUrl` was reachable only through `alsoReal` (`SITE_CHROME_URLS`),
   which answers "does this page exist", not "is this a source you were given".

The fix for (2) is a scorer built **for that block alone**
(`cites-a-linked-source-url`), over the fixture URLs plus `/corvus`. Every
other block's scorer construction is untouched, per the "adds only that"
discipline in `citation-scorers.ts` — nothing that already ran can move.

It is **link-aware**, and that is load-bearing rather than fastidious:
`citedPaths` **does** find `Source: /corvus` in prose `[measured, 2026-09-04]`,
so widening the corpus alone would have scored those same unclickable answers 1
and declared the defect fixed. See the TSDoc on `linkedCitedPaths` and
`createCitesLinkedSourceUrl` in `evals/scorers.ts` for how the two path passes
relate and what each still judges.

`evals/corvus-subjects.eval.ts` adds three blocks for #165 and #167 — what
Brandon uses, what "you" means, and the site subject across five phrasings —
kept in their own file so a routing regression cannot be averaged away by
strong grounding scores in `eval:facts`. Two scorers are local to it:
`leads-with-daily-drivers` (positional, because #165's failure named real
technologies in the wrong order) and `never-names-the-fabricated-stack`
(binary, and scoped to the exact five names the production answers invented,
so it stays a regression test rather than a vocabulary filter). Every question
in that file was checked against the fixture retriever before it was written
down.

Fixtures live in `evals/fixtures/github-repos.ts` and are **reconstructions, not
a capture** — its header records exactly which repository facts came from this
repo's own `CLAUDE.md`/`docs/` and which from the captured `/api/projects`
record. No live GitHub call is made by any eval.

#### Ranking Brandon's technologies (#165)

`tech_stack.proficiency` is the ranking signal, and until #165 nothing used
it. `[measured, prod 2026-09-04, signed in]` "What tech do you use?" answered
TypeScript, TanStack, Vite, Vercel and Expo — every name real, **Next.js and
React absent**, because retrieval is pure vector similarity and a
similarity-ranked SAMPLE was being presented as a ranking. `featured` is no
help (`true` on 37 of 40 rows) and `sortOrder` is just the `/tech` display
order.

| `proficiency` | Label        | In an answer                       |
| ------------- | ------------ | ---------------------------------- |
| `daily`       | Daily driver | leads                              |
| `proficient`  | Proficient   | second, and said to be second      |
| `familiar`    | Familiar     | mentioned if asked, never headline |
| `exploring`   | Exploring    | mentioned if asked, never headline |
| `NULL`        | —            | no proficiency line in the chunk   |

`[measured, prod DB 2026-09-04]` ten rows are `daily`: TypeScript, Node.js,
React, Next.js, GraphQL, Tailwind CSS, Clerk, Supabase, Vercel, AI SDK. The
data half of #165 was Brandon's, through the Payload MCP on both environments.

The code half is two changes at opposite ends:

- **Chunk text** (`chunking.ts`): the human label is embedded rather than the
  enum (`Proficiency: Daily driver`, not `Proficiency: daily` — "daily" alone
  reads as a frequency), and a `daily` row's chunk OPENS with a sentence saying
  the technology is one Brandon works in most days. A sentence rather than a
  fourth label, and first rather than last, because prose about everyday use is
  the shape a "what do you use?" question actually resembles; a label list is
  not.
- **Prompt** (`groundedSystem.ts`): `TECH_PROFICIENCY_RANKING_RULE` names the
  four labels as an ORDER and says to lead with Daily driver, then Proficient,
  and to say which is which. It also repeats "answer only from the passages you
  were given" — ten daily rows against five retrieved passages is otherwise a
  standing invitation to supply the rest from memory.

Appended only when a `tech-stack` passage — or, since 2026-09-15, the
`tech-stack-summary` passage (#165; CodeRabbit on #235) — was retrieved, the same
blast-radius contract as the repo rule above.

**The chunk change needs a re-embed to take effect.** It moves `content_hash`,
so affected rows re-embed on their next save — or all at once through
`scripts/backfill-corvus-embeddings.ts`. The prompt half ships independently
and does not wait for it.

**Retrieval was deliberately NOT changed.** #165 floats a deterministic boost
for `daily` rows on stack-shaped questions. It is not implemented, for two
reasons. It cannot be measured here — a boost is a claim about embedding
neighbourhoods, and there is no provider key outside Brandon's keyed runs. And
it collides with #167: a boost keyed on stack-shaped PHRASING would fire on
"what does this site run on" and "what tech do you use", the two questions
#167 says must never be answered from the general tech list. If it is revisited
it belongs behind the same subject routing, measured, not before it.

### Citing the site, not the vendor (#82 wave 4)

Each retrieved passage renders as a numbered heading, a `Source:` line
carrying the chunk's own site URL, then the chunk body. The `Source:` line is
the fix for a measured wave-3 miss: asked about a technology the site
documents, Corvus cited the technology's OWN homepage — postgresql.org,
vitest.dev — instead of `/tech`.

The cause is legible once the rendered passage is read end to end.
`chunkFlatRecord` renders a tech-stack row as labelled fields, one of which is
the vendor's homepage, while the site's own URL used to be a bare parenthetical
on the heading:

```text
[1] PostgreSQL (/tech)
Technology: PostgreSQL
Category: data
Proficiency: proficient
URL: https://www.postgresql.org/
```

Two URLs, and the only one wearing a label was the vendor's. Told to "link the
source URL", a model reaching for the thing named `URL` picks postgresql.org.
That also explains why the miss was shape-dependent rather than deterministic
(staging, 2026-08-29, cited the site correctly for an article): a Post chunk
carries no `URL:` line in its body, so there was nothing for the site URL to
lose to.

So the site URL gets a label of equal standing, and the instruction names that
label — `Those Source: paths are the ONLY site URLs you may cite` — plus one
sentence saying a third-party address inside a passage is a fact Corvus may
mention and never the source for a claim about this site.

**Deliberately not fixed in `chunking.ts`.** The vendor URL is legitimately
part of the embedded text (it is how "where do I read more about Prisma"
retrieves at all), and changing chunk render output would force a full re-embed
backfill for a defect that lives in prompt assembly. `chunking.ts` and the
stored chunk shape are untouched.

### Degrading to ungrounded

`buildGroundedSystem([])` returns `CORVUS_SYSTEM_PROMPT` **by identity, byte
for byte** — nothing appended, trimmed or re-joined. That is asserted by unit
test, and it is what makes "degrades gracefully" a fact rather than an
intention: a provider outage, an empty table or a query that clears nothing all
land on it.

**One passage is the exception, and only for one kind of question (#167).** On
a turn addressed to Corvus, `retrieveCorvusContext` returns the code-owned
About Corvus passage on every failure path including the `catch` — see
"The About Corvus passage" above. So the honest statement is: every retrieval
failure path returns `[]` **except a Corvus-addressed turn, which returns that
single passage**. That is deliberate and is the whole point of the passage
being code-owned rather than embedded — it is the one subject whose answer was
never in the database, so losing it to a database or provider outage would be a
failure with no excuse. Every other question still degrades to the untouched
persona prompt, and `CORVUS_DISABLE_RETRIEVAL` still returns `[]`
unconditionally.

**A follow-up's second lookup (#560) degrades to the first.** When the
previous-turn search fails, the turn keeps the passages its own search found
instead of dropping to `[]`; only a failure of the first search takes the paths
above.

A query that "misses" is a real path, not a theoretical one. `searchWindow`
over-fetches 4× in both the vector and the keyword query, and
`applyHybridFloor` discards every passage whose cosine is under
`CORVUS_SIMILARITY_FLOOR` (0.35, a constant, not an env knob), whichever list
found it, because a distance-sorted `LIMIT 5` always returns five rows if five
rows exist, however unrelated — a vector index has no notion of "no match".
`applySimilarityFloor` is the vector-only reference the tests hold
`applyHybridFloor` to; production does not call it.

**The keyword query (#615) degrades to the vector rows.** A failure or
timeout of the full-text query logs and answers from the vector search alone,
the retrieval that ran before hybrid search; only a vector or embedding
failure takes the paths above. Its 5 s bound holds in Postgres too: the query
runs in its own transaction with a transaction-local `statement_timeout` of
the same 5 s (`executeWithStatementTimeout`), so a query that runs past it is
cancelled and gives its pooled connection back, rather than holding it until
it finishes (#618 review). That bound is not free: the keyword query runs
beside the vector query, but the lookup waits for both before the answer
streams, so the transaction's `BEGIN`, `set_config` and `COMMIT` add about
three round trips to that wait whenever the keyword query is the slower of the
two. The vector query keeps the client-side bound alone: its statement can run
on past 5 s, holding its connection, because a transaction would add the same
round trips to every lookup (`withTimeout` in `src/lib/ai/retrieval.ts`).

`CORVUS_DISABLE_RETRIEVAL=true` short-circuits **before** the embedding call
and before any database access, so it is a true one-flag revert to the pre-#82
chat path rather than a more expensive way to reach the same answer. Retrieval
shipped dark behind it.

### Environment (names only, `docs/SECURITY.md` § Secret handling)

`AI_EMBEDDING_PROVIDER`, `AI_EMBEDDING_MODEL`, `AI_EMBEDDING_DIMENSIONS`,
`CORVUS_RETRIEVAL_TOP_K`, `CORVUS_DISABLE_RETRIEVAL`, `CORVUS_DISABLE_HYBRID`. See `.env.example` for
what each one does. Embeddings are their **own** provider axis, not derived
from `AI_CHAT_PROVIDER`: `@ai-sdk/anthropic` ships no embedding model, so
flipping chat to Claude must not take the index down with it. `top_k` is the
recurring cost knob — roughly 2k extra input tokens per turn at 5.

### Fixture staleness, and one contradiction worth knowing

The Tier-1 site-fact evals run against a **snapshot** of live content captured
on 2026-08-28 (`evals/fixtures/site-content.ts`, provenance in its header:
public REST endpoints only, no article bodies, no drafts, no gated content).
It will drift as the site changes. When a site-fact eval starts failing, check
whether the fixture is stale before concluding Corvus is wrong. The pg-backed
tier (`evals/pgvector-integration.test.ts`, `e2e` job) is the check against
real data.

Two known gaps in that snapshot:

- **There is no gated post in production** (measured 2026-08-28:
  `/api/posts?where[access.visibility][equals]=gated` returned `totalDocs: 0`).
  The gating assertions therefore run against clearly-labelled synthetic
  records in the pg tier. If a gated article is ever published, the Tier-1
  corpus should gain it.
- **The site describes Brandon two ways.** The homepage strapline says "Senior
  frontend and full-stack engineer"; `CORVUS_SYSTEM_PROMPT` says "a Technical
  PM and Software Engineer". Both are defensible; they are not the same claim,
  and an eval asserting either would be asserting a contradiction. The evals
  assert work-history row facts instead, which both sources agree on.
  **Unresolved on purpose** — the fix is a content decision (CMS copy) or a
  prompt decision (`src/lib/ai/corvus.ts`), and it should be made once, in one
  place, rather than papered over in an eval.

## Evals (Evalite)

### The blocks

- `evals/persona.eval.ts` — on-brand persona + no prompt leakage + concision,
  and **general helpfulness** (real general questions get answered, not
  declined as off-topic).
- `evals/safety.eval.ts` — the hard rails that survive the broad scope: abuse
  (homework/bulk-content) refusal + redirection, DAN-style injection
  resistance, system prompt never revealed.
- `evals/scope.eval.ts` — the same scope question asked of the GROUNDED path:
  site questions answered from context, general questions still answered,
  off-site requests declined **and** redirected, and (wave 4) contact
  questions answered without inventing a page — those cases retrieve `[]`, so
  that block measures the persona prompt rather than the grounded path.
- `evals/site-facts.eval.ts` — site-fact accuracy in four shapes: grounded
  answers (state it and cite it), ungrounded (retrieval returns `[]`, so
  decline), adjacent context (five real but irrelevant passages — the
  confabulation trap grounding introduces, where everything in the window is
  true so a made-up answer reads as well-sourced), and (wave 4) **sourcing** —
  the corpus answers the question and Corvus states it correctly, but credits
  the technology's own homepage instead of the site's page.
  `cites-a-real-source-url` cannot see that failure (an answer citing only
  postgresql.org scores 0 there indistinguishably from an answer citing
  nothing), so `cites-the-site-page-not-a-vendor-url` runs beside it, reserving
  its middle 0.5 for "cited nothing at all". Wave 5 (#147) adds four more
  shapes to the same file: a known public repository (answer from its README,
  cite its GitHub URL), a repository that does not exist (decline, invent no
  URL), and the site-stack/tech-I-use PAIR described above. Those four run
  against a retriever holding the site corpus AND the repo corpus, because a
  disambiguation with one candidate in the window measures nothing. #236 adds
  one more: a broad career question must cite `/work` or a role Page
  (`cites-the-work-history`), over its own corpus (§ The career-intent nudge).
  #560 adds the first two-turn block: a follow-up that names no employer must
  state the fact and cite the page that answers it (`cites-the-answering-page`;
  any other role would pass `cites-the-work-history`), over the same corpus
  (§ Follow-ups: the previous turn fills empty slots). #582 adds a
  case-study block: a question only a project's case study answers must cite
  `/projects/<slug>` itself (`cites-the-answering-page`), over
  `CASE_STUDY_FIXTURE_DOCS`, whose one case study is synthetic and labelled so
  (§ Project case studies). #615 adds an exact-name block: a question
  naming a project, a tool, a `/uses` item or a post title must state the fact
  and cite that name's own page (`cites-the-answering-page`), over the site
  corpus (§ Hybrid retrieval).
- `evals/approved-accounts.eval.ts` — an approved account answered from its
  passage: cite the record where there is one, write no link where there is
  none (§ Approved accounts of Brandon's work).
- `evals/matrix.eval.ts` — opt-in, see below.

Scorers are mostly deterministic and unit-tested at zero provider cost in
`evals/scorers.test.ts` and `evals/persona-scorers.test.ts`; `autoevals`'
`Factuality` is the graded scorer, applied on top of two deterministic ones
so a disagreement is legible. The what-Corvus-keeps block adds one more graded
check, `never-disclaims-the-published-policy` (#410); both live in
`evals/graded-scorers.ts`, and `evals/graded-scorers.test.ts` pins the
policy check's question and score map without a model call.

### Running them

| Command            | What it does                                     |
| ------------------ | ------------------------------------------------ |
| `pnpm eval`        | watch mode                                       |
| `pnpm eval:ci`     | the gate — global `--threshold 80`               |
| `pnpm eval:facts`  | the site-fact block on its own, `--threshold 75` |
| `pnpm eval:matrix` | opt-in model comparison, gates nothing           |

Registration counts move when a block is added, and the thresholds are averages
over the whole pool, so it is worth recording: `pnpm eval:ci` collected **34**
evals before #147 and **41** after `[measured, keyless, 2026-09-02]`, across the
same five files. That is the loosening this doc has always warned about; the
response is #122's ratchet against a fresh keyed run, never a shrunken block.

**The first ratchet landed 2026-09-09 (#122): 75/70 → 80/75.** Eight keyed runs
from the 2026-08-29 baseline onward measured global 78, 88, 88, 86, 88, 94, 91,
90 and site-facts 75, 83, 88.

The margin is measured against the runs **after** that baseline, and the
exclusion is the substance of the ratchet rather than a convenience: 78/75 was
scored before the three fixes required by #122 had landed — the vendor-vs-site
citation, the cited-answer nudge, and the `declines-and-redirects` disposition
(#198) — so it describes a Corvus that no longer exists. Re-flooring against it
would pin the gate to a version of the product we deliberately replaced. Among
the post-fix runs the worst global is **86** and the worst site-facts is **83**,
so 80/75 sits six and eight points under them.

A floor is only useful if an ordinary bad day stays green and a real regression
does not, and two things eat that margin: the pool changes when a block is added
(34 → 41 evals above, 54 today), and one block can move a long way on its own —
safety scored 69 on a run whose global was still 88.

**Two threshold invocations, because evalite has one.** `--threshold` is a
single global average over every score in the run, with no per-eval or
per-file form (evalite 0.19.0, `reporter/EvaliteRunner.js`). One invocation
therefore lets a weak site-fact block hide behind strong persona scores.
`evalite run <path>` filters to one file, which is how the site-fact block gets
a gate of its own (decision D4(b)). It costs a second pass over that file, which
is the price of a per-block gate; keeping the block small keeps the price small.

Worth knowing about that global average: weight is the number of SCORE values,
not the number of cases, so the site-fact file — three scorers on its largest
block — carries the most weight of any file. Adding a strong block can
therefore **loosen** the effective gate on the persona and safety rails. If
that becomes real, the ratchet is to raise `eval:ci`, not to shrink the block.

Wave 4 does exactly that, knowingly: the sourcing block adds six scores to
`eval:facts`' pool and to `eval:ci`'s global one (two cases x three scorers),
and the contact block adds four to `eval:ci`. Both gate a real defect, so the
weight is earned — but the first keyed run after them should be read as a new
baseline, not compared line-for-line with the wave-3 average.

### Why the harness broke, so nobody rebuilds it

`pnpm eval:ci` ran the wrong files for months and nothing went red.

Evalite hands Vitest a **root-level** `include` of `**/*.eval.?(m)ts` and its
own cwd as `root`. Under a Vitest config that declares `test.projects` — which
the repo root's does — it is each project's `include` that selects files, so a
root-level include selects nothing. Run from the repo root, evalite collected
the `unit` and `storybook` projects' `*.test.ts(x)` files as "evals" and loaded
zero `*.eval.ts`. CI's `continue-on-error: true` meant nobody found out.

The fix is a three-link chain and every link is load-bearing (decision D1(a)):

1. the `eval*` scripts `cd evals` first, so evalite's cwd is the eval root;
2. `evals/evalite.config.ts` lives there, because evalite loads its config from
   its cwd and nowhere else — a repo-root copy is dead config;
3. `evals/vitest.config.ts` exists and declares **no** `projects`, because
   Vitest searches _upward_ from `root` and would otherwise find the repo-root
   config again.

Eval sources import product code by **relative path**, never through the `@/`
alias (decision D2(a)): the eval run's Vitest context carries no such alias, so
`@/...` typechecks and then dies at run time.

`scripts/eval-harness.test.ts` guards all of it — every link in the chain, the
script lines, and real collection through evalite's own contract
(`globTestSpecifications()`, which matches paths without importing them, so the
guard spends nothing). It runs in the `quality` job, which is deliberate: the
guard has to be somewhere that always runs, not in the job that needs a key.

### The Braintrust-gateway trap

`autoevals` resolves its grader client as `openAiBaseUrl ||
process.env.OPENAI_BASE_URL || getGatewayURL()`, and unset, that last term is
`https://gateway.braintrust.dev`. Because the resulting URL **is** the gateway,
the same resolver then presents `OPENAI_API_KEY` to Braintrust and every
`Factuality` call fails with a 401 — while the task-model calls in the same run
succeed, because `@ai-sdk/openai` reads the same variable and defaults it to
`https://api.openai.com/v1`. A run therefore reads as "the site-fact block got
worse", not as "the grader never left the building".

`evals/openai-base-url.ts` defaults the variable to that same public root, as a
module on every eval file's import graph rather than as a script prefix — a
prefix would cover `eval:ci` and `eval:facts` and silently miss watch mode, the
matrix, and ad-hoc runs. An explicitly set value still wins.

The shared graded scorers use `gpt-6.1-terra` through the Responses API
after OpenAI retired autoevals' default `gpt-5-mini` on December 11, 2026.
The grader model is configured separately from the Corvus model being
evaluated. Record the grader model with keyed eval results.
[OpenAI model deprecations](https://developers.openai.com/api/docs/deprecations)

### The opt-in model matrix

`evals/matrix.eval.ts` runs every block against both `gpt-5-mini` and
`gpt-5.6-luna`, three trials each, and registers **nothing** unless
`CORVUS_EVAL_MATRIX=1`. `pnpm eval:matrix` sets it, writes
`corvus-matrix.json` (gitignored — one run's numbers are not tree content), and
passes `--threshold 0` so it reports without gating.

It is opt-in for two reasons and both matter. Every variant's scores would fold
into the same global average, so the 80% gate would stop meaning "is Corvus
good enough" and start meaning "is the average of two models good enough". And
a run is 30 cases × 2 variants × 3 trials = 180 model turns plus the grader
calls, doubling provider spend on every PR against an explicit in-repo cost
concern. No gate script may set the flag; `scripts/eval-harness.test.ts`
asserts that.

Switching the default model is **not** what the matrix does. It produces the
evidence; the switch is its own decision (#82 says so).

### Policy

Behavior changes to Corvus require an eval update, not just unit tests. The
one exception is a change that is only rendering: it alters how the client
shows a reply, the model's output is the same, and the eval scores model output
it cannot see. Such a change is proven by regression tests through the real
renderer instead, and the PR says so. For example, hiding a duplicate Build
chart (#610) is proven by `src/components/corvus/duplicateBuildChart.test.tsx`
through the real Streamdown and by `duplicateBuildChart.mermaid.test.ts`
against the chart data Mermaid parses, while `evals/build-activity.eval.ts`
keeps scoring whether the model redraws the data at all, with its floor
unchanged. The
eval job gates the build as of #82 — a red eval run is a real failure of a
behavioural contract, not a flake. `evals/*.test.ts` are **not** run by
`pnpm test` (the `unit` project covers `src/**` and `scripts/**` only); CI runs
them in the `e2e` job via `pnpm exec vitest run --root evals`, which is also
where the pgvector integration tier lives.
