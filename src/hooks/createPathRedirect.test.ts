import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
}))

vi.mock('next/cache', () => ({
  revalidatePath: mocks.revalidatePath,
}))

import { capturePublishedSlug } from '@/hooks/capturePublishedSlug'
import { createPathRedirect } from '@/hooks/createPathRedirect'

/**
 * Auto-redirect on a deliberate published move (#120, generalised to paths by
 * #150).
 *
 * The freeze hook makes a rename deliberate; this hook makes it safe. These
 * tests pin exactly when a row is written — and, just as important, when one is
 * NOT (drafts, first publish, self-redirect, non-slug-routed collections).
 *
 * They drive the hook through the SAME `req.context` that `capturePublishedSlug`
 * populates rather than hand-feeding a `previousDoc`, because the whole defect
 * this file guards against (addendum 1) was that `previousDoc` is the autosaved
 * draft, not the published document.
 *
 * **The #120 assertions below are preserved, not rewritten.** They are AC1 of
 * #150 — a top-level page and an unplaced post must still produce exactly the
 * rows they produced before paths existed — and they caught a deletion in an
 * earlier batch, so the path-aware cases are additions beneath them rather than
 * edits to them. Every `from`, `to` and `type` value is what it was.
 *
 * The one edit: the three exact-object `data` assertions gained the
 * `matchDescendants` key, because the row itself gained the field (#150 D4) and
 * an exact-object assertion that omitted it would be asserting a row the hook
 * does not write. Nothing was loosened to absorb it — the assertions are still
 * exact objects, and the key's VALUE is the thing worth pinning: `false` for a
 * Post, which can have no subtree, and `true` for a Page, which can.
 *
 * #178 made the same edit for the same reason, and the same way: the exact
 * objects gained `toPathAtCapture` rather than being relaxed to
 * `objectContaining`, because the value is the assertion — it must be the
 * target's NEW served path, the one a descendant row written after this moment
 * will spell.
 *
 * #201 makes it a third time, for the third instance of the same reason: the
 * exact objects gained `toCollectionAtCapture` and `toIdAtCapture`, and their
 * values are the assertion — a snapshot without an identity is a path, and a
 * path can be re-used by a different document.
 */

type FindResult = {
  docs: Array<{
    id: number
    toCollectionAtCapture?: null | string
    toIdAtCapture?: null | string
    toPathAtCapture?: null | string
  }>
}

/**
 * Harness whose nested Local API calls swap `req.context` the way Payload's
 * `createLocalReq` does (`req.context = getRequestContext(req, context)`, a new
 * shallow-spread object). Without that swap this suite cannot see the addendum-2
 * defect at all — a plain `vi.fn()` kept the hook's `context` argument live and
 * a broken implementation passed.
 */
const makeHarness = (existing: FindResult = { docs: [] }) => {
  const findRedirects = vi.fn(async () => existing)
  const create = vi.fn(async () => ({ id: 1 }))
  const update = vi.fn(async () => ({ id: 1 }))
  const logger = { error: vi.fn(), info: vi.fn() }
  const req: {
    context: Record<string, unknown>
    payload: Record<string, unknown>
  } = { context: {}, payload: { create, logger, update } }

  return {
    create,
    findRedirects,
    logger,
    rawReq: req,
    update,
    /** `payload.find` routed by collection: redirects vs the published-row probe. */
    makeReq: (
      publishedSlug: null | string,
      publishedPath?: string,
      lastPublishedSlug?: string,
    ) => {
      req.payload.find = vi.fn(
        async ({
          collection,
          where,
        }: {
          collection: string
          where?: Record<string, unknown>
        }) => {
          req.context = { ...req.context }
          if (collection === 'redirects') return await findRedirects()
          // The main-table read (`findMainTableRow`) filters by id alone; the
          // published-row probe adds `_status` under `and`.
          if (lastPublishedSlug !== undefined && !where?.and) {
            return { docs: [{ lastPublishedSlug }] }
          }
          return {
            docs:
              publishedSlug === null
                ? []
                : [{ path: publishedPath, slug: publishedSlug }],
          }
        },
      )
      // `readServedDoc` reads the row only for a projected document; none of
      // these fixtures is one, except where a test sets its own.
      req.payload.findByID ??= vi.fn(async () => null)
      return req as never
    },
  }
}

