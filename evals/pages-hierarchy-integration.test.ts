// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { transactionDb } from '../src/access/transactionDb'
import { ensureArticlesAnchor } from './fixtures/articles-anchor'
import {
  createFixturePage,
  createFixturePost,
} from './fixtures/payload-fixtures'

/**
 * Pages hierarchy against a REAL Payload instance on REAL Postgres (#148).
 *
 * @remarks **Why this tier and not a unit test.** `docs/TESTING.md` §"Payload
 * pipeline integration" states the rule this file exists to honour — mock
 * `payload.find` at your peril — and #120 is the precedent: its hooks shipped
 * broken twice behind green mocked tests, because the defect was in Payload's
 * own plumbing rather than the hooks' branching.
 *
 * `pageHierarchy.ts` sits in exactly that hazard class. Three of its properties
 * cannot be observed by a mocked `find`:
 *
 * 1. **Nested Local API reads forwarding `req`.** `readHierarchyRow` and the
 *    collision checks call `payload.findByID`/`payload.find` with the in-flight
 *    `req` so they join the caller's transaction. A mock neither opens a
 *    transaction nor performs the `createLocalReq` `req.context` swap that
 *    `capturePublishedSlug`'s docblock records as having silently broken the
 *    first cut of that hook.
 * 2. **`beforeValidate` → `beforeChange` ordering.** The guard must run, and
 *    reject, before `computePagePath` ever stores a path. Only the real
 *    operation pipeline runs them in that order.
 * 3. **`originalDoc` under autosave.** Pages autosave at a 100ms interval, so
 *    on the real editorial path `originalDoc` is the autosaved draft. The
 *    placement merge (`data.parent ?? originalDoc.parent`) has to be correct
 *    against whatever Payload actually hands it, not against a fixture.
 *
 * What is real here: Postgres, the migrated schema (including M1's unique index
 * on `pages.path`), the whole Payload create/update operation, the
 * versions/drafts machinery, and both hierarchy hooks.
 *
 * **Why `next/cache` is stubbed.** Identical to
 * `slug-redirect-integration.test.ts`: `revalidatePage` runs FIRST in the
 * collection's `afterChange` array and calls `revalidatePath`, which throws
 * outside a Next request scope and would roll back the page itself long before
 * anything this file asserts could be observed.
 *
 * Runs in the `e2e` job, the only one with `pgvector/pgvector:pg16` and a real
 * `pnpm migrate`. Every row this file creates is marked and removed in
 * `afterAll`, with one exception: the `/articles` anchor, which
 * `ensureArticlesAnchor` finds-or-creates, carries no `MARKER`, and is never
 * deleted — see `evals/fixtures/articles-anchor.ts`.
 */

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
  cacheTag: vi.fn(),
  cacheLife: vi.fn(),
}))

const connectionString = process.env.DATABASE_URI

/** Marks every document this file writes, for exact cleanup. */
const MARKER = 'zz-pages-hierarchy-integration'

/** A minimal valid `layout` — the field is `required`, so `[]` is rejected. */
const layout = [{ blockType: 'spacer', size: 'md' }]

/** A minimal valid Lexical body, for the one Post this file creates. */
const lexical = (text: string) => ({
  root: {
    type: 'root',
    format: '' as const,
    indent: 0,
    version: 1,
    direction: 'ltr' as const,
    children: [
      {
        type: 'paragraph',
        format: '' as const,
        indent: 0,
        version: 1,
        direction: 'ltr' as const,
        children: [
          {
            type: 'text',
            text,
            format: 0,
            style: '',
            mode: 'normal',
            detail: 0,
            version: 1,
          },
        ],
      },
    ],
  },
})

