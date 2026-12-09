import type { FieldHook } from 'payload'

import { findLastPublishedSlug, findPublishedSlug } from './findPublishedSlug'
import { isSlugFrozenCollection, isSlugRoutedCollection } from './slugPaths'

/**
 * `beforeValidate` field hook that freezes a published document's slug: once a
 * document has a live URL, the slug can only change when the editor has
 * explicitly unlocked it (`slugLock: false`).
 *
 * @remarks **Why a server hook (#120).** The reported bug is a client-side
 * autofill: `SlugComponent` re-derives the slug from the title on every
 * keystroke while `slugLock` is truthy, so an innocent title edit on a
 * published post silently moved `/articles/<old>` and 404'd every inbound
 * link. Fixing only the admin component would leave the URL contract enforced
 * by a convenience layer — the repo's standing rule is the opposite (see
 * `AGENTS.md`: gating is server-side, UI is never the
 * enforcement point). This hook is that enforcement point, so a REST `PATCH`,
 * an MCP `updatePosts` call, and the admin form are all held to the same rule.
 *
 * **Why no data migration.** `slugLock` is stored `true` on every migrated and
 * seeded document (`scripts/migrate-notion-to-payload.ts`,
 * `seed-cms-from-notion.ts`, `seed-e2e.ts`). Rather than flipping those values,
 * the *meaning* of the stored `true` is narrowed: `slugLock: true` now reads
 * "I do not hand-edit this slug", which resolves to *derived from the title
 * by the admin form* before first publish (a REST or MCP write that omits
 * `slug` keeps the stored one, #250) and *frozen at the published value*
 * afterwards. Every
 * existing published document is therefore frozen by rule on day one, with no
 * migration and no schema change.
 *
 * **Scope.** Only drafts-enabled collections are considered, because "has been
 * published" is the whole premise. Posts and Pages are the slug-routed
 * collections (`slugPaths.ts`); Projects are frozen ahead of their route
 * (`SLUG_FROZEN_UNROUTED_COLLECTIONS`, #581). Categories/Tags/Authors keep
 * today's derive-from-title behaviour untouched.
 *
 * **Cost.** The common paths cost nothing: an unchanged slug and an
 * `originalDoc` that is already the published row both return without a query.
 * The extra `find` runs only when a locked, existing, drafts-enabled document's
 * slug is actually moving — and it is a single indexed, `depth: 0`,
 * `select: { slug: true }` lookup on the same request transaction.
 */
export const enforceSlugFreeze =
  (): FieldHook =>
  async ({
    collection,
    data,
    operation,
    originalDoc,
    req,
    siblingData,
    value,
  }) => {
    // A brand-new document has no public URL to protect.
    if (operation !== 'update') return value
    // No drafts => no publish concept => nothing this hook can reason about.
    if (!collection?.versions?.drafts) return value
    // No public URL behind the slug => nothing to freeze. `slugPaths.ts` is the
    // single place that decides this, so adding a slug-routed collection there
    // extends the freeze to it automatically; Projects are frozen ahead of
    // their route (#581).
    if (!isSlugFrozenCollection(collection.slug)) return value

    // An explicit unlock is the ONE way a published URL is allowed to move.
    // Falling back to the stored value matters: while the stored `slugLock`
    // is `true`, a REST/MCP payload that sends a new `slug` but omits
    // `slugLock` must still be frozen, not treated as an unlock by omission.
    // A stored `false` is a standing unlock: the same write then keeps its
    // new slug (#250).
    const lock =
      siblingData?.slugLock ?? data?.slugLock ?? originalDoc?.slugLock
    if (lock === false) return value

    const stored = originalDoc?.slug
    if (typeof stored !== 'string' || stored.length === 0) return value
    if (value === stored) return value

    // Fast path: `originalDoc` is already the published row, so it *is* the
    // live URL — no lookup needed. This covers the exact admin path #120
    // measured (edit the title of a published post, save).
    if (originalDoc?._status === 'published') return stored

    // `originalDoc` is a draft. It may still be the draft of a document with a
    // live published version (autosave), so ask the database before allowing
    // the move. A never-published draft falls through and keeps the slug this
    // write resolved: the admin form re-derives it from the title
    // (`SlugComponent`), while a REST/MCP write that omits `slug` keeps the
    // stored one, because Payload seeds an absent field from the stored
    // document before this hook runs. Either is the useful pre-publish
    // behaviour.
    const id = originalDoc?.id
    if (id === undefined || id === null) return value

    const publishedSlug = await findPublishedSlug(req, collection.slug, id)
    if (publishedSlug) return publishedSlug
    // A collection frozen ahead of its route (Projects, #581) has no redirect
    // to cover a move, so after a full unpublish a locked slug holds at its
    // last published value rather than following the title.
    if (isSlugRoutedCollection(collection.slug)) return value
    return (await findLastPublishedSlug(req, collection.slug, id)) ?? value
  }
