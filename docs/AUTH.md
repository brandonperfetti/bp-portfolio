# Auth, gating & email capture (Clerk)

## Setup

- `@clerk/nextjs`; middleware lives in `src/proxy.ts` (Next 16 proxy
  convention), wrapped by `isClerkEnabled()` so missing keys never break
  boot. `<ClerkProvider>` mounts in the frontend layout under the same gate,
  **from a client module** (`ClerkClientProvider`), never as `@clerk/nextjs`'s
  server `ClerkProvider` rendered from the layout directly. Loading
  `@clerk/nextjs` in client code renames Clerk's provider as a side effect, so
  rendered from the layout its name depended on what that server process had
  already loaded. A cold server then resumed the prerendered shell with a
  different name from the one the build recorded, and React rendered the
  whole page on the client instead (BP-PORTFOLIO-S;
  `ClerkClientProvider.resume.test.tsx` pins both halves).
- Routes: `/sign-in` (the site's own form on Clerk's `useSignIn()` hooks,
  #379, catch-all, below), `/sign-up` (the site's own form on Clerk's
  `useSignUp()` hooks, #377, below), `/sign-in/sso-callback` and
  `/sign-up/sso-callback` (where Google, and GitHub where it is on, return
  to, #431), `/account` (Clerk's
  `<UserProfile>`, catch-all, so a sub-page such as `/account/security`
  loads directly, #391).
- Header shows a signed-in-only `UserButton` chip (`HeaderUserButton`,
  mounted only when `isClerkEnabled()` — anonymous visitors and keys-off
  environments get the pre-auth header byte-identical). Sign-IN has no
  persistent header entry by design; gated-article CTAs are the door.
  "Manage account" navigates to `/account`, the one profile surface.
- Payload admin auth is **separate** (Payload Users) — Clerk never guards
  `/admin`. A Users account has a `role`, `owner` or `agent` (#489): only an
  owner enters `/admin`, and an agent writes drafts over the API
  (`docs/CONTENT_WORKFLOW.md` § Agent accounts). A new account with no role
  becomes an agent, except the first account of an empty site.

## Gating model (server-side, §12)

- Posts carry `access.visibility = public | gated` plus dormant
  `requiredPlan` / `requiredFeature` fields (Clerk Billing seam).
- Enforcement happens in RSCs via `getViewer()` (`src/lib/auth/getViewer.ts`)
  - `canAccess(isAuthenticated, doc)` (`src/access/canAccess.ts`): gated
    bodies are excluded from the payload for anonymous viewers — a teaser +
    sign-in prompt renders instead. What client components may and may not
    do: `docs/SECURITY.md` § End-user authorization (Clerk).
- `getViewer()` returns `{ isAuthenticated, userId }` (`userId` added #74). The
  Corvus chat route is the first consumer keying a rate limit by Clerk `userId`
  — anonymous visitors hit an IP-keyed free-taste gate + abuse limit, signed-in
  users a `userId`-keyed higher ceiling (see `docs/AI.md`).
- **Billing flip (do not build until asked):** enable Clerk Billing, replace
  the `canAccess` internals with plan/feature checks (`has({ plan })`), and
  the field seams light up. `// TODO(brandon): enable Clerk Billing` marks
  the seam.

## Email capture

- Three capture paths, one shared helper (`src/lib/email/captureContact.ts`,
  which never throws and returns an outcome only the newsletter confirm
  route reads;
  capture is never the other two callers' primary job, so they ignore it).
  It looks the address up by email first, because Resend documents no
  answer for a create on an existing contact (its OpenAPI spec lists only a
  201; one user report says it returns a plain success, resend-node#494),
  and a lookup of an absent one answers `404 not_found` (measured
  2026-11-21). A new address is created in the segment. An existing contact
  is added to `RESEND_CONTACT_SEGMENT_ID` when it is not already in it, on
  every path (#406), an unsubscribed one included: segment membership does
  not subscribe it, because a broadcast skips globally unsubscribed
  contacts. Its names and its opt-out are left as they are, except on the
  newsletter path below:
  1. Sign-up → explicit opt-in checkbox (unchecked by default) inside the
     sign-up form, then the Clerk webhook `POST /api/clerk/webhook` (svix
     signature verified with `CLERK_WEBHOOK_SIGNING_SECRET`), which captures
     only a sign-up that ticked it (#362, below).
  2. Contact form → explicit opt-in checkbox (unchecked by default) on
     the Messenger form; `/api/contact` captures only when the flag is
     set AND the message delivered.
  3. Newsletter Signup block → `/api/newsletter` (#367), **double opt-in**
     (Brandon, on #411). The form is one email field and no checkbox. A
     submit changes nothing on the list: it sends one email, through Resend,
     with a link to `/newsletter/confirm?token=…`. The token is stateless:
     the address and a three-day expiry sealed with AES-256-GCM, under a key
     derived from `PAYLOAD_SECRET` by HKDF with a fixed context label
     (`src/lib/email/newsletterConfirmToken.ts`). It is encrypted, not only
     signed, because the link's URL reaches Sentry, analytics and request
     logs, and the email redaction cannot see an address inside base64; GCM
     also authenticates it, so it confirms only the address it was sent to,
     and an edited, forged or expired one is refused. The link points at the
     host that took the sign-up when that is the site's host, a subdomain of
     it (staging) or the deployment's own Vercel host, so a staging sign-up
     confirms on staging under staging's secret. The header must be a bare
     host, and any other value falls back to `NEXT_PUBLIC_SITE_URL`, so a
     forged `Host` can't point a link sent from Brandon's address anywhere
     else. The page joins no one on load, because mail scanners open
     links in incoming mail; its **Confirm** button posts the token to
     `/api/newsletter/confirm`, which runs `captureContact` with `rejoin`.
     That creates a new contact in the segment, or, **for a reader who
     unsubscribed** (Brandon, on #404; #407), updates `unsubscribed: true`
     to `false` and reads it back (Resend's docs never say a `false`
     re-subscribes, so a contact still unsubscribed counts as a failure),
     then puts it in the segment. Only this path clears an opt-out; the
     webhook honours the sign-up's `mailingListOptIn` choice and the contact
     form its box. Because only the address's owner can confirm, a third
     party can no longer put anyone on the list or back on it; what the
     form still allows is sending a confirmation email to someone else's
     address, which the submit route's rate limit and Turnstile bound.
     **Replies.** The submit answers every address that was sent a link
     with "Thanks. Check your inbox for a link to confirm.", new or already
     on the list, and every address with a 503 "Couldn't sign you up right
     now. Please try again later." when Resend refuses the send or cannot
     be reached (#409). The confirm route answers `confirmed`, `expired`
     (410), `invalid` (400), `used` (410), `failed` or `incomplete`
     (503); a token's holder already knows its address, so these disclose
     nothing new.
     **Each link works once:** a verified token is claimed in Upstash
     (`newsletter:confirm-used:<token digest>`, `SET NX`, expiring with the
     token; `src/lib/email/newsletterTokenUse.ts`) before the join, so an
     old link pressed again after an unsubscribe answers `used` and never
     puts the reader back. A join that fails before the list changed (the
     lookup, or a create Resend refused with a 4xx) releases the claim so
     the same link can be retried (`failed`, 503); any other failure (a
     create that timed out, threw or got a 5xx, which may have committed,
     or the re-subscribe or segment step) keeps it, and answers `incomplete`
     (503): sign up again for a new link. If a release fails, the link
     stays used and a retry answers `used`, so the reader signs up again
     too. A store failure answers 503 and joins no one. Without Upstash
     the claim is a per-instance map outside production only; in
     production it refuses, so the route answers 503 rather than hold
     single use per instance. Only a token's canonical base64url spelling
     verifies, so a respelled link cannot get a fresh claim. A failure is
     reported to Sentry by stage with no address: the error names only the
     stage, the server and edge Sentry configs redact addresses from
     breadcrumbs, spans and the captured request body, where Resend's
     `/contacts/<email>` URLs and the form's own post would otherwise land
     (#409), and the confirm route's body and the page's URL carry only the
     encrypted token. If Resend ever accepted a re-subscribe without
     applying it, a once-unsubscribed reader's confirmation would fail every
     time, and Sentry's `resubscribe` stage is where that would first
     appear. No
     `RESEND_API_KEY` or no `PAYLOAD_SECRET` answers 503 on both routes,
     before any guard, with nothing sent and the list untouched. The
     confirm route has its own rate-limit bucket
     (`newsletter-confirm:<digest>`) and no Turnstile: the token is the
     proof. Guards shared with `/api/contact`
     (`src/lib/security/publicFormGuard.ts`).
     The capture rule:
     `docs/SECURITY.md` § Consent and analytics data.
     All three land in the Resend contact list, segmented via
     `RESEND_CONTACT_SEGMENT_ID`. What a broadcast must honour:
     `docs/SECURITY.md` § Consent and analytics data.
     (Migrated from the SendGrid marketing list 2026-08-10 — SendGrid walls
     contact storage behind a separate paid Marketing Campaigns plan.)
- Payload transactional email (forgot-password etc.) rides the
  `@payloadcms/email-resend` adapter configured in `payload.config.ts`
  (active when `RESEND_API_KEY` is set).

### Leaving the list (#365)

How a subscriber with no account (a contact-form or Newsletter Signup
opt-in) gets off the list.

- **The visitor, on their own: the unsubscribe link in each broadcast.**
  `[source: Resend docs, "Broadcast unsubscribe link",
resend.com/docs/dashboard/broadcasts/editor]` Resend gives each recipient
  of each broadcast a unique link, `{{{RESEND_UNSUBSCRIBE_URL}}}`, and the
  editor's Unsubscribe Footer inserts it; pressing it opens Resend's
  preference page, which sets the contact `unsubscribed`. Resend does not
  add the link by itself, so **every broadcast carries the Unsubscribe
  Footer** (or the placeholder as a link target), and **before the first
  send to the list, send the broadcast as a test to an address you own and
  press its unsubscribe link** (Brandon, 2026-11-18, on #365: the privacy
  page promises the link in every list email). Mail sent to the list any
  other way than a broadcast has no link unless its template adds one.
  `[measured 2026-11-22, Resend account, read-only list-broadcasts: 0
broadcasts]` nothing has been sent to the list yet, so no delivered email
  has been checked for the link.
- **An unsubscribe sticks.** `captureContact` leaves an existing contact's
  opt-out alone on the sign-up and contact-form paths (#411), so ticking the
  contact form's box again does not re-subscribe. Only the newsletter's own
  confirmation link does, by the owner of the address (§ Email capture, 3).
- **Brandon, on a "please remove me": one command, by address.**

  ```sh
  pnpm exec payload run scripts/remove-contact.ts -- <address>   # with that env's RESEND_API_KEY
  ```

  Run it with `pnpm exec`, not `pnpm payload`: the package script prints the
  expanded command, address included, to the terminal, and a bare `payload`
  is not on PATH.

  It looks the contact up and removes it with `removeContact`, the same
  marketing-scoped act the webhook performs for a deleted account, never a
  suppression (which would also block transactional mail such as a password
  reset). It takes exactly one address and keeps it out of its logs. It
  prints `removed` (Resend answered `deleted: true`), `absent` (Resend
  answered `not_found`) or `unconfirmed` (exit 1: a failure or a lost reply,
  so the contact may still be on the list; check the dashboard or run it
  again). Deleting the contact in the Resend dashboard does the same by hand.

- **Deleting an account is not a removal path for these subscribers.**
  `user.deleted` removes only the contact the account is mapped to
  (§ Contact hygiene below). Someone who joined through the contact form and
  later signed up without the opt-in has no mapped contact, so deleting the
  account leaves the address on the list: remove it by address as above.

### The sign-up opt-in (#362)

Until #362 every new account was added to the list. Now only a ticked box
joins, with the same wording as the contact form
(`MAILING_LIST_OPT_IN_LABEL`, `src/lib/email/mailingListOptIn.ts`).

- **Where the box is.** Inside the sign-up form
  (`src/components/auth/SignUpFormView.tsx`), under the heading and before
  every way of signing up, so someone using Google or GitHub meets it before
  the social buttons (#431). The form reads it at the moment of submit and sends it as
  `unsafeMetadata: { mailingListOptIn: <boolean> }` on the request that
  starts the sign-up; Clerk copies it onto the created user. **No Clerk
  dashboard setting is involved**, on any instance. How the form does that:
  "The custom sign-up form" below.
- **Where it is read.** `user.created` arrives with `unsafe_metadata`, and
  `hasMailingListOptIn` accepts only a literal `true`. Without it, and with no
  `external_id` mapping in the payload, the handler returns before any Resend,
  Clerk or Redis call: no contact, no `external_id`, no mirror key, on the
  first delivery and on a redelivery. (With a mapping and no opt-in it writes
  the Redis mirror only; see "Existing members" below.)
- **Fail-closed by construction.** A sign-up that never passes the box is not
  opted in: a social sign-in started on `/sign-in` that creates the account,
  an account made in the Clerk dashboard, a client that sends no metadata.
  A Google or GitHub sign-up on `/sign-up` that turns out to be an existing
  account is signed in, and the list is not touched for it.
  The box shows on the first step only, because the metadata goes out with
  the request that starts the sign-up; on the email-code step it could be
  ticked to no effect.
- **Why `unsafe_metadata` is acceptable here.** The signed-in user can write
  it from the browser, so it must never carry an entitlement. For this flag
  that is the point: the only thing a visitor can do with it is opt
  themselves in or out. A later change to it does nothing by itself, because
  `user.updated` acts only on accounts that already have a mapping.
- **Existing members are untouched.** Nothing in #362 removes or re-asks
  anyone. An account already on the list is recognised by its `external_id`
  mapping, not by a flag it predates, so its `user.updated` and
  `user.deleted` behave as before, and a `user.created` delivery whose payload
  carries its `external_id` reconciles the mirror without capturing again.
- **A replayed pre-#362 `user.created` no longer repairs anything.** A webhook
  replay resends the original payload, which for an account created before
  the opt-in has neither the flag nor an `external_id`, so it is a no-op: the
  handler cannot tell it from a new sign-up that declined, and it must not
  infer consent from an address. The same goes for a member whose
  `external_id` was written after the event fired (by the handler itself, or
  by the backfill): the id is on the live Clerk user, not in the replayed
  payload, so replaying does not repair their mirror. **The backfill repairs
  the second case** (`scripts/backfill-clerk-resend-mapping.ts`, below): it
  reads each user's `external_id` from Clerk when it plans and rewrites the
  mirror from that plan (so run it when no primary email is changing mid-run).
  It maps an unmapped user to the one Resend contact at their current primary
  address **only when that account's sign-up recorded the opt-in** (#374), so
  it does not repair the first: an unmapped pre-#362 account has no flag and
  is reported `not-opted-in`. Linking one by hand means setting its
  `external_id` to the contact's id in the Clerk dashboard, as in the repair
  below. Brandon
  decided no legacy run was needed (2026-11-18, #374).
- **What the backfill cannot repair.** It matches on the account's current
  primary email. A legacy member captured at address A whose mapping writes
  both failed, and who has since changed to address B, has a contact at A the
  backfill reports as `no-match` and leaves alone. Before #362 a replay of
  the original event (which carried A) could re-link it. Now it is a manual
  repair: find the contact at A in Resend, confirm it is that person's (the
  Clerk user's previous address), then set the Clerk user's `external_id` to
  the contact id in the Clerk dashboard. That edit fires `user.updated`, and
  the webhook then does its own sync: it finds the contact at A, sees the
  account's address is B, creates the contact at B, removes the one at A, and
  writes the new id to `external_id` and the mirror. Each of those steps is
  best-effort: a failure is logged (`[clerk-webhook]`, `[captureContact]` or
  `[resend-contacts]`) and the handler carries on or returns early, so any of
  them may not have happened. Do not assume the result; work towards this end
  state, in this order:

  **End state:** exactly one contact for this person in Resend, at B; the
  Clerk user's `external_id` is that contact's id; the Redis key
  `clerk:resend-contact:<clerk user id>` is that same id.

  1. **Wait for the `user.updated` delivery to finish.** Do nothing below, and
     do not run the backfill, while it is in flight.
  2. **Confirm the contact at B exists in Resend, and note its id.** If it
     does not, or you cannot tell (creating it was not attempted or failed,
     and the handler returned without touching anything else), **leave the
     contact at A alone**: it is the only
     one, and the mapping still points at it. Get B created first, by saving
     the Clerk user again so `user.updated` re-runs, and start again from
     step 1.
  3. **Only once B exists, check A.** If the contact at A is still in Resend
     (its removal was not attempted or failed), remove it by hand.
  4. **Make `external_id` B's id.** Whatever it holds now, and whether or not
     it agrees with the Redis key: both can hold A's deleted id if both writes
     failed. If it is not B's id, set it in the Clerk dashboard and confirm
     the edit took. That edit fires `user.updated` once more; the contact's
     address now matches the account's, so the handler changes nothing.
  5. **Make the Redis key B's id.** If it is not, run the backfill now, after
     step 4 and not before: it writes the mirror from the `external_id` it
     reads when it plans, so run on a stale `external_id` it would copy a
     deleted contact's id over the mirror. Then read the key again and
     confirm it is B's id.

  Skipping the order has a cost in each direction: removing A before B
  exists deletes the person's only contact, and a mirror left on A's id
  means a later account deletion removes nothing and leaves B in the
  audience.

- **Proven where.** Unit tests pin what the form hands to Clerk's hooks for
  each state of the box, and the webhook tests pin what each payload does.
  The hop between them, clerk-js putting the value in the request, is
  observed in a browser by `e2e/sign-up-opt-in.spec.ts`, which intercepts the
  request and creates no account. **Not proven by any test:** that Clerk
  stores the value across the trip to Google and delivers it on a real
  `user.created` (`docs/JOURNEYS.md`, "Sign up").

### The custom sign-up form (#377)

`/sign-up` is the site's own markup on Clerk's hooks, so the opt-in is a
field of the form and not a box beside Clerk's card. Clerk still owns the
password, the email code, the session and the bot check.

- **Pieces.** `SignUpFormView` is the markup, free of Clerk (so every state
  has a Storybook story, `Auth/SignUpForm`). `SignUpForm` drives it from
  `useSignUp()`. `SsoCallback` is the page Google returns to and mounts
  Clerk's `<HandleSSOCallback />`. The card, fields, Google button, code step
  and request lock are shared with the sign-in form (`AuthFormParts`,
  `useAuthSteps`), so a change to one form's frame is a change to both.
- **Email and password.** `signUp.password({ emailAddress, password,
unsafeMetadata })`, then `signUp.verifications.sendEmailCode()`, the
  six-digit code step in the same card, `verifyEmailCode()`, `finalize()`.
- **Google.** `signUp.sso({ strategy: 'oauth_google', unsafeMetadata, … })`
  with `/sign-up/sso-callback` as the return page.
- **The tick is read at submit, and the form locks.** The view reads the
  checkbox from the form's own data in the click or submit event and hands
  it up as a boolean; the same event disables the whole `<fieldset>`, the box
  included, until Clerk answers, and a second request cannot start beside the
  first. On an error the form unlocks and the next submit reads the box
  again. This closes the limit #373 recorded for Clerk's prebuilt form, which
  reported no submit event. "Use a different email" calls `signUp.reset()`,
  so an abandoned attempt's tick does not carry into the next one.
- **A second submit updates the same attempt.** When a sign-up attempt
  already exists in the browser (an earlier submit that Clerk accepted but
  that was not finished), clerk-js sends `signUp.password()` as an update to
  it, not a new attempt [source: clerk-js `SignUp.ts`, read 2026-11-18;
  Clerk's docs do not say]. The update carries `unsafeMetadata` too, so the
  box as it is at the latest submit is what clerk-js sends. That Clerk's
  server then replaces the earlier answer with it is not observed by any
  test. If Clerk refuses such an update, or it leaves the attempt somewhere
  the form cannot take it, the form discards the attempt (`signUp.reset()`)
  and keeps the reason on screen, so the next submit is a new attempt and not
  another update to a stuck one.
- **The card holds its step while a request is in flight.** Clerk's sign-up
  passes through other states on the way (it needs a code while the code is
  still being sent; it is complete a moment before the page changes), and the
  card does not follow them until the request settles. After a successful
  sign-in, and after Clerk accepts a Google sign-up, the form stays locked
  for the navigation; if the page is still there ten seconds later it unlocks
  and says it is taking longer than expected (nothing is known to have
  failed).
- **No state is a dead end.** The form unlocks on every Clerk error. If Clerk
  has created the account but the visitor is not signed in yet (the sign-in
  failed, or never navigated, or the page was reloaded in between), the card
  says "Your account is ready" and offers "Continue" (which calls the sign-in
  only) and the sign-in page; it does not show the first step, which would
  start a second sign-up for an address that now has an account. If the visitor
  comes back from Google and Clerk's callback handler sends them nowhere
  (it calls none of its handlers for a sign-up that still needs a field this
  form does not have), the callback page says after ten seconds that it is
  taking longer than expected and offers "Start again" and "Sign in" (Clerk
  may still be finishing a bot check or a transfer, so it neither claims
  failure nor redirects); it logs
  `[sign-up] sso callback unresolved` with the missing field names. "Start
  again" then lands on a form that says why ("A dashboard change can outrun
  the form", below).
- **The code step says so when the first code could not be sent** (#384).
  The card moves to the code step because Clerk's sign-up calls for a code,
  whether or not the email went out. It says "Enter the code we sent to …"
  only when this page sent one and Clerk accepted the send. If the send
  failed, it reads "We couldn't send a code to …" with Clerk's reason, until
  "Send a new code" succeeds. If the page did not see a send at all (a
  reload on the code step, or a return from Google with only the email left
  to verify), it claims neither: "Enter the verification code for …. If you
  don't have one, choose 'Send a new code'."
- **A signed-in visitor never sees the form** (#384). The page redirects
  them on the server to the `redirect_url` target when it is a path on this
  site, else the home page: where a finished sign-up lands, and what Clerk's
  prebuilt `<SignUp />` did before #377. Only a path is followed there: the
  server is given no origin to compare with, so an absolute `redirect_url`
  goes to the home page even when it is this site's (the form, in the
  browser, accepts one at the page's own origin). `/sign-up/sso-callback` does not redirect: a visitor Google
  has just signed in must reach Clerk's handler there.
- **`redirect_url` is ours to honour now.** Gated articles and Corvus link to
  `/sign-in?redirect_url=…`, and the target follows the visitor to
  `/sign-up`. Clerk's prebuilt form checked it; this form does, with
  `safeRedirectPath` (`src/lib/auth/safeRedirect.ts`): a path on this site,
  or a same-origin URL reduced to its path, and the home page for anything
  else. The callback page checks it again.
- **Bot check.** The form carries Clerk's `<div id="clerk-captcha" />` slot;
  clerk-js runs the check inside `signUp.password()` and `signUp.sso()`.
  `<HandleSSOCallback />` shows a challenge raised on the way back from
  Google. **Do not press "update" to "Challenge suspicious sign-ups" in the
  Clerk dashboard without re-testing both sign-up paths; Clerk says that
  update cannot be reversed.**
- **The password hint is a constant.** "At least 15 characters" comes from
  `PASSWORD_MIN_LENGTH` in `useAuthSteps.ts`, because Clerk's hooks expose no
  instance settings. 15 is production's value (measured 2026-11-18). If the
  dashboard value changes, change the constant; a too-short password is
  refused by Clerk either way, and its message shows under the field.
- **A dashboard change can outrun the form.** It has fields for email and
  password only. If a sign-up requirement is switched on in the Clerk
  dashboard (names, phone, legal consent), the form says it could not finish
  and logs `[sign-up] unsupported requirement` with the missing fields; the
  field has to be built before the setting goes live. That holds for both
  routes (#384). By email, the form sees it in the answer to its own request.
  By Google, the visitor comes back with the Google account verified and the
  field still missing; the form recognises that state when it loads, says it
  could not finish with Google, and discards the attempt, so the next choice
  starts a new one. An attempt missing only the email or the password is
  kept, since the first step collects those. A trip to Google the visitor abandoned is not treated
  this way: Google verified nothing, and the first step shows as before.
  A verification the form has no step for counts the same way (#386): the
  code step is shown only when the email is the one thing left to verify, so
  a sign-up that also wants a phone verified says it could not finish at
  once, by either route, instead of after the code. A Google sign-up that
  the code still does not finish is never told to sign up with Google.
- **The optional catch-all under `/sign-up` stays** although no prebuilt
  Clerk form is left to link into `/sign-up/…`: links Clerk built before
  #379, and bookmarks of them, land on the form instead of a 404.
- **`@clerk/nextjs` must stay at 7.9.13 or later**: that is the first release
  exporting `<HandleSSOCallback />`.

- **Live staging sign-up, 2026-11-24.** On deployment
  `dpl_6dZTqjYL1mAPecsa3Yd6XR1pEnFa` at `f4ae457e`, Brandon signed up
  with email on mobile. The code reached the Kody test inbox, verification
  succeeded, and the new account landed signed in on the staging home
  page. Google sign-up and mailing-list delivery were outside this
  hand-run.

### The custom sign-in form (#379)

`/sign-in` is the site's own markup on Clerk's `useSignIn()` hooks, in the
same card, fields and type as `/sign-up`, so the two pages are one pair.
Clerk still owns the password check, the codes, the session and the bot
check. Gated articles and Corvus link here, so it is the first auth page
most visitors see.

- **Pieces.** `SignInFormView` is the markup, free of Clerk (Storybook
  `Auth/SignInForm`, every state, both themes, 375px). `SignInForm` drives it
  from `useSignIn()`. `/sign-in/sso-callback` mounts `SsoCallback` with
  `flow="sign-in"`.
- **Which step shows is read from Clerk's sign-in**, never kept in the page:
  `complete` → "Almost there" (make the session active); `needs_new_password`
  → the new password; `needs_client_trust` or `needs_second_factor` with an
  emailed code on offer → the code step; `needs_first_factor` whose pending
  verification is `email_code` or `reset_password_email_code` → that code
  step; anything else → the first step. So a reload, or a return from Google
  that still needs something, lands where Clerk is. While a request is in
  flight the card holds the step it was sent from, as on sign-up.
- **Paths.** Production allows these (measured on its Clerk instance
  2026-11-18, #379): email and password, email and a one-time code, Google;
  no second factor; Device Trust on.
  - Email and password: `signIn.password({ emailAddress, password })`.
  - "Email me a sign-in code instead": `signIn.create({ identifier })`, then
    `signIn.emailCode.sendCode()` and `verifyCode()`. Offered for any
    address; an account whose first factors do not include `email_code` is
    told so and no code is sent.
  - "Forgot password?": `signIn.create({ identifier })`, then
    `signIn.resetPasswordEmailCode.sendCode()`, `verifyCode()` and
    `submitPassword({ password, signOutOfOtherSessions: true })`. The new
    password signs the visitor in and signs the account out everywhere else,
    which the step says before it is submitted.
  - Google: `signIn.sso({ strategy: 'oauth_google', … })` with
    `/sign-in/sso-callback` as the return page, always as a new attempt:
    `sso()` reuses an attempt that exists, and for one with no Google
    redirect on it (left by a refused "Email me a sign-in code") it neither
    starts Google nor returns an error. The form resets and calls `sso()` on
    the replacement resource from `useSignIn()`. The form stays locked only
    once Clerk has the URL to Google
    (`firstFactorVerification.externalVerificationRedirectURL`); without it
    it unlocks and logs `[sign-in] Google did not start`.
  - After any of them, a finished sign-in is made active with `finalize()`.
    **Device Trust** (`needs_client_trust`, Clerk's new-device check) and a
    second factor that offers an emailed code send one with
    `signIn.mfa.sendEmailCode()` and take it with `mfa.verifyEmailCode()`.
- **A Google sign-in for an address with no account** is made a sign-up by
  Clerk's callback handler (`signIn.isTransferable` →
  `signUp.create({ transfer: true })`, read from the installed
  `@clerk/react` 6.18.9). That account carries no `unsafeMetadata`, so it is
  never added to the mailing list (fail-closed, #362), as with the prebuilt
  sign-in before. The opt-in question is asked only on `/sign-up`; the
  sign-in form has no box.
- **Device Trust after Google.** Clerk's callback handler has no branch for
  `needs_client_trust`, so a Google sign-in that needs the new-device code
  would wait on the callback page until it stalls. `SsoCallback` sends such a
  sign-in to `/sign-in`. Only a sign-in whose first factor Google has just
  verified counts, so an older password attempt left in that state is not
  mistaken for it. The form, finding the second-factor step with no code
  sent by this page (that return, or a reload), sends one itself, once per
  attempt, as the password path does; a failed send reads "We couldn't send a
  code to …".
- **A step the form has no screen for says so.** A second factor other than
  an emailed code (an authenticator app, a text message), or Device Trust by
  text message (Clerk uses it only when email is off for the instance), ends
  with "We couldn't finish signing you in here…", logs
  `[sign-in] unsupported step` with the status and factor names, and drops
  the attempt. It does so in answer to the form's own request and, once per
  attempt, when the page loads in that state. **Before switching on MFA, or
  a second factor other than email, in the Clerk dashboard, build its step.**
- **A session task the site has no step for says so** (both forms and the
  Google callback page, `useFinalizeNavigate` and `sessionTask` in
  `useAuthSteps.ts`). Clerk can finish a sign-in or sign-up with the session
  still pending a task (`reset-password`, `setup-mfa`,
  `choose-organization`) and treats that session as signed out, so leaving
  for the destination would only bring the visitor back here. The page
  stays, shows "We couldn't finish signing you in here: your account needs
  one more step…", and logs `[sign-in]` / `[sign-up] session task this site
has no step for` with the task's name. The prebuilt `<SignIn>` showed these
  tasks itself; no setting that makes one is on today.
- **No state is a dead end**, as on sign-up: every Clerk error unlocks the
  form; a navigation that has not happened after ten seconds unlocks it with
  "This is taking longer than expected."; every code step has "Send a new
  code" and a way back to the first step (`signIn.reset()`); the code step
  never says a code was sent when this page did not see it sent.
- **A signed-in visitor never sees the form**: the page redirects them on
  the server, as `/sign-up` does (above). `/sign-in/sso-callback` does not.
- **`redirect_url`** is honoured through `safeRedirectPath` in the browser and
  on the server, as on sign-up, and carried to `/sign-up` and to the Google
  callback.
- **The catch-all** (`[[...sign-in]]`) stays: links and bookmarks of the
  prebuilt form's sub-paths (`/sign-in/factor-one`, …) land on the form, which
  shows whatever step Clerk's sign-in is on.
- **Clerk dashboard settings the form relies on** (none changed by #379;
  each is handled if it is off, and listed here so a change is checked
  against the form first):
  - **Email address as the identifier, with password** as a first factor:
    the first step. Username or phone sign-in has no field.
  - **Email verification code** as a first factor: "Email me a sign-in code
    instead". Off, the form says the account cannot have one.
  - **Password reset by email code**: "Forgot password?". Off, the form says
    the password cannot be reset by email.
  - **Google** as a social connection: "Continue with Google". Off, Clerk's
    refusal shows above the button.
  - **GitHub** as a social connection, only where `CLERK_GITHUB_ENABLED` is
    `true` ("GitHub" below). The flag and the connection go on together.
  - **No session tasks**: required MFA (`setup-mfa`), required
    organization membership (`choose-organization`), or a forced password
    reset (`reset-password`). Each needs its step built first (Clerk ships
    `<TaskSetupMFA>`, `<TaskChooseOrganization>` and `<TaskResetPassword>`,
    with `taskUrls` on `ClerkProvider`); until then the form says it cannot
    finish (above).
  - **Device Trust by email code** (Clerk's default while email is on): the
    new-device step. By text message only, it is a step the form lacks.
  - **No MFA, and no second factor other than email.** Switching one on
    needs its step built first (above).
  - **Password minimum 15**: the hint (`PASSWORD_MIN_LENGTH`, above).
  - `NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in` keeps Clerk's own redirects to
    sign-in on this page.
- **Errors.** Clerk's field errors show under their fields (`identifier`
  under the email, `password`, `code`); the rest above the submit button.
  Clerk's wording is shown as it comes, including "Couldn't find your
  account", which the prebuilt form showed too.
- **Proven where.** `SignInForm.test.tsx` pins which Clerk call each control
  makes and which step follows, for every path above, with no account made
  and no email sent; `SignInFormView` stories run each state in a browser
  with the accessibility check; `SsoCallback.test.tsx` and the sign-in
  `page.test.tsx` pin the callback and the server redirect. **Not proven by
  any test:** a real sign-in against Clerk, a real code, the trip to Google.
  **Live staging hand-run, 2026-11-23–24.** On deployment
  `dpl_6dZTqjYL1mAPecsa3Yd6XR1pEnFa` at `f4ae457e`, password sign-in,
  email-code sign-in, password reset and the signed-in redirect passed.
  A password sign-in in a distinct Clerk client returned
  `needs_client_trust`. Clerk emailed a code, accepted it, established a
  session, and let the reader open Account Security. The ordinary Google
  callback passed in Brandon's mobile hand-run without a second challenge.
  Device Trust after Google, Google's transfer to sign-up for a new
  address, and delivery of the Device Trust code to Brandon's first test
  address remain unexercised or unverified.

### GitHub (#431)

"Continue with GitHub" sits under "Continue with Google" on both forms. It is
the Google path with GitHub's strategy (`oauth_github`): the same buttons
(`SocialButtons` in `AuthFormParts`), the same callback pages and the same
`SsoCallback`, so everything said above about Google holds for GitHub unless
this section says otherwise. The connections on offer are
`enabledSocialProviders()` (`src/lib/auth/socialProviders.ts`).

- **Off unless switched on.** The pages read `CLERK_GITHUB_ENABLED` on the
  server, per request, and pass the list to the form: Google always, GitHub
  only for the exact value `true`. Clerk's hooks expose no instance settings,
  so the form cannot ask Clerk whether the connection is on, and a button for
  a connection that is off would only show Clerk's refusal. Unset, the forms
  are as before #431, copy included. Changing the flag needs the variable
  redeployed, not a rebuild.
- **Initiation.** Sign-up: `signUp.sso({ strategy: 'oauth_github',
redirectCallbackUrl: '/sign-up/sso-callback?redirect_url=…', redirectUrl,
unsafeMetadata: { mailingListOptIn } })`, the box read at the click as for
  Google. Sign-in: `signIn.sso({ strategy: 'oauth_github', … })` with
  `/sign-in/sso-callback` and no metadata. `redirect_url` is checked by
  `safeRedirectPath` before it is sent and again on the callback page.
- **Retained attempts.** Sign-in drops any attempt already in the browser
  before a social start, whichever way it began (a refused emailed code, an
  abandoned trip to Google or to GitHub), and starts on Clerk's replacement
  resource, so a stale hand-off is never reused (clerk-js reuses an attempt
  that exists; its current source also starts fresh when the attempt holds a
  pending redirect [source: clerk-js `SignIn.ts` `sso()`, main, read
  2026-11-24], and the form does not depend on that). Sign-up keeps Google's
  rule: a social start on an existing attempt is sent as an update to it, the
  latest box included, and an update Clerk refuses discards the attempt so
  the next choice is a new one. Switching from an abandoned Google trip to
  GitHub on the same sign-up attempt is that update; it is not observed
  against a live instance.
- **A cancelled or failed GitHub attempt.** A refusal (the connection off,
  the bot check) unlocks the form with Clerk's message; on sign-in, Clerk
  answering with no URL to GitHub unlocks it and logs `[sign-in] GitHub did
not start`. Cancelling on GitHub's page brings the visitor back to the
  callback page, where Clerk's handler sends them to the form, or to the
  ten-second "taking longer than expected" links; the next choice on sign-in
  is a new attempt (above). Password, code, reset and Google are untouched by
  it.
- **Consent.** Only `/sign-up` carries the opt-in, on the GitHub request as on
  Google's. A GitHub sign-in on `/sign-in` for an account that does not exist
  is made a sign-up by Clerk's callback handler with no `unsafeMetadata`, so
  it never joins the list (#362, fail-closed).
- **Back from GitHub unfinished.** A GitHub sign-up that returns verified with
  a field the form lacks is discarded as Google's is, and the message names
  GitHub ("with GitHub here… sign up with your email and a password"), read
  from `externalAccount.strategy`. Device Trust after GitHub goes to
  `/sign-in` as after Google (`SsoCallback` already accepts any `oauth_`
  strategy).
- **Messages that name the ways in** ("Email me a sign-in code" and "Forgot
  password?" for an account without them; an email sign-up the form cannot
  finish) name "Google or GitHub" when GitHub is on.
- **Account linking is Clerk's.** A GitHub account whose verified email
  already has an account (made by password or Google) is linked or refused by
  Clerk's instance settings, inside `<HandleSSOCallback />`; the form adds no
  rule of its own. Not observed live.
- **Proven where.** `SignInForm.test.tsx` and `SignUpForm.test.tsx` ("GitHub
  (#431)") pin each GitHub call's arguments, the lock, the refusal, the reset
  before a sign-in start, the opt-in on sign-up and none on sign-in, and the
  unfinished message; `SignUpFormView.test.tsx`, the `Auth/SignInForm` and
  `Auth/SignUpForm` "WithGitHub" stories (both themes, 375px) the button's
  place after the opt-in; `SsoCallback.test.tsx` Device Trust after GitHub;
  both `page.test.tsx` files the flag; `socialProviders.test.ts` its values.
  `e2e/sign-in.spec.ts` and `e2e/sign-up-opt-in.spec.ts` intercept the
  request the real clerk-js sends for GitHub (CI sets
  `CLERK_GITHUB_ENABLED=true` on the e2e step; a run without it fails in CI
  and skips locally). **Not proven by any test:** the round trip to GitHub
  and back, a new reader's sign-up, a returning reader's sign-in, the opt-in
  surviving the trip to a real `user.created`, cancelling on GitHub's page,
  and account linking. These are the staging hand-run below.

#### Turning GitHub on (Brandon)

Nothing in the repository switches the connection on; each environment is
two settings, the Clerk connection first, then the flag.

1. **Staging / development instance.** Clerk Dashboard → the development
   instance → **SSO connections** → **Add connection** → **For all users** →
   **GitHub**. A development instance uses Clerk's shared OAuth credentials
   and needs no GitHub app [source: Clerk docs, GitHub social connection
   guide, read 2026-11-24]. Then set `CLERK_GITHUB_ENABLED=true` on the
   environment that uses that instance and redeploy.
2. **Staging hand-run, recorded here before production.** On that
   environment, with a **fresh GitHub identity for each new-account case**
   (a GitHub account with no account on the instance; reusing one turns the
   next case into a returning sign-in, which proves no consent):
   - sign up with the box ticked: the user's `unsafe_metadata` has
     `mailingListOptIn: true`, and `user.created` captures them;
   - sign up with the box unticked, a second identity: no contact;
   - start on `/sign-in` with a third identity: made a sign-up, no opt-in,
     no contact;
   - sign in with the first identity from a gated article: lands back on the
     article;
   - account linking: GitHub with an identity whose verified email already
     has a password or Google account on the instance; record what Clerk
     does (links, or refuses with which message);
   - cancel on GitHub's page: the form is usable, and Google and password
     still sign in.

   **2026-11-24 staging hand-run.** On deployment
   `dpl_2ESqH8oVBEHUDcCm6kq2PkJ8Azbq` at `0b10ac86`, Brandon saw
   **Continue with GitHub** on both forms, completed GitHub sign-in, and
   returned to the staging home page with an active Clerk session. The
   gated-article redirect, confirmation that the original Clerk user ID
   was retained with GitHub connected, and the remaining sign-up, consent,
   transfer and cancellation cases are pending.

3. **Production.** In the production instance, add GitHub the same way with
   **Enable for sign-up and sign-in** and **Use custom credentials** on and
   **App type: GitHub OAuth App**, and copy the **Authorization Callback
   URL** Clerk shows. Register an OAuth app at
   `github.com/settings/applications/new` (Homepage URL
   `https://brandonperfetti.com`; the callback URL is Clerk's), generate a
   client secret, and paste the **Client ID** and **Client Secret** back into
   Clerk [source: the same guide; it names no Homepage URL, so that one is
   the site's]. A GitHub _App_ instead also needs **Account permissions →
   Email addresses: Read-only**, or members with a private email cannot sign
   in [source: same]. Then set `CLERK_GITHUB_ENABLED=true` on Vercel
   Production and redeploy. The client secret stays in Clerk; the
   repository and Vercel never hold it. A failed sign-in shows in Clerk's
   Application Logs as `oauth_callback.failed` [source: same].
4. **Production round trip**, once on: one sign-in with GitHub, recorded here
   with its date. **Pending** until the connection is enabled.

To turn it off, unset the flag and redeploy first, so the serving
deployment no longer offers the button (Vercel applies an edited variable on
the next deployment); only then switch the Clerk connection off. Done the
other way round, readers are sent to a connection that refuses them.

## Contact hygiene: the Clerk↔Resend mapping (#86)

`POST /api/clerk/webhook` handles three events. Keeping a deleted user's
contact out of the audience, and following a primary-email change into it,
both need something neither event payload carries: a stable link from a Clerk
user to a Resend contact.

**Why a mapping is required rather than convenient.** Two measured facts:

- `user.deleted` carries only `{ deleted, id, object }` — there is **no email
  address in it**, so the contact cannot be looked up after the fact.
- A Resend contact has no external key, and its email is the URL selector.
  `contacts.update` PATCHes `/contacts/:emailOrId` with a body of only
  `unsubscribed`, `first_name`, `last_name` and `properties` (measured against
  the pinned `resend@6.18.1` dist), so **a contact's email cannot be renamed**.

So the link is stored before it is needed. It is stored **twice**, because one
of the two stores cannot serve the delete:

- **`external_id` on the Clerk user** — written at `user.created` via the
  Backend API (`clerkClient().users.updateUser`). This is the mapping for the
  _live_ user: visible in the Clerk dashboard, and what the backfill and
  `user.updated` read.
- **A Redis mirror** (`src/lib/email/resendContactMirror.ts`) — Upstash, keyed
  `clerk:resend-contact:<clerkUserId>`, no TTL. **This is the delete path's
  source of truth.**

**Why the mirror is not redundant.** The first cut of this work stored only
`external_id` and then read it back off the `user.deleted` payload. That
payload is `{ deleted, id, object }` and the Clerk user it hung on is already
gone, so the read was a guaranteed miss: every real delete delivery no-oped and
the contact survived — the exact hygiene gap this section exists to close. (The
unit test passed only because it fabricated `external_id` onto the delete
event.) The mirror outlives the Clerk user and is keyed by `data.id`, the one
field the delete payload does carry.

| Event          | Behavior                                                                                                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user.created` | Only for a sign-up that opted in (#362): `captureContact`, then write the contact id to `external_id` **and** the mirror. The `external_id` write is skipped when one is already set; the mirror write is not (it reconciles, opt-in or not). No opt-in and no mapping → 2xx no-op. |
| `user.deleted` | Resolve the contact from the **mirror** by `data.id`, remove it, then drop the mirror key. Payload `external_id` is a documented fallback. Unresolvable → 2xx no-op, distinct log.                                                                                                  |
| `user.updated` | If the primary email changed, create the new contact, then remove the old, then write the new id back to `external_id` **and** the mirror.                                                                                                                                          |

Every mapping write is best-effort: a failure logs and still acks, because
Clerk redelivers every non-2xx and a redelivery would re-run `captureContact`
against a contact that already exists.

**Mirror degradation modes**, all of which are 2xx no-ops rather than failures:

| State                                        | Delete path behavior                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| Upstash env unset (local dev)                | Logs `unavailable` and no-ops; production also logs once at module warm-up. |
| Key missing (pre-mirror user, test delivery) | Logs `miss` and no-ops — the pre-#86 behavior, reached honestly.            |
| Redis unreachable or erroring                | Logs `error` and no-ops.                                                    |
| Keyspace lost entirely                       | Deletes stop cleaning up, loudly; re-runnable via the backfill.             |

`miss` and `unavailable` are deliberately distinguishable in the logs: the
first is an unmapped user, the second means deletes are silently leaving
contacts in the audience. The mirror key is dropped **only after** Resend
confirms the removal — the Clerk user is gone by then, so that key is the only
remaining record of which contact a retry would target.

Primary email is always resolved via `primary_email_address_id`, never
`email_addresses[0]`. The two coincide at sign-up but diverge on exactly the
multi-address accounts `user.updated` exists to follow.

**Delete, not suppress.** A Resend _suppression_ blocks all mail to an address
— including transactional mail such as a password reset. That makes it the
wrong tool for "this account is gone": if the person signs up again they are
silently unreachable. Audience removal is marketing-scoped and reversible, so
`user.deleted` deletes the contact. Suppression is not used anywhere in this
codebase.

**Ordering on an email change is the safety argument.** Because the SDK cannot
rename a contact, the change is create-new-then-remove-old, in that order. If
the create fails, the old contact is still in the audience and `external_id`
still points at it — the run is a no-op rather than a data loss. Redelivery is
safe: the second delivery reads the already-updated contact, sees the addresses
match, and stops before touching anything.

### Backfill

`scripts/backfill-clerk-resend-mapping.ts` repairs the mapping the webhook
writes at sign-up. An opted-in user with no `external_id` is matched to the
existing Resend contact at their primary email. It writes **both** stores:
`external_id` for newly-matched users, and a mirror key for every user with a
known contact id — including users who are _already_ mapped, who by
definition have an `external_id` and no mirror. Mirroring them is safe where
rewriting their `external_id` would not be: it only restates a link Clerk
already asserts.

```bash
payload run scripts/backfill-clerk-resend-mapping.ts              # dry run
payload run scripts/backfill-clerk-resend-mapping.ts -- --apply   # write
```

The `--` in the second form is load-bearing — a bare `--apply` never reaches the
script; the script's docblock explains why.

**Dry run by default** — it prints a per-user plan and writes nothing without
`--apply`. It has no destructive mode: it never deletes a contact, never clears
an `external_id`, and never overwrites a mapping the webhook already made.

**It maps opted-in accounts only** (Brandon, 2026-11-18, #374): an unmapped
account is matched only when its `unsafeMetadata.mailingListOptIn` is `true`,
the same fail-closed rule the webhook applies at `user.created`. Any other
unmapped account — the box left unticked, or no field at all because it never
saw the box — is reported `not-opted-in` before any matching, and a Resend
contact at its address is left as it is: still on the list, with no account
owning it, so that account's deletion or email change never touches it. An
_already-mapped_ account is not re-checked; its link predates the question and
its mirror is still rewritten.

The rules (`scripts/lib/clerk-resend-mapping.mjs`) skip rather than guess
whenever a user has no primary email, no matching contact, an address two
contacts share, or a contact another Clerk user already claims — that last one because
two users pointed at one contact means the first `user.deleted` removes
somebody else's contact. Re-running is safe; a mapped user is `already-mapped`
next time — and still has their mirror key rewritten, which is what makes a
second run useful after the mirror shipped. Needs `CLERK_SECRET_KEY` and
`RESEND_API_KEY`, plus `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`
for the mirror half (without them the run still does every `external_id` write
and reports the skipped mirror writes).

**The read is scoped to the app's own segment.** When
`RESEND_CONTACT_SEGMENT_ID` is set — the same env `captureContact` creates
contacts under — the backfill passes it to `contacts.list`, so the candidate
pool is only contacts this app created. An account-wide read could otherwise
match a Clerk user to a contact from an import or another product sharing the
Resend account, and that match does not stay a reporting mistake: it is written
to `external_id` and the mirror, and `user.deleted` resolves through the mirror
and **deletes** what it finds. With the env unset the app creates unsegmented
contacts, so there is no segment to filter by and the read stays account-wide —
the same optionality `captureContact` has. The `user.updated` and `user.deleted`
lookups need no equivalent: they address one contact directly by id or address
via `contacts.get`, never a list.

### Operational order (Brandon, Clerk dashboard)

The production endpoint must be subscribed to `user.deleted` / `user.updated`
**only after this ships** — subscribing first means deliveries against a
handler that ignores them. Dev is already subscribed and no-ops harmlessly.

1. Deploy the webhook change.
2. Run the backfill dry run, read the plan, then re-run with `--apply`.
3. In the Clerk dashboard, add `user.deleted` and `user.updated` to the
   **production** endpoint's subscribed events.
4. Send a dashboard test delivery for each and confirm the log lines.

Note for step 4: a dashboard test delivery names a user id that was never
mirrored, so the expected result is the distinct `mirror: miss` no-op log line,
not a Resend call. A `mirror: unavailable` line instead means Upstash is not
configured for that environment — fix that before trusting the delete path.