/**
 * Run the real publish sequence: `capturePublishedSlug` (beforeChange) then
 * `createPathRedirect` (afterChange), sharing one `req.context`.
 */
const publish = async ({
  collectionSlug = 'posts',
  context = {} as Record<string, unknown>,
  data,
  doc,
  existing = { docs: [] } as FindResult,
  lastPublishedSlug,
  originalDoc,
  publishedPath,
  publishedSlug,
}: {
  collectionSlug?: string
  context?: Record<string, unknown>
  data: Record<string, unknown>
  doc: Record<string, unknown>
  existing?: FindResult
  /** A project's main-table `lastPublishedSlug` (#582). */
  lastPublishedSlug?: string
  originalDoc: Record<string, unknown> | undefined
  /** The published row's stored `path` column, when the document was placed. */
  publishedPath?: string
  publishedSlug: null | string
}) => {
  const harness = makeHarness(existing)
  const req = harness.makeReq(publishedSlug, publishedPath, lastPublishedSlug)
  Object.assign(harness.rawReq.context, context)
  const collection = { slug: collectionSlug }

  // Each hook receives `req.context` AS IT IS AT CALL TIME, exactly as Payload
  // passes it — so the swap performed by a nested find detaches the first
  // hook's argument, which is the whole point.
  await capturePublishedSlug({
    collection,
    context: harness.rawReq.context,
    data,
    operation: 'update',
    originalDoc,
    req,
  } as never)

  await createPathRedirect({
    collection,
    context: harness.rawReq.context,
    doc,
    operation: 'update',
    req,
  } as never)

  return harness
}