describe('pages hierarchy integration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(
      connectionString,
      'the e2e job must set DATABASE_URI, or this tier silently skips',
    ).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'Pages parent + computed path (real Payload, real Postgres)',
  () => {
    let payload: Awaited<ReturnType<typeof import('payload').getPayload>>

    const cleanup = async () => {
      if (!payload) return
      // Rows `createPathRedirect` wrote for the moves these cases make (#150).
      await payload.delete({
        collection: 'redirects',
        where: { from: { like: `%${MARKER}%` } },
        overrideAccess: true,
      })
      await payload.delete({
        collection: 'pages',
        where: { slug: { like: `%${MARKER}%` } },
        overrideAccess: true,
      })
      await payload.delete({
        collection: 'posts',
        where: { slug: { like: `%${MARKER}%` } },
        overrideAccess: true,
      })
    }

    /** Create a published page, letting the hooks compute its path. */
    const mkPage = async (slug: string, parent?: number | string) =>
      createFixturePage(payload, {
        data: {
          title: slug,
          layout,
          _status: 'published',
          slug,
          ...(parent === undefined ? {} : { parent }),
        },
      })

    /**
     * Create a DRAFT page, letting the hooks compute its path.
     *
     * @remarks Needed since #180: a published page under an unpublished parent
     * is now refused at publish, so any subtree whose top is a draft has to be
     * drafted all the way down.
     */
    const mkDraftPage = async (slug: string, parent?: number | string) =>
      createFixturePage(payload, {
        data: {
          title: slug,
          layout,
          _status: 'draft',
          slug,
          ...(parent === undefined ? {} : { parent }),
        },
      })

    /** The per-field messages a rejected write carried, if it was a `ValidationError`. */
    const fieldErrors = async (run: Promise<unknown>) => {
      const error = (await run.catch((thrown: unknown) => thrown)) as {
        data?: { errors?: Array<{ message?: string; path?: string }> }
      }
      return error.data?.errors ?? []
    }

    beforeAll(async () => {
      const { getPayload } = await import('payload')
      const { default: config } = await import('../src/payload.config')
      payload = await getPayload({ config })
      await cleanup()
    }, 120_000)

    afterAll(cleanup)

    it('computes root → child → grandchild paths through the real pipeline', async () => {
      const root = await mkPage(`${MARKER}-root`)
      expect(root.path).toBe(`${MARKER}-root`)

      const child = await mkPage(`${MARKER}-child`, root.id)
      expect(child.path).toBe(`${MARKER}-root/${MARKER}-child`)

      const grandchild = await mkPage(`${MARKER}-grand`, child.id)
      expect(grandchild.path).toBe(
        `${MARKER}-root/${MARKER}-child/${MARKER}-grand`,
      )

      // And the stored row agrees with what `create` returned — the path is
      // persisted by `beforeChange`, not merely decorated onto the response.
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { path: { equals: grandchild.path as string } },
      })
      expect(docs).toHaveLength(1)
      expect(docs[0].id).toBe(grandchild.id)
    })

    it('rejects a 4-deep path at the depth cap (D3)', async () => {
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-grand` } },
      })
      const grandchild = docs[0]
      expect(grandchild).toBeTruthy()

      await expect(mkPage(`${MARKER}-too-deep`, grandchild.id)).rejects.toThrow(
        /3 levels deep/i,
      )

      // The guard ran in `beforeValidate`, so nothing was written.
      const after = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-too-deep` } },
      })
      expect(after.docs).toHaveLength(0)
    })

    it('rejects a cycle — reparenting an ancestor under its own descendant', async () => {
      const all = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { like: `%${MARKER}%` } },
      })
      const root = all.docs.find((d) => d.slug === `${MARKER}-root`)!
      const grandchild = all.docs.find((d) => d.slug === `${MARKER}-grand`)!

      await expect(
        payload.update({
          collection: 'pages',
          id: root.id,
          overrideAccess: true,
          data: { parent: grandchild.id },
        }),
      ).rejects.toThrow(/loop/i)

      await expect(
        payload.update({
          collection: 'pages',
          id: root.id,
          overrideAccess: true,
          data: { parent: root.id },
        }),
      ).rejects.toThrow(/its own parent/i)

      // The ancestor walk that proved this used nested Local API reads on the
      // caller's `req`; the root's own placement is untouched.
      const reread = await payload.findByID({
        collection: 'pages',
        id: root.id,
        overrideAccess: true,
      })
      expect(reread.parent).toBeFalsy()
      expect(reread.path).toBe(`${MARKER}-root`)
    })

    it('rejects a duplicate path — the unique index and the readable guard agree', async () => {
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-root` } },
      })
      const root = docs[0]

      // Same slug under the same parent computes the same path.
      await expect(mkPage(`${MARKER}-child`, root.id)).rejects.toThrow(
        /already serves/i,
      )
    })

    it('recomputes a leaf’s own path when it is renamed', async () => {
      // A DRAFT leaf, deliberately: the case below covers the published
      // rename and the path-keyed redirect row it now writes (#150). Keeping
      // this one on a draft isolates the recomputation it is actually about
      // from the redirect machinery entirely.
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-child` } },
      })
      const child = docs[0]

      const leaf = await createFixturePage(payload, {
        data: {
          title: `${MARKER}-leaf`,
          layout,
          _status: 'draft',
          slug: `${MARKER}-leaf`,
          parent: child.id,
        },
      })

      const renamed = await payload.update({
        collection: 'pages',
        id: leaf.id,
        overrideAccess: true,
        draft: true,
        data: { slug: `${MARKER}-leaf-renamed`, slugLock: false },
      })

      expect(renamed.path).toBe(
        `${MARKER}-root/${MARKER}-child/${MARKER}-leaf-renamed`,
      )

      const reread = await payload.findByID({
        collection: 'pages',
        draft: true,
        id: leaf.id,
        overrideAccess: true,
      })
      expect(reread.path).toBe(
        `${MARKER}-root/${MARKER}-child/${MARKER}-leaf-renamed`,
      )
    })

    it('renames a nested, PUBLISHED page and keys the redirect on its real path (#150)', async () => {
      // This case used to assert a 400 from `refuseNestedSlugRename`, the
      // stop-gap that stood in for path-aware redirects. #150 deletes the
      // guard, so the same write must now SUCCEED and leave the URL that
      // actually moved — `/…-root/…-child/…-grand`, never the bare `/…-grand`
      // the slug-keyed writer described — pointing at the document.
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-grand` } },
      })
      const grandchild = docs[0]
      expect(grandchild._status).toBe('published')
      const oldPath = `/${MARKER}-root/${MARKER}-child/${MARKER}-grand`

      const renamed = await payload.update({
        collection: 'pages',
        id: grandchild.id,
        overrideAccess: true,
        data: { slug: `${MARKER}-grand-renamed`, slugLock: false },
      })
      expect(renamed.path).toBe(
        `${MARKER}-root/${MARKER}-child/${MARKER}-grand-renamed`,
      )

      const rows = await payload.find({
        collection: 'redirects',
        depth: 0,
        overrideAccess: true,
        pagination: false,
        where: { from: { equals: oldPath } },
      })
      expect(rows.totalDocs).toBe(1)
      expect(rows.docs[0].to?.reference).toMatchObject({
        relationTo: 'pages',
        value: grandchild.id,
      })
      expect(rows.docs[0].type).toBe('301')

      // Rename it back so the cases after this one still find `…-grand`.
      await payload.update({
        collection: 'pages',
        id: grandchild.id,
        overrideAccess: true,
        data: { slug: `${MARKER}-grand`, slugLock: false },
      })
    })

    it('a title-only PATCH with the unlock cannot derive a new slug behind the guard', async () => {
      // The bypass a review proposed: `{ title, slugLock: false }` with NO
      // `slug` key, on the theory that a guard comparing `data.slug` to
      // `originalDoc.slug` sees nothing to refuse while `formatSlugHook`
      // derives a new slug from the title behind its back.
      //
      // It cannot happen, and only the real pipeline proves why — two facts
      // no fixture carries:
      //
      // 1. When `slug` is absent from the payload, Payload seeds the field
      //    hook's `value` from the STORED document
      //    (`fields/hooks/beforeValidate/getFallbackValue.ts`), so
      //    `formatSlugHook` takes its first branch and returns the stored slug.
      //    Its derive-from-title fallback is unreachable on an update whose
      //    stored slug is non-empty.
      // 2. Payload runs FIELD `beforeValidate` before COLLECTION
      //    `beforeValidate` (`collections/operations/utilities/update.ts`),
      //    and the field hooks write back into the same `data` object. So the
      //    guard is handed the slug the field chain already resolved — it is
      //    guarding the EFFECTIVE slug, not a raw payload key.
      //
      // Keep this case: it is the regression pin for both facts. If a Payload
      // upgrade ever reverses the order or drops the fallback, this goes red
      // here rather than silently in production.
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-grand` } },
      })
      const grandchild = docs[0]
      expect(grandchild._status).toBe('published')

      const patched = await payload.update({
        collection: 'pages',
        id: grandchild.id,
        overrideAccess: true,
        data: { title: `${MARKER}-grand-bypass`, slugLock: false },
      })

      // The title moved; the URL did not.
      expect(patched.title).toBe(`${MARKER}-grand-bypass`)
      expect(patched.slug).toBe(`${MARKER}-grand`)
      expect(patched.path).toBe(
        `${MARKER}-root/${MARKER}-child/${MARKER}-grand`,
      )

      const reread = await payload.findByID({
        collection: 'pages',
        id: grandchild.id,
        overrideAccess: true,
      })
      expect(reread.slug).toBe(`${MARKER}-grand`)
      expect(reread.path).toBe(`${MARKER}-root/${MARKER}-child/${MARKER}-grand`)
    })

    it('an unlock-LESS API rename is reverted by the freeze, not refused by the guard', async () => {
      // The corrected half of the hook-order story. Because the field chain
      // runs first, `enforceSlugFreeze` has already put the slug back by the
      // time the guard looks — so `{ slug: 'new' }` without `slugLock: false`
      // is a silent no-op on the URL, NOT the 400 an earlier draft of this
      // hook's TSDoc claimed. Pinned here because the difference between
      // "loud" and "silent" is the whole subject of that paragraph.
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-grand` } },
      })
      const grandchild = docs[0]

      const patched = await payload.update({
        collection: 'pages',
        id: grandchild.id,
        overrideAccess: true,
        // `slugLock: true` is sent explicitly because the case above left the
        // stored value at `false`, and `enforceSlugFreeze` falls back to the
        // stored lock when the payload omits it.
        data: { slug: `${MARKER}-grand-renamed-2`, slugLock: true },
      })
      expect(patched.slug).toBe(`${MARKER}-grand`)
      expect(patched.path).toBe(
        `${MARKER}-root/${MARKER}-child/${MARKER}-grand`,
      )
    })

    it('still allows a TOP-LEVEL published rename — #120 unchanged', async () => {
      const top = await mkPage(`${MARKER}-top`)
      expect(top.path).toBe(`${MARKER}-top`)

      const renamed = await payload.update({
        collection: 'pages',
        id: top.id,
        overrideAccess: true,
        data: { slug: `${MARKER}-top-renamed`, slugLock: false },
      })
      expect(renamed.path).toBe(`${MARKER}-top-renamed`)
    })

    it('keeps the stored placement when a PATCH sends only a title', async () => {
      // The `originalDoc` merge, exercised against what Payload really hands
      // the hook rather than a fixture.
      const { docs } = await payload.find({
        collection: 'pages',
        overrideAccess: true,
        pagination: false,
        where: { slug: { equals: `${MARKER}-child` } },
      })
      const child = docs[0]

      const patched = await payload.update({
        collection: 'pages',
        id: child.id,
        overrideAccess: true,
        data: { title: 'Retitled, not moved' },
      })

      expect(patched.path).toBe(`${MARKER}-root/${MARKER}-child`)
    })

    it('rejects a page whose path collides with a Post’s /articles URL', async () => {
      // The anchor comes from the tier-owned helper, not from whatever a
      // parallel worker happens to have created. It used to come from
      // `post-placement-integration.test.ts`'s in-flight fixture, and the
      // `if (…length === 0) return` below it meant this case asserted NOTHING
      // whenever that file was not running beside it — measured at `76d7115`
      // as vacuous on 3/3 file-isolated runs and live on 5/5 paired runs.
      // `ensureArticlesAnchor` cannot return null, so there is no skip branch
      // left to hide in.
      const anchorId = await ensureArticlesAnchor(payload)

      await createFixturePost(payload, {
        data: {
          title: 'Clash',
          slug: `${MARKER}-clash`,
          _status: 'published',
          content: lexical('body'),
        },
      })

      await expect(mkPage(`${MARKER}-clash`, anchorId)).rejects.toThrow(
        /already the article/i,
      )
    })

    /**
     * The subtree fan-out (#150 AC2), on the real pipeline.
     *
     * @remarks A unit test can pin the write COUNT and the flags; only this
     * tier can prove the recomposed paths actually land, because each
     * descendant write re-enters Payload's whole update operation — including
     * `computePagePath`/`computePostPath`, which recompose a child's path from
     * its PARENT's stored path and would quietly write the old prefix back if
     * the cascade wrote in the wrong order.
     *
     * Its own subtree, deliberately: the cases above assert on `…-root` and
     * would see a moved tree instead.
     *
     * **It also deletes its own rows before it returns.** This is the only
     * case in the tier that leaves a PLACED post (non-null `path`) behind, and
     * `post-placement-integration.test.ts` runs in a parallel worker against
     * the same database while it exists. Leaving the delete to `afterAll` made
     * that post visible to a sibling file for the whole run; the `finally`
     * narrows the window to this test's own body. `afterAll` still sweeps the
     * same rows, so a failure mid-body cannot leak them either.
     */
    it('moves a whole subtree when the section page is renamed (#150)', async () => {
      // Leaf-first (newest first). Postgres would accept either order — both
      // `parent` FKs are `ON DELETE set null` (`20260902_233433_pages_hierarchy`,
      // `20260903_163051_posts_placement`) and no `beforeDelete` hook exists —
      // so this is hygiene, not a constraint: unwinding in reverse creation
      // order means no surviving row is ever left pointing at a parent that
      // has just been deleted, not even for the span of this loop.
      const created: { collection: 'pages' | 'posts'; id: number | string }[] =
        []
      const track = <T extends { id: number | string }>(
        collection: 'pages' | 'posts',
        doc: T,
      ): T => {
        created.unshift({ collection, id: doc.id })
        return doc
      }

      try {
        const section = track('pages', await mkPage(`${MARKER}-mv`))
        const child = track(
          'pages',
          await mkPage(`${MARKER}-mv-child`, section.id),
        )
        expect(child.path).toBe(`${MARKER}-mv/${MARKER}-mv-child`)
        const leaf = track('pages', await mkPage(`${MARKER}-mv-leaf`, child.id))
        expect(leaf.path).toBe(
          `${MARKER}-mv/${MARKER}-mv-child/${MARKER}-mv-leaf`,
        )
        const placed = track(
          'posts',
          await createFixturePost(payload, {
            data: {
              title: `${MARKER}-mv-post`,
              slug: `${MARKER}-mv-post`,
              _status: 'published',
              content: lexical('body'),
              parent: section.id,
            },
          }),
        )
        expect(placed.path).toBe(`${MARKER}-mv/${MARKER}-mv-post`)

        await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          data: { slug: `${MARKER}-xp`, slugLock: false },
        })

        const pathOf = async (
          collection: 'pages' | 'posts',
          id: number | string,
        ) =>
          (await payload.findByID({ collection, id, overrideAccess: true }))
            .path

        // Every descendant moved, at every depth, in both collections. These
        // are the STORED values read back, and the cascade supplies no path at
        // all — `computePagePath`/`computePostPath` recompute each one from its
        // parent's stored path, so this is the assertion that the recomputation
        // (and the shallowest-first ordering it depends on) is what actually
        // lands.
        expect(await pathOf('pages', child.id)).toBe(
          `${MARKER}-xp/${MARKER}-mv-child`,
        )
        expect(await pathOf('pages', leaf.id)).toBe(
          `${MARKER}-xp/${MARKER}-mv-child/${MARKER}-mv-leaf`,
        )
        expect(await pathOf('posts', placed.id)).toBe(
          `${MARKER}-xp/${MARKER}-mv-post`,
        )

        // The moved page's OWN old URL gets a row (`createPathRedirect`).
        const own = await payload.find({
          collection: 'redirects',
          depth: 0,
          overrideAccess: true,
          pagination: false,
          where: { from: { equals: `/${MARKER}-mv` } },
        })
        expect(own.totalDocs).toBe(1)
        // D4: it is a PREFIX row, so it covers the whole subtree by itself.
        expect(own.docs[0].matchDescendants).toBe(true)

        // And no per-descendant rows: D4 says one prefix row per move, so the
        // cascade passes `disableSlugRedirect` on every descendant write.
        const perDescendant = await payload.find({
          collection: 'redirects',
          depth: 0,
          overrideAccess: true,
          pagination: false,
          where: { from: { equals: `/${MARKER}-mv/${MARKER}-mv-child` } },
        })
        expect(perDescendant.totalDocs).toBe(0)
      } finally {
        // `where`, not `id`: a by-id delete throws NotFound if the row never
        // got created (an assertion above failed first), which would replace
        // the real failure with a cleanup error.
        for (const row of created) {
          await payload.delete({
            collection: row.collection,
            where: { id: { equals: row.id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * A section rename made with `select` still moves the subtree (#582
     * review).
     *
     * @remarks Payload 3.94 projects the document before `afterChange`, so a
     * `payload.update({ select: { title: true } })` hands the redirect writer
     * and the cascade a page with no `path`. The redirect writer reads the
     * stored row then (`readServedDoc`); without the same read the cascade
     * would return early, leaving the prefix redirect pointing at a subtree
     * that never moved.
     */
    it('moves the subtree for a rename whose response is projected with select', async () => {
      const created: { id: number | string }[] = []
      try {
        const section = await mkPage(`${MARKER}-sel`)
        created.unshift(section)
        const child = await mkPage(`${MARKER}-sel-child`, section.id)
        created.unshift(child)

        await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          select: { title: true },
          data: { slug: `${MARKER}-sel2`, slugLock: false },
        })

        const moved = await payload.findByID({
          collection: 'pages',
          id: child.id,
          overrideAccess: true,
        })
        expect(moved.path).toBe(`${MARKER}-sel2/${MARKER}-sel-child`)
        const own = await payload.find({
          collection: 'redirects',
          depth: 0,
          overrideAccess: true,
          pagination: false,
          where: { from: { equals: `/${MARKER}-sel` } },
        })
        expect(own.totalDocs).toBe(1)
        expect(own.docs[0].matchDescendants).toBe(true)
      } finally {
        for (const row of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: row.id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * The cascade must also fire when the parent's move lands on its FIRST
     * publish (CodeRabbit on #179).
     *
     * @remarks A never-published parent has no `_status: 'published'` row, so
     * `findPublishedRow` answers `null` and the old capture returned before
     * stashing anything — which made `cascadePagePaths` return on `!oldPath`
     * and leave every descendant pointing at the pre-rename prefix until its
     * own next save. The prefix descendants were actually composed from is the
     * MAIN-TABLE row, published or not: a draft save never writes it
     * (`collections/operations/utilities/update.js:253`), so it still holds
     * the slug the children were built
     * under.
     *
     * Only this tier can show it. The stale prefix is not a decision the hook
     * makes — it is a row read back out of Postgres after a real publish, and
     * the draft save in the middle has to be Payload's own, so that "the main
     * table is untouched" is observed rather than assumed (it is asserted
     * below, before the publish).
     *
     * **No placed post here, and that is a finding rather than an omission.**
     * Posts' `parent` carries a `filterOptions` restricting it to pages whose
     * `_status` equals `published` (`src/collections/Posts/index.ts:395-398`),
     * which Payload enforces as a field validation on write, not merely as an
     * admin picker filter — creating a post under a never-published page fails
     * with a `ValidationError` naming Parent. So the post half of this case is
     * unreachable while the parent has never shipped. It becomes reachable
     * again after an UNPUBLISH (the main row's `_status` goes back to
     * `'draft'`, so `findPublishedRow` answers `null` while descendants
     * already exist), which is the same `null` branch this case pins.
     *
     * **The descendants are DRAFTS since #180, and what this case proves is
     * unchanged.** They used to be published, which is precisely the state
     * `refusePublishUnderUnpublishedParent` now refuses to create — a served
     * URL under an unserved prefix. Nothing here depended on their being
     * served: `cascadePagePaths` reads the subtree by stored `path`, not by
     * `_status`, and the recomposition it performs is the same either way. The
     * assertions below are on STORED paths, which is why they still hold. What
     * the change does remove is the reason the residual paragraph in
     * `docs/PAYLOAD.md` existed at all — the redirect-row hole only ever opened
     * for a *published* child, and there can no longer be one here.
     *
     * Same leaf-first `try/finally` as the #150 case above.
     */
    it.each(['first publish', 'draft main-row update'])(
      'cascades a never-published parent’s move on %s',
      async (moveOn) => {
        const created: {
          collection: 'pages' | 'posts'
          id: number | string
        }[] = []
        const track = <T extends { id: number | string }>(
          collection: 'pages' | 'posts',
          doc: T,
        ): T => {
          created.unshift({ collection, id: doc.id })
          return doc
        }

        try {
          // NEVER published: created straight as a draft, so no row ever matches
          // `_status: 'published'` for this id.
          const section = track(
            'pages',
            await createFixturePage(payload, {
              data: {
                title: `${MARKER}-np`,
                layout,
                _status: 'draft',
                slug: `${MARKER}-np`,
              },
            }),
          )
          expect(section.path).toBe(`${MARKER}-np`)

          // Descendants at two depths, so the shallowest-first recomposition is
          // exercised on this branch too. Drafts, because #180 refuses a
          // published child under an unpublished parent — see this case's
          // docblock for why that costs the case nothing.
          const child = track(
            'pages',
            await mkDraftPage(`${MARKER}-np-child`, section.id),
          )
          expect(child.path).toBe(`${MARKER}-np/${MARKER}-np-child`)
          const leaf = track(
            'pages',
            await mkDraftPage(`${MARKER}-np-leaf`, child.id),
          )
          expect(leaf.path).toBe(
            `${MARKER}-np/${MARKER}-np-child/${MARKER}-np-leaf`,
          )

          // The rename arrives as a DRAFT save, exactly as the admin sends it.
          await payload.update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            draft: true,
            data: { slug: `${MARKER}-np-renamed`, slugLock: false },
          })

          // MEASURED, not assumed: the draft save left the main table alone, so
          // the row still carries the prefix the descendants were composed from.
          const mainAfterDraft = await payload.findByID({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
          })
          expect(mainAfterDraft.path).toBe(`${MARKER}-np`)

          if (moveOn === 'draft main-row update') {
            // A regular Local API update persists the draft's path on the main
            // row, before any publish. The descendant main rows must follow it.
            const moved = await payload.update({
              collection: 'pages',
              id: section.id,
              overrideAccess: true,
              data: { slug: `${MARKER}-np-renamed`, slugLock: false },
            })
            expect(moved._status).toBe('draft')
            expect(moved.path).toBe(`${MARKER}-np-renamed`)
            for (const [id, path] of [
              [child.id, `${MARKER}-np-renamed/${MARKER}-np-child`],
              [
                leaf.id,
                `${MARKER}-np-renamed/${MARKER}-np-child/${MARKER}-np-leaf`,
              ],
            ] as const) {
              const persisted = await payload.findByID({
                collection: 'pages',
                id,
                overrideAccess: true,
                draft: false,
              })
              expect(persisted.path).toBe(path)
              expect(persisted._status).toBe('draft')
            }
          }

          // Publish the draft with the renamed path.
          const published = await payload.update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            data: { _status: 'published' },
          })
          expect(published.path).toBe(`${MARKER}-np-renamed`)

          const pathOf = async (
            collection: 'pages' | 'posts',
            id: number | string,
          ) =>
            (await payload.findByID({ collection, id, overrideAccess: true }))
              .path

          // The STORED paths, read back. Without the cascade these are still
          // `${MARKER}-np/…` and stay that way until each document's own next
          // save.
          expect(await pathOf('pages', child.id)).toBe(
            `${MARKER}-np-renamed/${MARKER}-np-child`,
          )
          expect(await pathOf('pages', leaf.id)).toBe(
            `${MARKER}-np-renamed/${MARKER}-np-child/${MARKER}-np-leaf`,
          )

          // No redirect row for the parent itself, and that is correct: it was
          // never served, so there is no old URL to send anywhere. The
          // descendants' old URLs are the residual documented in `docs/PAYLOAD.md`.
          const own = await payload.find({
            collection: 'redirects',
            depth: 0,
            overrideAccess: true,
            pagination: false,
            where: { from: { equals: `/${MARKER}-np` } },
          })
          expect(own.totalDocs).toBe(0)
        } finally {
          for (const row of created) {
            await payload.delete({
              collection: row.collection,
              where: { id: { equals: row.id } },
              overrideAccess: true,
            })
          }
        }
      },
      180_000,
    )

    /**
     * The served-prefix invariant at publish (#180), on the real pipeline.
     *
     * @remarks Only this tier can prove it. The guard reads the parent's
     * MAIN-TABLE row, and "the main table" is a claim about Payload's drafts
     * machinery rather than about the hook: a `_status: 'draft'` create still
     * writes a main row, a draft save still does not, and a `find` with no
     * `draft` flag still reads that table
     * (`collections/operations/find.js:103,129`). A stub answering `find`
     * asserts the branch; only Postgres asserts the row.
     *
     * It also pins the SURFACING, which is the half a unit test states and this
     * tier confirms: the write is refused with a `ValidationError` whose
     * per-field entry sits on `parent`, not on `_status` — the field Payload
     * declares with `admin.components.Field: false`
     * (`payload/dist/versions/baseFields.js`) and therefore renders nowhere.
     */
    it('refuses publishing a page under a DRAFT parent, and allows it once the parent ships (#180)', async () => {
      const created: { collection: 'pages' | 'posts'; id: number | string }[] =
        []
      const track = <T extends { id: number | string }>(
        collection: 'pages' | 'posts',
        doc: T,
      ): T => {
        created.unshift({ collection, id: doc.id })
        return doc
      }

      try {
        const section = track('pages', await mkDraftPage(`${MARKER}-sp`))
        expect(section._status).toBe('draft')

        const errors = await fieldErrors(
          mkPage(`${MARKER}-sp-child`, section.id),
        )
        expect(errors).toHaveLength(1)
        expect(errors[0].path).toBe('parent')
        expect(errors[0].message).toMatch(
          new RegExp(`“${MARKER}-sp” is not published`),
        )

        // Refused in `beforeChange`, so nothing was written — not even a
        // draft row for the page that tried to publish.
        const after = await payload.find({
          collection: 'pages',
          overrideAccess: true,
          pagination: false,
          where: { slug: { equals: `${MARKER}-sp-child` } },
        })
        expect(after.docs).toHaveLength(0)

        // A DRAFT child under the same draft parent is untouched by the guard:
        // drafting a section top-down is the workflow #137 is built on.
        const draftChild = track(
          'pages',
          await mkDraftPage(`${MARKER}-sp-draft`, section.id),
        )
        expect(draftChild.path).toBe(`${MARKER}-sp/${MARKER}-sp-draft`)

        // Publish the parent, then the same child write succeeds.
        await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          data: { _status: 'published' },
        })
        const child = track(
          'pages',
          await mkPage(`${MARKER}-sp-child`, section.id),
        )
        expect(child.path).toBe(`${MARKER}-sp/${MARKER}-sp-child`)
        expect(child._status).toBe('published')

        // And publishing the page that was already a draft under it now works
        // too — the same transition, arriving as an update rather than a create.
        const promoted = await payload.update({
          collection: 'pages',
          id: draftChild.id,
          overrideAccess: true,
          data: { _status: 'published' },
        })
        expect(promoted._status).toBe('published')
      } finally {
        for (const row of created) {
          await payload.delete({
            collection: row.collection,
            where: { id: { equals: row.id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * The OTHER route into the same illegal state — re-parenting an
     * ALREADY-PUBLISHED page onto a draft parent, with the caller sending no
     * `_status` at all (#180, standards review S1).
     *
     * @remarks **This case exists because the review reasoned the guard could
     * not see this write, and the pipeline says otherwise — so the reason it is
     * closed gets pinned rather than re-derived.** Guard 1 returns on
     * `data._status !== 'published'`, and the argument was that a
     * `payload.update({ data: { parent } })` carries no `_status`, so both
     * guards return and `computePagePath` stores the new path under an unserved
     * prefix. It does not, and the reason is upstream of the hook:
     * `beforeValidate` **fields** run before the collection `beforeChange`
     * hooks (`collections/operations/utilities/update.js:90` then `:125`) and
     * one of that pass's documented responsibilities is "Merge original
     * document data into incoming data"
     * (`payload/dist/fields/hooks/beforeValidate/index.js`). So `data` reaching
     * guard 1 on ANY update is the merged document, carrying the row's own
     * `_status: 'published'`, and the guard fires.
     *
     * That makes this the one assertion in the file whose real subject is a
     * Payload internal the guard silently depends on. Only this tier can hold
     * it: a unit stub is handed whatever `data` shape the test author believes
     * in — which is precisely how the hole was reasoned into existence — while
     * here the shape comes from the operation. If Payload ever stops merging,
     * the hole becomes real and this case is what says so.
     *
     * The second half is the control: the same re-parent onto a PUBLISHED
     * parent must still succeed and still move the row, so the refusal is the
     * guard reading the parent's status and not the pipeline refusing moves.
     */
    it('refuses re-parenting a PUBLISHED page under a draft parent even though the write sends no `_status` (#180)', async () => {
      const created: { collection: 'pages' | 'posts'; id: number | string }[] =
        []
      const track = <T extends { id: number | string }>(
        collection: 'pages' | 'posts',
        doc: T,
      ): T => {
        created.unshift({ collection, id: doc.id })
        return doc
      }

      try {
        // Created parent-first so the `finally` unwind (which reverses) deletes
        // leaf-first, the same reason the #150 case gives.
        const draftSection = track('pages', await mkDraftPage(`${MARKER}-rp`))
        expect(draftSection._status).toBe('draft')

        const live = track('pages', await mkPage(`${MARKER}-rp-live`))
        expect(live.path).toBe(`${MARKER}-rp-live`)
        expect(live._status).toBe('published')

        // The write the review's probe modelled: a move and nothing else. No
        // `_status` in `data`, no `draft` flag, no publish gesture.
        const errors = await fieldErrors(
          payload.update({
            collection: 'pages',
            data: { parent: draftSection.id },
            id: live.id,
            overrideAccess: true,
          }),
        )
        expect(errors).toHaveLength(1)
        expect(errors[0].path).toBe('parent')
        expect(errors[0].message).toMatch(
          new RegExp(`“${MARKER}-rp” is not published`),
        )

        // Refused in `beforeChange`, so the row did not move: still served at
        // its own top-level path, still under no parent.
        const { docs } = await payload.find({
          collection: 'pages',
          overrideAccess: true,
          pagination: false,
          where: { id: { equals: live.id } },
        })
        expect(docs[0]?.path).toBe(`${MARKER}-rp-live`)

        // Publish the section and the IDENTICAL write goes through, moving the
        // page under it — the guard reads the parent's status, it does not
        // blanket-refuse a `_status`-less move.
        await payload.update({
          collection: 'pages',
          data: { _status: 'published' },
          id: draftSection.id,
          overrideAccess: true,
        })
        const moved = await payload.update({
          collection: 'pages',
          data: { parent: draftSection.id },
          id: live.id,
          overrideAccess: true,
        })
        expect(moved.path).toBe(`${MARKER}-rp/${MARKER}-rp-live`)
        expect(moved._status).toBe('published')
      } finally {
        for (const row of created) {
          await payload.delete({
            collection: row.collection,
            where: { id: { equals: row.id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * The unpublish mirror (#180, #155), on the real pipeline.
     *
     * @remarks Brandon's decision is that this REFUSES rather than
     * cascade-unpublishing the subtree: an unpublish that silently takes N
     * other documents off the site is a bulk write nobody asked for and nobody
     * can undo with the same gesture. So the assertions are about what the
     * editor is told and about what is still published afterwards.
     *
     * Both descendant shapes are exercised, because the guard reads two
     * collections: a child PAGE and a placed POST. The post is the one that
     * cannot be reached from a unit test's fixture at all — its `path` is
     * composed by `computePostPath` from this page's stored path, so only the
     * real pipeline puts it under the prefix the guard reads.
     */
    it('refuses unpublishing a page while a page or a placed post below it is still served (#180)', async () => {
      const created: { collection: 'pages' | 'posts'; id: number | string }[] =
        []
      const track = <T extends { id: number | string }>(
        collection: 'pages' | 'posts',
        doc: T,
      ): T => {
        created.unshift({ collection, id: doc.id })
        return doc
      }

      const unpublish = (id: number | string, collection: 'pages' | 'posts') =>
        payload.update({
          collection,
          id,
          overrideAccess: true,
          // The shape the admin's Unpublish button sends: no `draft` param and
          // a `{ _status: 'draft' }` body
          // (`@payloadcms/ui/dist/elements/UnpublishButton/index.js:78-105`).
          req: { query: { depth: '0', 'fallback-locale': 'null' } } as never,
          data: { _status: 'draft' },
        })

      try {
        const section = track('pages', await mkPage(`${MARKER}-up`))
        const child = track(
          'pages',
          await mkPage(`${MARKER}-up-child`, section.id),
        )
        expect(child.path).toBe(`${MARKER}-up/${MARKER}-up-child`)
        const placed = track(
          'posts',
          await createFixturePost(payload, {
            data: {
              title: `${MARKER}-up-post`,
              slug: `${MARKER}-up-post`,
              _status: 'published',
              content: lexical('body'),
              parent: section.id,
            },
          }),
        )
        expect(placed.path).toBe(`${MARKER}-up/${MARKER}-up-post`)

        // (1) Refused, and the message names a served descendant by its URL.
        await expect(unpublish(section.id, 'pages')).rejects.toThrow(
          /still has published documents under it/,
        )

        // The refusal is a refusal: the section is still published, and so is
        // everything under it. No hidden bulk write happened.
        const stillLive = await payload.find({
          collection: 'pages',
          overrideAccess: true,
          pagination: false,
          where: { slug: { equals: `${MARKER}-up` } },
        })
        expect(stillLive.docs[0]._status).toBe('published')

        // (2) The PLACED POST alone is enough to hold the unpublish open.
        await unpublish(child.id, 'pages')
        await expect(unpublish(section.id, 'pages')).rejects.toThrow(
          new RegExp(`the article “${MARKER}-up-post”`),
        )

        // (3) With both descendants drafted, the same write succeeds.
        await unpublish(placed.id, 'posts')
        const unpublished = await unpublish(section.id, 'pages')
        expect(unpublished._status).toBe('draft')
      } finally {
        for (const row of created) {
          await payload.delete({
            collection: row.collection,
            where: { id: { equals: row.id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * A Local-API draft save of a served section is a draft save (#197).
     *
     * @remarks The shape scripts, seeds and the MCP write tools send:
     * `payload.update({ draft: true })` with no `req`, so `req.query` is empty
     * and only the operation's own `draft` argument says "draft". Before #197
     * the unpublish guard refused it as an unpublish. The same request without
     * `draft` IS an unpublish and must still be refused, so both run here on one
     * served subtree.
     */
    it('saves a Local-API draft of a published page with a published child, and still refuses its unpublish (#197)', async () => {
      const created: (number | string)[] = []
      try {
        const section = await mkPage(`${MARKER}-ds`)
        created.unshift(section.id)
        const child = await mkPage(`${MARKER}-ds-child`, section.id)
        created.unshift(child.id)

        // (1) The draft save succeeds and writes a draft version only.
        const drafted = await payload.update({
          collection: 'pages',
          id: section.id,
          draft: true,
          overrideAccess: true,
          data: { title: `${MARKER}-ds edited` },
        })
        expect(drafted._status).toBe('draft')

        const draftRead = await payload.findByID({
          collection: 'pages',
          id: section.id,
          draft: true,
          overrideAccess: true,
        })
        expect(draftRead.title).toBe(`${MARKER}-ds edited`)

        // The main row is untouched: still published, still the old title, and
        // the child is still served beneath it.
        const served = await payload.find({
          collection: 'pages',
          overrideAccess: true,
          pagination: false,
          where: { id: { in: [section.id, child.id] } },
        })
        const byId = new Map(served.docs.map((doc) => [doc.id, doc]))
        expect(byId.get(section.id)?._status).toBe('published')
        expect(byId.get(section.id)?.title).toBe(`${MARKER}-ds`)
        expect(byId.get(child.id)?._status).toBe('published')

        // (2) The unpublish, same caller shape minus `draft`, is still refused,
        // and the Local-API caller is told the draft form.
        await expect(
          payload.update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            data: { _status: 'draft' },
          }),
        ).rejects.toThrow(
          /still has published documents under it.*pass `draft: true`/,
        )
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * A Local-API draft RENAME of a served section is refused, and moves
     * nothing (#197 review, P1; option A).
     *
     * @remarks The capture and the cascade cannot see a Local-API `draft`
     * flag. Had the guard let this draft through, the capture would stash the
     * old path, `cascadePagePaths` would see the draft's new path and update
     * each child with no `draft` flag, and a child carrying a newer draft of
     * its own would have that draft written to its main row. Option A refuses
     * the move instead.
     */
    it('refuses a Local-API draft rename of a section with a served child, and leaves the child alone (#197)', async () => {
      const created: (number | string)[] = []
      try {
        const section = await mkPage(`${MARKER}-dr`)
        created.unshift(section.id)
        const child = await mkPage(`${MARKER}-dr-child`, section.id)
        created.unshift(child.id)

        // The child has unpublished edits waiting: a newer draft version.
        await payload.update({
          collection: 'pages',
          id: child.id,
          draft: true,
          overrideAccess: true,
          data: { title: `${MARKER}-dr-child pending` },
        })

        // The parent is renamed in a draft. `slugLock: false` is the explicit
        // unlock a published slug needs (`enforceSlugFreeze`); without it the
        // slug stays frozen and the draft would not move the page at all.
        await expect(
          payload.update({
            collection: 'pages',
            id: section.id,
            draft: true,
            overrideAccess: true,
            data: { slug: `${MARKER}-dr-renamed`, slugLock: false },
          }),
        ).rejects.toThrow(/cannot change its slug or parent/)

        const served = await payload.find({
          collection: 'pages',
          overrideAccess: true,
          pagination: false,
          where: { id: { in: [section.id, child.id] } },
        })
        const byId = new Map(served.docs.map((doc) => [doc.id, doc]))
        expect(byId.get(section.id)?._status).toBe('published')
        expect(byId.get(section.id)?.path).toBe(`${MARKER}-dr`)
        expect(byId.get(child.id)?._status).toBe('published')
        expect(byId.get(child.id)?.title).toBe(`${MARKER}-dr-child`)
        expect(byId.get(child.id)?.path).toBe(`${MARKER}-dr/${MARKER}-dr-child`)
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * One request reused for several Local-API writes (#197 review, R1).
     *
     * @remarks A script that passes its own `req` runs every operation on the
     * same `req.context`. Payload names a by-id update `'update'` going into
     * `beforeOperation` and `'updateByID'` coming out of `afterOperation`
     * (`updateByID.js`), so a release hook that only knew `'update'` left the
     * first save's entry behind, and the second draft save read as an overlap
     * and was refused. This drives the real pipeline: two draft saves, then an
     * unpublish, all on one request.
     */
    it('allows repeated Local-API draft saves on one reused request, and still refuses its unpublish (#197)', async () => {
      const created: (number | string)[] = []
      try {
        const section = await mkPage(`${MARKER}-rq`)
        created.unshift(section.id)
        const child = await mkPage(`${MARKER}-rq-child`, section.id)
        created.unshift(child.id)

        const { createLocalReq } = await import('payload')
        const req = await createLocalReq({}, payload)

        for (const title of [`${MARKER}-rq one`, `${MARKER}-rq two`]) {
          const drafted = await payload.update({
            collection: 'pages',
            id: section.id,
            draft: true,
            overrideAccess: true,
            req,
            data: { title },
          })
          expect(drafted._status).toBe('draft')
        }

        await expect(
          payload.update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            req,
            data: { _status: 'draft' },
          }),
        ).rejects.toThrow(/still has published documents under it/)

        const served = await payload.findByID({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
        })
        expect(served._status).toBe('published')
        expect(served.title).toBe(`${MARKER}-rq`)
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * A reused request cannot turn a later Local-API draft rename into a
     * cascade (#197 review, R3).
     *
     * @remarks A completed main-row update leaves `previousStoredPaths` on
     * `req.context`. When the capture skipped a later draft save, that stale
     * stash met the draft's new path in `cascadePagePaths`, which rewrote each
     * child with no `draft` flag and published a child's pending draft. Under
     * option A the draft rename is refused before any of that runs.
     */
    it('refuses a draft rename after a completed main-row update on one reused request, and keeps the child served (#197)', async () => {
      const created: (number | string)[] = []
      try {
        const section = await mkPage(`${MARKER}-rr`)
        created.unshift(section.id)
        const child = await mkPage(`${MARKER}-rr-child`, section.id)
        created.unshift(child.id)

        // The child has unpublished edits waiting: a newer draft version.
        await payload.update({
          collection: 'pages',
          id: child.id,
          draft: true,
          overrideAccess: true,
          data: { title: `${MARKER}-rr-child pending` },
        })

        const { createLocalReq } = await import('payload')
        const req = await createLocalReq({}, payload)

        // (1) A completed main-row update of the parent, path unchanged.
        await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          req,
          data: { title: `${MARKER}-rr live edit` },
        })

        // (2) A draft rename on the same request.
        await expect(
          payload.update({
            collection: 'pages',
            id: section.id,
            draft: true,
            overrideAccess: true,
            req,
            data: { slug: `${MARKER}-rr-renamed`, slugLock: false },
          }),
        ).rejects.toThrow(/cannot change its slug or parent/)

        const served = await payload.find({
          collection: 'pages',
          overrideAccess: true,
          pagination: false,
          where: { id: { in: [section.id, child.id] } },
        })
        const byId = new Map(served.docs.map((doc) => [doc.id, doc]))
        expect(byId.get(section.id)?.path).toBe(`${MARKER}-rr`)
        expect(byId.get(child.id)?._status).toBe('published')
        expect(byId.get(child.id)?.title).toBe(`${MARKER}-rr-child`)
        expect(byId.get(child.id)?.path).toBe(`${MARKER}-rr/${MARKER}-rr-child`)
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * After a real move on a reused request, a Local-API draft save that does
     * not move the page cascades nothing (#197 review, R3).
     *
     * @remarks The published rename stashes the old path and cascades, as it
     * should. The capture rewrites that stash on the next write, so the draft
     * save that follows compares its own unchanged path and leaves the
     * subtree alone: the child is not written a second time.
     */
    it('does not cascade a non-moving Local-API draft that follows a published move on one reused request (#197)', async () => {
      const created: (number | string)[] = []
      try {
        const section = await mkPage(`${MARKER}-mv2`)
        created.unshift(section.id)
        const child = await mkPage(`${MARKER}-mv2-child`, section.id)
        created.unshift(child.id)

        const { createLocalReq } = await import('payload')
        const req = await createLocalReq({}, payload)

        await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          req,
          data: { slug: `${MARKER}-mv2-moved`, slugLock: false },
        })
        const moved = await payload.findByID({
          collection: 'pages',
          id: child.id,
          overrideAccess: true,
        })
        expect(moved.path).toBe(`${MARKER}-mv2-moved/${MARKER}-mv2-child`)

        const drafted = await payload.update({
          collection: 'pages',
          id: section.id,
          draft: true,
          overrideAccess: true,
          req,
          data: { title: `${MARKER}-mv2 draft edit` },
        })
        expect(drafted._status).toBe('draft')

        const after = await payload.findByID({
          collection: 'pages',
          id: child.id,
          overrideAccess: true,
        })
        expect(after.updatedAt).toBe(moved.updatedAt)
        expect(after.path).toBe(moved.path)
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * A published descendant's pending draft survives a published move (#443).
     *
     * @remarks An update by id starts from the latest version, so the cascade
     * used to publish the draft or take the descendant offline. The row reads
     * below are the main table's: what the site serves.
     */
    it.each([
      ['a saved draft', false],
      ['an autosaved draft', true],
    ])(
      'moves published descendants that have %s, and publishes none of it (#443)',
      async (_name, autosave) => {
        const tag = `${MARKER}-pd${autosave ? 'a' : 's'}`
        const created: {
          collection: 'pages' | 'posts'
          id: number | string
        }[] = []
        try {
          const section = await mkPage(tag)
          created.unshift({ collection: 'pages', id: section.id })
          const other = await mkPage(`${tag}-other`)
          created.unshift({ collection: 'pages', id: other.id })
          const child = await mkPage(`${tag}-child`, section.id)
          created.unshift({ collection: 'pages', id: child.id })
          const leaf = await mkPage(`${tag}-leaf`, child.id)
          created.unshift({ collection: 'pages', id: leaf.id })
          const placed = await createFixturePost(payload, {
            data: {
              title: `${tag}-post`,
              slug: `${tag}-post`,
              _status: 'published',
              content: lexical('published body'),
              parent: section.id,
            },
          })
          created.unshift({ collection: 'posts', id: placed.id })
          // Moved by the cascade after `child`, which it is not below.
          const later = await mkPage(`${tag}-later`, section.id)
          created.unshift({ collection: 'pages', id: later.id })
          const early = await mkPage(`${tag}-early`, section.id)
          created.unshift({ collection: 'pages', id: early.id })
          const unplaced = await createFixturePost(payload, {
            data: {
              title: `${tag}-unplaced`,
              slug: `${tag}-unplaced`,
              _status: 'published',
              content: lexical('body'),
              parent: section.id,
            },
          })
          created.unshift({ collection: 'posts', id: unplaced.id })

          const draftOf = (
            collection: 'pages' | 'posts',
            id: number,
            data: Record<string, unknown>,
          ) =>
            payload.update({
              collection,
              id,
              autosave,
              data: data as never,
              draft: true,
              overrideAccess: true,
            })
          // A second block and a new title: content that must not go live.
          await draftOf('pages', child.id, {
            title: 'pending child',
            layout: [...layout, ...layout],
          })
          // A pending move to another section, which is not the cascade's.
          await draftOf('pages', leaf.id, {
            title: 'pending leaf',
            parent: other.id,
          })
          await draftOf('posts', placed.id, {
            title: 'pending post',
            content: lexical('pending body'),
          })
          // Pending moves under a sibling, one way and the other: whichever the
          // cascade moves first, its draft's path follows the sibling's move.
          await draftOf('pages', later.id, { parent: early.id })
          await draftOf('pages', early.id, { parent: later.id })
          await draftOf('posts', unplaced.id, { parent: null })

          await payload.update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            data: { slug: `${tag}-new`, slugLock: false },
          })

          const read = async (
            collection: 'pages' | 'posts',
            id: number,
            draft: boolean,
          ) =>
            (await payload.findByID({
              collection,
              id,
              depth: 0,
              draft,
              overrideAccess: true,
            })) as unknown as Record<string, unknown>

          expect(await read('pages', child.id, false)).toMatchObject({
            _status: 'published',
            path: `${tag}-new/${tag}-child`,
            title: `${tag}-child`,
            layout: [expect.anything()],
          })
          expect(await read('pages', leaf.id, false)).toMatchObject({
            _status: 'published',
            path: `${tag}-new/${tag}-child/${tag}-leaf`,
            title: `${tag}-leaf`,
            parent: child.id,
          })
          const post = await read('posts', placed.id, false)
          expect(post).toMatchObject({
            _status: 'published',
            path: `${tag}-new/${tag}-post`,
            title: `${tag}-post`,
          })
          expect(JSON.stringify(post.content)).toContain('published body')

          expect(await read('pages', child.id, true)).toMatchObject({
            _status: 'draft',
            path: `${tag}-new/${tag}-child`,
            title: 'pending child',
            layout: [expect.anything(), expect.anything()],
          })
          expect(await read('pages', leaf.id, true)).toMatchObject({
            _status: 'draft',
            path: `${tag}-other/${tag}-leaf`,
            title: 'pending leaf',
            parent: other.id,
          })
          expect(await read('pages', later.id, true)).toMatchObject({
            path: `${tag}-new/${tag}-early/${tag}-later`,
          })
          expect(await read('pages', early.id, true)).toMatchObject({
            path: `${tag}-new/${tag}-later/${tag}-early`,
          })
          expect(await read('posts', unplaced.id, true)).toMatchObject({
            parent: null,
            path: null,
          })
          const pendingPost = await read('posts', placed.id, true)
          expect(pendingPost).toMatchObject({
            _status: 'draft',
            path: `${tag}-new/${tag}-post`,
            title: 'pending post',
          })
          expect(JSON.stringify(pendingPost.content)).toContain('pending body')

          // One latest version each, and it is the newest.
          for (const { collection, id } of [
            { collection: 'pages' as const, id: child.id },
            { collection: 'pages' as const, id: leaf.id },
            { collection: 'posts' as const, id: placed.id },
          ]) {
            const { docs } = await payload.findVersions({
              collection,
              depth: 0,
              overrideAccess: true,
              pagination: false,
              sort: '-updatedAt',
              where: { parent: { equals: id } },
            })
            expect(docs.map((doc) => doc.latest === true)).toEqual(
              docs.map((_doc, index) => index === 0),
            )
            expect(docs[0].version._status).toBe('draft')
            const main = await read(collection, id, false)
            expect(
              Date.parse(docs[0].updatedAt) -
                Date.parse(main.updatedAt as string),
            ).toBeGreaterThan(0)
          }

          // The draft publishes under the new path, with its own content.
          const published = await payload.update({
            collection: 'pages',
            id: child.id,
            overrideAccess: true,
            data: { _status: 'published' },
          })
          expect(published).toMatchObject({
            path: `${tag}-new/${tag}-child`,
            title: 'pending child',
          })
        } finally {
          for (const { collection, id } of created) {
            await payload.delete({
              collection,
              where: { id: { equals: id } },
              overrideAccess: true,
            })
          }
        }
      },
      180_000,
    )

    it('refuses a move of published descendants that has no transaction, and moves nothing (#443)', async () => {
      const tag = `${MARKER}-pdt`
      const section = await mkPage(tag)
      const child = await mkPage(`${tag}-child`, section.id)
      const move = () =>
        payload.update({
          collection: 'pages',
          id: section.id,
          disableTransaction: true,
          overrideAccess: true,
          data: { slug: `${tag}-new`, slugLock: false },
        })
      const pathOf = async (id: number) =>
        (await payload.findByID({ collection: 'pages', id, depth: 0 })).path
      try {
        await expect(move()).rejects.toThrow('needs a transaction')
        expect(await pathOf(section.id)).toBe(tag)
        expect(await pathOf(child.id)).toBe(`${tag}/${tag}-child`)

        await payload.delete({ collection: 'pages', id: child.id })
        await move()
        expect(await pathOf(section.id)).toBe(`${tag}-new`)
      } finally {
        await payload.delete({
          collection: 'pages',
          where: { id: { in: [child.id, section.id] } },
        })
      }
    }, 180_000)

    it.each(['first', 'second'])(
      'restores the newest of two drafts marked latest, the %s (#443)',
      async (newest) => {
        const tag = `${MARKER}-pd2-${newest}`
        const section = await mkPage(tag)
        const child = await mkPage(`${tag}-child`, section.id)
        const draft = (title: string) =>
          payload.update({
            collection: 'pages',
            id: child.id,
            data: { title },
            draft: true,
            overrideAccess: true,
          })
        try {
          await draft('first')
          await draft('second')
          // One statement, so the rows come back in one order in both cases and
          // only the time tells them apart.
          await payload.db.drizzle.execute(
            `UPDATE _pages_v SET latest = true, updated_at =
             CASE version_title WHEN '${newest}' THEN now()
               ELSE now() - interval '1 minute' END
           WHERE parent_id = ${child.id} AND version__status = 'draft'`,
          )
          await payload.update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            data: { slug: `${tag}-new`, slugLock: false },
          })
          const pending = await payload.findByID({
            collection: 'pages',
            id: child.id,
            draft: true,
          })
          expect(pending.title).toBe(newest)
        } finally {
          await payload.delete({
            collection: 'pages',
            where: { id: { in: [child.id, section.id] } },
          })
        }
      },
      180_000,
    )

    it.each([
      ['another request', false],
      ['the same request', true],
    ])(
      'rolls a move back when %s drafts a child in the middle of it (#443)',
      async (_name, sameRequest) => {
        const tag = `${MARKER}-pdf${sameRequest ? 's' : 'o'}`
        const section = await mkPage(tag)
        const child = await mkPage(`${tag}-child`, section.id)
        const update = payload.update.bind(payload)
        const move = () =>
          update({
            collection: 'pages',
            id: section.id,
            overrideAccess: true,
            data: { slug: `${tag}-new`, slugLock: false },
          })
        const read = (id: number, draft = false) =>
          payload.findByID({ collection: 'pages', id, depth: 0, draft })
        // After the cascade found no pending draft, before its update reads one.
        // Unplaced, because a draft that keeps the parent waits for the move.
        const spy = vi.spyOn(payload, 'update').mockImplementation((async (
          args: Parameters<typeof update>[0],
        ) => {
          if (args.context?.disablePathCascade) {
            await update({
              collection: 'pages',
              id: child.id,
              data: { title: 'first draft', parent: null },
              draft: true,
              overrideAccess: true,
              ...(sameRequest ? { req: args.req } : {}),
            })
          }
          return update(args)
        }) as typeof payload.update)
        try {
          await expect(move()).rejects.toThrow('edited during the move')
          spy.mockRestore()
          expect((await read(section.id)).path).toBe(tag)
          const published = {
            _status: 'published',
            title: `${tag}-child`,
          }
          const draft = { _status: 'draft', title: 'first draft', parent: null }
          expect(await read(child.id)).toMatchObject({
            ...published,
            path: `${tag}/${tag}-child`,
          })
          // Its own transaction keeps the draft; the move's takes it back too.
          const kept = sameRequest ? published : draft
          expect(await read(child.id, true)).toMatchObject(kept)

          await move()
          expect(await read(child.id)).toMatchObject({
            ...published,
            path: `${tag}-new/${tag}-child`,
          })
          expect(await read(child.id, true)).toMatchObject(kept)
        } finally {
          spy.mockRestore()
          await payload.delete({
            collection: 'pages',
            where: { id: { in: [child.id, section.id] } },
          })
        }
      },
      180_000,
    )

    it('undoes a bulk move when a child is drafted in the middle of it (#443)', async () => {
      const tag = `${MARKER}-pdb`
      const section = await mkPage(tag)
      const ids = [section.id]
      const update = payload.update.bind(payload)
      let spy: { mockRestore: () => void } | undefined
      try {
        const early = await mkPage(`${tag}-early`, section.id)
        const late = await mkPage(`${tag}-late`, early.id)
        ids.push(early.id, late.id)
        await update({
          collection: 'pages',
          id: early.id,
          data: { title: 'pending' },
          draft: true,
          overrideAccess: true,
        })
        const state = async () => ({
          main: (
            await payload.find({
              collection: 'pages',
              depth: 0,
              pagination: false,
              sort: 'id',
              where: { id: { in: ids } },
            })
          ).docs,
          versions: (
            await payload.findVersions({
              collection: 'pages',
              depth: 0,
              pagination: false,
              sort: 'id',
              where: { parent: { equals: early.id } },
            })
          ).docs,
        })
        const before = await state()
        // Below `early`, so moved after it and its pending draft are written.
        let moving = 0
        spy = vi.spyOn(payload, 'update').mockImplementation((async (
          args: Parameters<typeof update>[0] & { id?: number },
        ) => {
          if (args.context?.disablePathCascade && ++moving === 2) {
            await update({
              collection: 'pages',
              id: args.id as number,
              data: { title: 'drafted', parent: null },
              draft: true,
              overrideAccess: true,
            })
          }
          return update(args as Parameters<typeof update>[0])
        }) as typeof payload.update)
        const { errors } = await update({
          collection: 'pages',
          where: { id: { equals: section.id } },
          data: { slug: `${tag}-new`, slugLock: false },
          overrideAccess: true,
        })
        spy.mockRestore()
        expect(moving).toBe(2)
        expect(errors.map(({ message }) => message)).toEqual([
          expect.stringContaining('edited during the move'),
        ])
        const after = await state()
        expect(after.main).toEqual(before.main)
        expect(after.versions).toEqual(before.versions)
      } finally {
        spy?.mockRestore()
        await payload.delete({
          collection: 'pages',
          where: { id: { in: ids } },
        })
      }
    }, 180_000)

    it('leaves a request that moved a section able to save another draft (#443)', async () => {
      const tag = `${MARKER}-pdr`
      const section = await mkPage(tag)
      const child = await mkPage(`${tag}-child`, section.id)
      const { createLocalReq } = await import('payload')
      const req = await createLocalReq({}, payload)
      const ids = [child.id, section.id]
      try {
        const other = await createFixturePage(payload, {
          data: {
            title: `${tag}-other`,
            slug: `${tag}-other`,
            _status: 'draft',
            hero: { type: 'none' },
            layout,
          },
        })
        ids.push(other.id)
        await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          data: { slug: `${tag}-new`, slugLock: false },
          req,
        })
        const save = (id: number, title = 'edited') =>
          payload.update({
            collection: 'pages',
            id,
            data: { title },
            draft: true,
            overrideAccess: true,
            req,
          })
        expect((await save(other.id)).title).toBe('edited')
        // The moved child too: first its draft, then a save over that draft.
        await save(child.id)
        expect((await save(child.id, 'edited again')).title).toBe(
          'edited again',
        )
        const draft = await payload.findByID({
          collection: 'pages',
          id: child.id,
          draft: true,
          overrideAccess: true,
        })
        expect(draft).toMatchObject({ _status: 'draft', title: 'edited again' })
      } finally {
        await payload.delete({
          collection: 'pages',
          where: { id: { in: ids } },
        })
      }
    }, 180_000)

    /**
     * A move's cascade leaves the caller's request as it found it (#518).
     *
     * @remarks Each nested update replaces `req.context` with a copy that
     * carries the cascade's flags. Left there, the next move on the same `req`
     * read `disablePathCascade` as its own and moved no descendant.
     */
    it('moves a section’s child on a second move made with the same request (#518)', async () => {
      const tag = `${MARKER}-rq`
      const created: (number | string)[] = []
      try {
        const first = await mkPage(`${tag}-a1`)
        created.unshift(first.id)
        const second = await mkPage(`${tag}-a2`)
        created.unshift(second.id)
        const section = await mkPage(tag)
        created.unshift(section.id)
        const child = await mkPage(`${tag}-child`, section.id)
        created.unshift(child.id)

        const { createLocalReq } = await import('payload')
        const req = await createLocalReq({}, payload)
        const moveUnder = async (parent: number) => {
          await payload.update({
            collection: 'pages',
            id: section.id,
            data: { parent },
            overrideAccess: true,
            req,
          })
          for (const flag of [
            'disablePathCascade',
            'disableRevalidate',
            'disableSlugRedirect',
          ]) {
            expect(req.context).not.toHaveProperty(flag)
          }
          const moved = await payload.findByID({
            collection: 'pages',
            id: child.id,
            overrideAccess: true,
          })
          return moved.path
        }

        expect(await moveUnder(first.id)).toBe(`${tag}-a1/${tag}/${tag}-child`)
        expect(await moveUnder(second.id)).toBe(`${tag}-a2/${tag}/${tag}-child`)
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /**
     * Restoring a section to a version at another path moves its children
     * back with it (#519).
     *
     * @remarks Payload's restore sets `isRestoringVersion` on `req.context`,
     * which turns off the fallback to stored values for fields a write leaves
     * out. The cascade's child updates send no fields, so with the flag
     * inherited every required field of the child came through empty.
     */
    it('restores a section with a child to a version at another path (#519)', async () => {
      const tag = `${MARKER}-rv`
      const created: (number | string)[] = []
      try {
        const anchor = await mkPage(`${tag}-anchor`)
        created.unshift(anchor.id)
        const section = await mkPage(tag)
        created.unshift(section.id)
        const child = await mkPage(`${tag}-child`, section.id)
        created.unshift(child.id)

        const {
          docs: [original],
        } = await payload.findVersions({
          collection: 'pages',
          limit: 1,
          overrideAccess: true,
          sort: 'createdAt',
          where: { parent: { equals: section.id } },
        })
        expect(original.version.path).toBe(tag)
        await payload.update({
          collection: 'pages',
          id: section.id,
          data: { parent: anchor.id },
          overrideAccess: true,
        })

        const { createLocalReq } = await import('payload')
        const req = await createLocalReq({}, payload)
        await payload.restoreVersion({
          collection: 'pages',
          id: original.id,
          overrideAccess: true,
          req,
        })
        expect(req.context.isRestoringVersion).toBe(true)
        expect(req.context).not.toHaveProperty('disablePathCascade')

        const read = (id: number | string) =>
          payload.findByID({ collection: 'pages', id, overrideAccess: true })
        expect(await read(section.id)).toMatchObject({
          _status: 'published',
          path: tag,
        })
        expect(await read(child.id)).toMatchObject({
          _status: 'published',
          layout: [expect.objectContaining({ blockType: 'spacer' })],
          path: `${tag}/${tag}-child`,
          title: `${tag}-child`,
        })
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    /** #519's controls: the restores that already worked still do. */
    it('restores a section with no children to another path, and a section with a child to the same path (#519)', async () => {
      const tag = `${MARKER}-rc`
      const created: (number | string)[] = []
      const firstVersionOf = async (id: number | string) => {
        const { docs } = await payload.findVersions({
          collection: 'pages',
          limit: 1,
          overrideAccess: true,
          sort: 'createdAt',
          where: { parent: { equals: id } },
        })
        return docs[0].id
      }
      const read = (id: number | string) =>
        payload.findByID({ collection: 'pages', id, overrideAccess: true })
      try {
        const anchor = await mkPage(`${tag}-anchor`)
        created.unshift(anchor.id)

        // No children, another path.
        const lone = await mkPage(`${tag}-lone`)
        created.unshift(lone.id)
        const loneOriginal = await firstVersionOf(lone.id)
        await payload.update({
          collection: 'pages',
          id: lone.id,
          data: { parent: anchor.id },
          overrideAccess: true,
        })
        await payload.restoreVersion({
          collection: 'pages',
          id: loneOriginal,
          overrideAccess: true,
        })
        expect((await read(lone.id)).path).toBe(`${tag}-lone`)

        // A child, the same path: the child is not written.
        const section = await mkPage(tag)
        created.unshift(section.id)
        const child = await mkPage(`${tag}-child`, section.id)
        created.unshift(child.id)
        const sectionOriginal = await firstVersionOf(section.id)
        await payload.update({
          collection: 'pages',
          id: section.id,
          data: { title: `${tag} retitled` },
          overrideAccess: true,
        })
        const before = await read(child.id)
        await payload.restoreVersion({
          collection: 'pages',
          id: sectionOriginal,
          overrideAccess: true,
        })
        expect(await read(section.id)).toMatchObject({ path: tag, title: tag })
        const after = await read(child.id)
        expect(after.path).toBe(`${tag}/${tag}-child`)
        expect(after.updatedAt).toBe(before.updatedAt)
      } finally {
        for (const id of created) {
          await payload.delete({
            collection: 'pages',
            where: { id: { equals: id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)

    it('moves a published post while an autosave of it holds the row, and loses neither (#443)', async () => {
      const tag = `${MARKER}-pdl`
      const section = await mkPage(tag)
      const post = await createFixturePost(payload, {
        data: {
          title: `${tag}-post`,
          slug: `${tag}-post`,
          _status: 'published',
          content: lexical('body'),
          parent: section.id,
        },
      })
      const autosave = (title: string, context = {}) =>
        payload.update({
          collection: 'posts',
          id: post.id,
          autosave: true,
          context,
          data: { title },
          draft: true,
          overrideAccess: true,
        })
      await autosave('pending')

      const hooks = payload.collections.posts.config.hooks.beforeChange
      const update = payload.update.bind(payload)
      let locked!: (pid: number) => void
      let resume!: () => void
      const holdsRow = new Promise<number>((resolve) => (locked = resolve))
      const resumed = new Promise<void>((resolve) => (resume = resolve))
      const barrier: (typeof hooks)[number] = async ({ data, req }) => {
        if (req.context.zzHoldRow) {
          const tx = await transactionDb(req)
          const { rows } = await tx.execute(`SELECT pg_backend_pid() AS pid`)
          locked(rows[0].pid as number)
          await resumed
        }
        return data
      }
      // Straight after `lockPostUpdate`.
      hooks.splice(1, 0, barrier)
      let saving: Promise<unknown> = Promise.resolve()
      let moving: Promise<unknown> = Promise.resolve()
      try {
        saving = autosave('newer pending', { zzHoldRow: true })
        const holder = await Promise.race([
          holdsRow,
          saving.then(() => {
            throw new Error('the autosave never reached its lock')
          }),
        ])
        moving = update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          data: { slug: `${tag}-new`, slugLock: false },
        })
        // Go on only once the move waits on the autosave's lock: a move that
        // never met the lock would prove nothing about the race.
        await vi.waitFor(
          async () => {
            const { rows } = await payload.db.drizzle.execute(
              `SELECT 1 FROM pg_stat_activity
               WHERE ${holder} = ANY (pg_blocking_pids(pid))`,
            )
            expect(rows.length).toBeGreaterThan(0)
          },
          { timeout: 20_000, interval: 50 },
        )
        resume()
        const settled = await Promise.allSettled([saving, moving])
        expect(settled.map(({ status }) => status)).toEqual([
          'fulfilled',
          'fulfilled',
        ])

        const read = (draft: boolean) =>
          payload.findByID({
            collection: 'posts',
            id: post.id,
            draft,
            overrideAccess: true,
          })
        expect(await read(false)).toMatchObject({
          _status: 'published',
          path: `${tag}-new/${tag}-post`,
          title: `${tag}-post`,
        })
        expect(await read(true)).toMatchObject({
          _status: 'draft',
          path: `${tag}-new/${tag}-post`,
          title: 'newer pending',
        })
      } finally {
        resume()
        await Promise.allSettled([saving, moving])
        hooks.splice(hooks.indexOf(barrier), 1)
        await payload.delete({ collection: 'posts', id: post.id })
        await payload.delete({ collection: 'pages', id: section.id })
      }
    }, 180_000)

    /**
     * A leaf unpublish is untouched — #155 unchanged.
     *
     * @remarks #155's own end-to-end proof is on Posts
     * (`evals/slug-redirect-integration.test.ts`, "purges the SERVED path when
     * an autosaved rename is unpublished"), which no Pages guard can reach.
     * This is the Pages-side companion: the guard must not make the ordinary
     * unpublish — the one that takes exactly one URL off the site — cost
     * anything or refuse anything.
     */
    it('still allows a LEAF unpublish, and an unpublish of a page with only DRAFT children (#155)', async () => {
      const created: { collection: 'pages' | 'posts'; id: number | string }[] =
        []
      const track = <T extends { id: number | string }>(
        collection: 'pages' | 'posts',
        doc: T,
      ): T => {
        created.unshift({ collection, id: doc.id })
        return doc
      }

      try {
        const section = track('pages', await mkPage(`${MARKER}-leafup`))
        const leaf = track(
          'pages',
          await mkPage(`${MARKER}-leafup-child`, section.id),
        )

        const draftedLeaf = await payload.update({
          collection: 'pages',
          id: leaf.id,
          overrideAccess: true,
          req: { query: { depth: '0', 'fallback-locale': 'null' } } as never,
          data: { _status: 'draft' },
        })
        expect(draftedLeaf._status).toBe('draft')

        // The parent now has a child, but not a SERVED one, so it unpublishes.
        const draftedSection = await payload.update({
          collection: 'pages',
          id: section.id,
          overrideAccess: true,
          req: { query: { depth: '0', 'fallback-locale': 'null' } } as never,
          data: { _status: 'draft' },
        })
        expect(draftedSection._status).toBe('draft')
      } finally {
        for (const row of created) {
          await payload.delete({
            collection: row.collection,
            where: { id: { equals: row.id } },
            overrideAccess: true,
          })
        }
      }
    }, 180_000)
  },
)