describe('createPathRedirect', () => {
  beforeEach(() => {
    // `mockReset`, not `mockClear`: the #156 containment case below installs a
    // throwing implementation that must not leak into the next test.
    mocks.revalidatePath.mockReset()
  })

  /**
   * THE regression (addendum 1). Both Posts and Pages run
   * `autosave.interval: 100`, so by the time the editor clicks Publish the
   * autosaved draft already holds the NEW slug and reports `_status: 'draft'`.
   * A hook reading `previousDoc` sees `from === to` (or bails on the status
   * guard) and writes nothing. This is red against that implementation.
   */
  it('creates the redirect on the admin rename path, after an autosave', async () => {
    const { create, update } = await publish({
      data: { _status: 'published', slug: 'new-slug', slugLock: false },
      doc: { id: 55, _status: 'published', slug: 'new-slug' },
      // What Payload actually hands the hooks: the autosaved draft.
      originalDoc: { id: 55, _status: 'draft', slug: 'new-slug' },
      publishedSlug: 'old-slug',
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect(update).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'redirects',
        data: {
          from: '/articles/old-slug',
          // #150: a Post has no subtree, so its row is exact-only.
          matchDescendants: false,
          to: {
            type: 'reference',
            reference: { relationTo: 'posts', value: 55 },
          },
          // #178: the served path the target has AT THIS MOMENT, frozen. The
          // reference above will follow the document through every later
          // rename; this is the one spelling a URL captured beneath this row
          // was keyed against, and the only thing that can be looked up again.
          toPathAtCapture: '/articles/new-slug',
          // #201: WHICH document that path belonged to. The snapshot above is
          // a spelling, and a spelling can be re-used by another document; this
          // is what says which one the row was about, and it is written for
          // every row for the same reason the snapshot is.
          toCollectionAtCapture: 'posts',
          toIdAtCapture: '55',
          // #130: a rename is permanent by definition, and the hook says so
          // explicitly rather than leaning on the field's `defaultValue` —
          // an `update` of an existing row does not re-apply a default.
          type: '301',
        },
      }),
    )
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/articles/old-slug')
  })

  it('still works for a one-shot REST/MCP publish with no intervening draft', async () => {
    const { create } = await publish({
      data: { _status: 'published', slug: 'new-slug', slugLock: false },
      doc: { id: 55, _status: 'published', slug: 'new-slug' },
      originalDoc: { id: 55, _status: 'published', slug: 'old-slug' },
      publishedSlug: 'old-slug',
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ from: '/articles/old-slug' }),
      }),
    )
  })

  it('writes nothing on a first publish — no published row exists', async () => {
    // Asserted on the ABSENCE OF A PUBLISHED ROW, not on previousDoc._status:
    // a first publish and a renamed autosaved draft are indistinguishable
    // through previousDoc.
    const { create, update } = await publish({
      data: { _status: 'published', slug: 'hello' },
      doc: { id: 56, _status: 'published', slug: 'hello' },
      originalDoc: { id: 56, _status: 'draft', slug: 'hello' },
      publishedSlug: null,
    })

    expect(create).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('writes nothing for a draft save, and does not probe for a published row', async () => {
    const harness = await publish({
      data: { _status: 'draft', slug: 'renamed-in-draft' },
      doc: { id: 55, _status: 'draft', slug: 'renamed-in-draft' },
      originalDoc: { id: 55, _status: 'draft', slug: 'renamed-in-draf' },
      publishedSlug: 'live',
    })

    expect(harness.create).not.toHaveBeenCalled()
    expect(harness.findRedirects).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('writes nothing when the slug did not change', async () => {
    const { create, findRedirects } = await publish({
      data: { _status: 'published', slug: 'same' },
      doc: { id: 55, _status: 'published', slug: 'same' },
      originalDoc: { id: 55, _status: 'published', slug: 'same' },
      publishedSlug: 'same',
    })

    expect(findRedirects).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it('updates the existing row instead of stacking a second one', async () => {
    const { create, update } = await publish({
      data: { _status: 'published', slug: 'c' },
      doc: { id: 55, _status: 'published', slug: 'c' },
      existing: { docs: [{ id: 9 }] },
      originalDoc: { id: 55, _status: 'draft', slug: 'c' },
      publishedSlug: 'b',
    })

    expect(create).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'redirects',
        id: 9,
        data: expect.objectContaining({ from: '/articles/b', type: '301' }),
      }),
    )
  })

  /**
   * #178 — the snapshot is WRITE-ONCE, and the update branch is the only place
   * that could break it.
   *
   * `/a → /b`, then `/b → /a`, then `/a → /c`. The third move finds row
   * `/articles/b` already present (the first move wrote it) and repoints it.
   * Everything else on that row is a statement about where the document lives
   * NOW and must be rewritten; `toPathAtCapture` is a statement about the era
   * that began when `/articles/b` was vacated, and the descendant rows written
   * during that era are keyed under it. Overwriting it erases the era and
   * strands them.
   */
  it('preserves a snapshot the row it updates already carries', async () => {
    const { update } = await publish({
      data: { _status: 'published', slug: 'c' },
      doc: { id: 55, _status: 'published', slug: 'c' },
      existing: { docs: [{ id: 9, toPathAtCapture: '/articles/a' }] },
      originalDoc: { id: 55, _status: 'draft', slug: 'c' },
      publishedSlug: 'b',
    })

    // An exact object: the point of this test is the one key, and an
    // `objectContaining` would pass just as happily on the row that overwrote
    // it. Every other key IS repointed, which is what the branch is for.
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'redirects',
        id: 9,
        data: {
          from: '/articles/b',
          matchDescendants: false,
          to: {
            type: 'reference',
            reference: { relationTo: 'posts', value: 55 },
          },
          toPathAtCapture: '/articles/a',
          // #201: preserved WITH the snapshot, and here that means preserved as
          // nothing. A row that predates the identity columns keeps its era
          // un-anchored rather than gaining this document's id against a path
          // this document may never have held — a wrong anchor is worse than
          // none, and it would send a whole subtree somewhere confidently
          // wrong.
          toCollectionAtCapture: null,
          toIdAtCapture: null,
          type: '301',
        },
      }),
    )
  })

  /**
   * #201 — the identity travels with the snapshot, and the repoint is where it
   * earns its keep.
   *
   * `from` is unique on the collection, so when a path is vacated by one
   * document, taken by a second, and vacated again, the SECOND move updates the
   * first document's row. Everything on that row that describes where the
   * target lives now is rewritten — that is what the branch is for — but the
   * snapshot names an era, and the identity names whose era it was. Writing
   * this document's id against that path would anchor a whole subtree to the
   * wrong document, which is the silent 301 into another document's subtree
   * that #201 is about.
   */
  it('preserves the identity a row already carries, with its snapshot', async () => {
    const { update } = await publish({
      data: { _status: 'published', slug: 'c' },
      doc: { id: 55, _status: 'published', slug: 'c' },
      existing: {
        docs: [
          {
            id: 9,
            toCollectionAtCapture: 'pages',
            toIdAtCapture: '42',
            toPathAtCapture: '/articles/a',
          },
        ],
      },
      originalDoc: { id: 55, _status: 'draft', slug: 'c' },
      publishedSlug: 'b',
    })

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'redirects',
        id: 9,
        data: {
          from: '/articles/b',
          matchDescendants: false,
          to: {
            type: 'reference',
            reference: { relationTo: 'posts', value: 55 },
          },
          toPathAtCapture: '/articles/a',
          // Page 42's era, not post 55's — even though post 55 is the document
          // this write is about.
          toCollectionAtCapture: 'pages',
          toIdAtCapture: '42',
          type: '301',
        },
      }),
    )
  })

  it('writes the identity when the row it updates has no snapshot either', async () => {
    // The pair is replaced together as well as preserved together: a row that
    // predates #178 records no era at all, so this move's path and this move's
    // document are both the best information available and they describe the
    // same capture.
    const { update } = await publish({
      data: { _status: 'published', slug: 'c' },
      doc: { id: 55, _status: 'published', slug: 'c' },
      existing: { docs: [{ id: 9 }] },
      originalDoc: { id: 55, _status: 'draft', slug: 'c' },
      publishedSlug: 'b',
    })

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toCollectionAtCapture: 'posts',
          toIdAtCapture: '55',
          toPathAtCapture: '/articles/c',
        }),
      }),
    )
  })

  it('writes the snapshot when the row it updates has none (a pre-#178 row)', async () => {
    // Write-once, not never-write: a row that predates the column has no era to
    // protect, and the current move is the best information available.
    const { update } = await publish({
      data: { _status: 'published', slug: 'c' },
      doc: { id: 55, _status: 'published', slug: 'c' },
      existing: { docs: [{ id: 9 }] },
      originalDoc: { id: 55, _status: 'draft', slug: 'c' },
      publishedSlug: 'b',
    })

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ toPathAtCapture: '/articles/c' }),
      }),
    )
  })

  it('uses the bare path for pages', async () => {
    const { create } = await publish({
      collectionSlug: 'pages',
      data: { _status: 'published', slug: 'now' },
      doc: { id: 7, _status: 'published', slug: 'now' },
      originalDoc: { id: 7, _status: 'draft', slug: 'now' },
      publishedSlug: 'before',
    })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          from: '/before',
          // #150: a Page CAN have a subtree, so its row covers descendants.
          matchDescendants: true,
          to: {
            type: 'reference',
            reference: { relationTo: 'pages', value: 7 },
          },
          // #178. THE case the snapshot exists for: this is a prefix row, so
          // descendant URLs get rewritten through it.
          toPathAtCapture: '/now',
          toCollectionAtCapture: 'pages',
          toIdAtCapture: '7',
          type: '301',
        },
      }),
    )
  })

  /**
   * THE #150 regression, from the measured residue on issue #150
   * (comment 5530738984): a post placed at `work2/dup` renamed to `dup2` used
   * to write `from: /articles/…-dup`, leaving `/work2/…-dup` a hard 404.
   */
  it('keys the row on the placed path for a placed post, not on /articles', async () => {
    const { create } = await publish({
      data: { _status: 'published', slug: 'dup2' },
      doc: { id: 5, _status: 'published', path: 'work2/dup2', slug: 'dup2' },
      originalDoc: { id: 5, _status: 'draft', path: 'work2/dup', slug: 'dup2' },
      publishedPath: 'work2/dup',
      publishedSlug: 'dup',
    })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          from: '/work2/dup',
          matchDescendants: false,
          to: {
            type: 'reference',
            reference: { relationTo: 'posts', value: 5 },
          },
          toPathAtCapture: '/work2/dup2',
          toCollectionAtCapture: 'posts',
          toIdAtCapture: '5',
          type: '301',
        },
      }),
    )
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/work2/dup')
  })

  it('keys the row on the nested path for a nested page, not on the bare slug', async () => {
    const { create } = await publish({
      collectionSlug: 'pages',
      data: { _status: 'published', slug: 'bcore' },
      doc: { id: 7, _status: 'published', path: 'work/bcore', slug: 'bcore' },
      originalDoc: {
        id: 7,
        _status: 'draft',
        path: 'work/brytecore',
        slug: 'bcore',
      },
      publishedPath: 'work/brytecore',
      publishedSlug: 'brytecore',
    })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ from: '/work/brytecore' }),
      }),
    )
  })

  /**
   * A re-parent moves the URL without touching the slug. A slug-keyed writer
   * saw `from === to` and wrote nothing; a path-keyed one sees the move.
   */
  it('writes a row when only the parent moved and the slug did not', async () => {
    const { create } = await publish({
      collectionSlug: 'pages',
      data: { _status: 'published', slug: 'brytecore' },
      doc: {
        id: 7,
        _status: 'published',
        path: 'experience/brytecore',
        slug: 'brytecore',
      },
      originalDoc: {
        id: 7,
        _status: 'draft',
        path: 'work/brytecore',
        slug: 'brytecore',
      },
      publishedPath: 'work/brytecore',
      publishedSlug: 'brytecore',
    })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ from: '/work/brytecore' }),
      }),
    )
  })

  /**
   * #178. The snapshot is what makes a prefix row survive a SECOND move of its
   * own target, and it is only useful if it records the path the target is
   * being served at NOW — the path that descendant rows written from this
   * moment on will spell. `to` is a reference and will follow the document
   * away from this value; that divergence is the entire point.
   */
  it('snapshots the target’s NEW served path, not its old one (#178)', async () => {
    const { create } = await publish({
      collectionSlug: 'pages',
      data: { _status: 'published', slug: 'lab-kid' },
      doc: {
        id: 19,
        _status: 'published',
        path: 'lab-parent/lab-kid',
        slug: 'lab-kid',
      },
      originalDoc: {
        id: 19,
        _status: 'draft',
        path: 'lab-parent/lab-child',
        slug: 'lab-kid',
      },
      publishedPath: 'lab-parent/lab-child',
      publishedSlug: 'lab-child',
    })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          from: '/lab-parent/lab-child',
          matchDescendants: true,
          // Not `/lab-parent/lab-child` (where it WAS) and not whatever it
          // will be after the parent is renamed later — where it is now.
          toPathAtCapture: '/lab-parent/lab-kid',
        }),
      }),
    )
  })

  /**
   * The second #150 residue: un-placing clears `path`, so the article returns
   * to `/articles/<slug>` and the section URL it vacated used to 404. The slug
   * never moves, so a slug-keyed writer computed `from === to` and wrote
   * nothing — this is the case that proves `to` is read off the document and
   * not off its slug.
   */
  it('writes a row when a placed post is un-placed and the slug did not move', async () => {
    const { create } = await publish({
      data: { _status: 'published', parent: null, slug: 'dup' },
      doc: { id: 5, _status: 'published', path: null, slug: 'dup' },
      originalDoc: { id: 5, _status: 'draft', path: 'work2/dup', slug: 'dup' },
      publishedPath: 'work2/dup',
      publishedSlug: 'dup',
    })

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          from: '/work2/dup',
          matchDescendants: false,
          to: {
            type: 'reference',
            reference: { relationTo: 'posts', value: 5 },
          },
          // Un-placed, so the target is served from the archive again.
          toPathAtCapture: '/articles/dup',
          toCollectionAtCapture: 'posts',
          toIdAtCapture: '5',
          type: '301',
        },
      }),
    )
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/work2/dup')
  })

  it('falls back to the captured slug when no path was stashed', async () => {
    const harness = makeHarness()
    const req = harness.makeReq('old')
    // A stash written by a capture hook from before the path stash existed.
    Object.assign(harness.rawReq.context, {
      previousPublishedSlugs: { 'posts:55': 'old' },
    })

    await createPathRedirect({
      collection: { slug: 'posts' },
      context: harness.rawReq.context,
      doc: { id: 55, _status: 'published', slug: 'new' },
      operation: 'update',
      req,
    } as never)

    expect(harness.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ from: '/articles/old' }),
      }),
    )
  })

  it('ignores collections whose slug is not a public URL', async () => {
    const { create } = await publish({
      collectionSlug: 'categories',
      data: { _status: 'published', slug: 'design-systems' },
      doc: { id: 3, _status: 'published', slug: 'design-systems' },
      originalDoc: { id: 3, _status: 'published', slug: 'design' },
      publishedSlug: 'design',
    })

    expect(create).not.toHaveBeenCalled()
  })

  it('writes nothing on create', async () => {
    const harness = makeHarness()
    const req = harness.makeReq(null)

    await createPathRedirect({
      collection: { slug: 'posts' },
      context: {},
      doc: { id: 55, _status: 'published', slug: 'brand-new' },
      operation: 'create',
      req,
    } as never)

    expect(harness.create).not.toHaveBeenCalled()
  })

  it('honours context.disableSlugRedirect', async () => {
    const { create } = await publish({
      context: { disableSlugRedirect: true },
      data: { _status: 'published', slug: 'new' },
      doc: { id: 55, _status: 'published', slug: 'new' },
      originalDoc: { id: 55, _status: 'published', slug: 'old' },
      publishedSlug: 'old',
    })

    expect(create).not.toHaveBeenCalled()
  })

  it('honours context.disableRevalidate for the path purge only', async () => {
    const { create } = await publish({
      context: { disableRevalidate: true },
      data: { _status: 'published', slug: 'new' },
      doc: { id: 55, _status: 'published', slug: 'new' },
      originalDoc: { id: 55, _status: 'published', slug: 'old' },
      publishedSlug: 'old',
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('contains a purge throw: the row still lands and the log names the path, not a failed write', async () => {
    // #156. The purge sits inside the same `try` as the row write, so before
    // containment a `revalidatePath` throw was caught by that `catch` and
    // logged as "Failed to create redirect" — about a row that had already been
    // created — and, this being an `afterChange` inside the operation's
    // transaction, the row was rolled back with it. Both halves are asserted:
    // the write happened, and the message is about revalidation.
    mocks.revalidatePath.mockImplementation(() => {
      throw new Error('Invariant: static generation store missing')
    })

    const { create, logger } = await publish({
      data: { _status: 'published', slug: 'new-slug', slugLock: false },
      doc: { id: 55, _status: 'published', slug: 'new-slug' },
      originalDoc: { id: 55, _status: 'draft', slug: 'new-slug' },
      publishedSlug: 'old-slug',
    })

    expect(create).toHaveBeenCalledTimes(1)
    const [payload, message] = logger.error.mock.calls[0]
    expect(message).toContain('/articles/old-slug')
    expect(message).not.toContain('Failed to create redirect')
    expect((payload.err as Error).message).toContain(
      'static generation store missing',
    )
  })

  it('contains a redirect write failure when there is no shared transaction', async () => {
    const harness = makeHarness()
    const req = harness.makeReq('old')
    harness.findRedirects.mockRejectedValueOnce(new Error('db down') as never)
    const context: Record<string, unknown> = {}
    const doc = { id: 55, _status: 'published', slug: 'new' }

    await capturePublishedSlug({
      collection: { slug: 'posts' },
      context,
      data: { _status: 'published', slug: 'new' },
      operation: 'update',
      originalDoc: { id: 55, _status: 'published', slug: 'old' },
      req,
    } as never)

    await expect(
      createPathRedirect({
        collection: { slug: 'posts' },
        context,
        doc,
        operation: 'update',
        req,
      } as never),
    ).resolves.toBe(doc)
    expect(harness.logger.error).toHaveBeenCalled()
  })
})

/**
 * #582 acceptance: a published project's path change always leaves a
 * redirect from the old `/projects/<slug>`, including through an unpublish and
 * a republish under a new slug.
 */
describe('createPathRedirect for Projects (#582)', () => {
  beforeEach(() => {
    mocks.revalidatePath.mockReset()
  })

  it('redirects the old /projects/<slug> on a published rename', async () => {
    const { create } = await publish({
      collectionSlug: 'projects',
      data: { _status: 'published', slug: 'corvus-ai', slugLock: false },
      doc: { id: 9, _status: 'published', slug: 'corvus-ai' },
      originalDoc: { id: 9, _status: 'published', slug: 'corvus' },
      publishedSlug: 'corvus',
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'redirects',
        data: {
          from: '/projects/corvus',
          // A project has no subtree.
          matchDescendants: false,
          to: {
            type: 'reference',
            reference: { relationTo: 'projects', value: 9 },
          },
          toPathAtCapture: '/projects/corvus-ai',
          toCollectionAtCapture: 'projects',
          toIdAtCapture: '9',
          type: '301',
        },
      }),
    )
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/projects/corvus')
  })

  it('redirects the last published slug on an unpublish → republish rename', async () => {
    // Unpublished, then renamed and republished: there is no published row,
    // so the old URL comes from `lastPublishedSlug`.
    const { create } = await publish({
      collectionSlug: 'projects',
      data: { _status: 'published', slug: 'corvus-ai', slugLock: false },
      doc: { id: 9, _status: 'published', slug: 'corvus-ai' },
      // The latest version is a draft restored from an older one, so its
      // copy names a slug that was never the last served: only the main
      // table's value counts.
      lastPublishedSlug: 'corvus',
      originalDoc: {
        id: 9,
        _status: 'draft',
        lastPublishedSlug: 'older-than-corvus',
        slug: 'corvus-ai',
      },
      publishedSlug: null,
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          from: '/projects/corvus',
          to: {
            type: 'reference',
            reference: { relationTo: 'projects', value: 9 },
          },
        }),
      }),
    )
  })

  it('writes nothing when a republish keeps the slug', async () => {
    const { create, update } = await publish({
      collectionSlug: 'projects',
      data: { _status: 'published', slug: 'corvus' },
      doc: { id: 9, _status: 'published', slug: 'corvus' },
      lastPublishedSlug: 'corvus',
      originalDoc: { id: 9, _status: 'draft', slug: 'corvus' },
      publishedSlug: null,
    })

    expect(create).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('reads the stored row when the write was projected with select', async () => {
    // `payload.update({ select: { title: true } })`: Payload projects the
    // document before afterChange, so the hook gets no `_status` or `slug`.
    const harness = makeHarness()
    const req = harness.makeReq('corvus') as unknown as {
      context: Record<string, unknown>
      payload: Record<string, unknown>
    }
    req.payload.findByID = vi.fn(async () => ({
      id: 9,
      _status: 'published',
      slug: 'corvus-ai',
    }))
    const collection = { slug: 'projects' }
    await capturePublishedSlug({
      collection,
      context: req.context,
      data: { slug: 'corvus-ai', slugLock: false },
      operation: 'update',
      originalDoc: { id: 9, _status: 'published', slug: 'corvus' },
      req,
    } as never)
    await createPathRedirect({
      collection,
      context: req.context,
      doc: { id: 9, title: 'Corvus' },
      operation: 'update',
      req,
    } as never)

    expect(harness.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ from: '/projects/corvus' }),
      }),
    )
  })

  it('writes nothing for a projected DRAFT save, though the stored row is published', async () => {
    // Payload sets `data._status = 'draft'` on a draft save; the main row it
    // would re-read still says published, from the last publish.
    const harness = makeHarness()
    const req = harness.makeReq('corvus') as unknown as {
      context: Record<string, unknown>
      payload: Record<string, unknown>
    }
    req.payload.findByID = vi.fn(async () => ({
      id: 9,
      _status: 'published',
      slug: 'corvus',
    }))
    // A stale capture from an earlier write on the same request.
    req.context.previousPublishedPaths = { 'projects:9': '/projects/old' }
    await createPathRedirect({
      collection: { slug: 'projects' },
      context: req.context,
      data: { _status: 'draft', slug: 'corvus-ai' },
      doc: { id: 9, title: 'Corvus' },
      operation: 'update',
      req,
    } as never)

    expect(harness.create).not.toHaveBeenCalled()
    expect(harness.update).not.toHaveBeenCalled()
  })

  it('writes nothing on the first publish of a project', async () => {
    const { create } = await publish({
      collectionSlug: 'projects',
      data: { _status: 'published', slug: 'new' },
      doc: { id: 10, _status: 'published', slug: 'new' },
      originalDoc: { id: 10, _status: 'draft', slug: 'new' },
      publishedSlug: null,
    })

    expect(create).not.toHaveBeenCalled()
  })

  it('writes nothing while the project stays unpublished', async () => {
    const { create } = await publish({
      collectionSlug: 'projects',
      data: { _status: 'draft', slug: 'corvus-ai' },
      doc: { id: 9, _status: 'draft', slug: 'corvus-ai' },
      lastPublishedSlug: 'corvus',
      originalDoc: { id: 9, _status: 'draft', slug: 'corvus' },
      publishedSlug: null,
    })

    expect(create).not.toHaveBeenCalled()
  })
})
