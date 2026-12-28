// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type Deps,
  type Manifest,
  type ManifestEntry,
  type PruneKeep,
  applyPrune,
  backup,
  backupReport,
  CLOCK_MAX_GAP_HOURS,
  parseArgs,
  planPrune,
  PRUNE_MAX_SHARE,
  PRUNE_RETENTION_DAYS,
  pruneDeleteEnv,
  pruneRecordKey,
  pruneReport,
  PublicError,
  unreferencedClocks,
} from './media-backup'

/**
 * The 90-day prune of the media backup (#642): when a file's retention
 * starts and restarts, which copies a plan may name, and that nothing is
 * deleted outside an applied plan.
 *
 * @remarks No bucket is touched: R2 is an in-memory map, and the planner is
 * pure. The rule under test throughout is that every doubt keeps the copy.
 */

const ORIGIN = 'https://store.public.blob.vercel-storage.com'
const DAY = 8.64e7
const T0 = new Date('2026-09-01T10:23:00.000Z')
const after = (days: number, from: Date = T0) =>
  new Date(from.getTime() + days * DAY)

type BlobObject = { bytes: Buffer; contentType: string; etag: string }

const png = (text: string): BlobObject => ({
  bytes: Buffer.from(text),
  contentType: 'image/png',
  etag: createHash('md5').update(text).digest('hex'),
})

/** Blob and R2 in memory, with the semantics the backup relies on. */
function fakes(blob: Map<string, BlobObject>) {
  const bucket = new Map<string, Buffer>()
  const byUrl = (url: string) =>
    blob.get(decodeURIComponent(new URL(url).pathname.slice(1)))
  let headFails = false
  const deps: Deps = {
    async downloadPublic(url, dest) {
      const object = byUrl(url)
      if (!object) throw new Error('404')
      await writeFile(dest, object.bytes)
      return {
        etag: `"${object.etag}"`,
        sha256: createHash('sha256').update(object.bytes).digest('hex'),
        size: object.bytes.byteLength,
      }
    },
    async headPublic(url) {
      const object = byUrl(url)
      return object
        ? {
            contentType: object.contentType,
            etag: `"${object.etag}"`,
            lastModified: null,
            size: object.bytes.byteLength,
            status: 200,
          }
        : {
            contentType: null,
            etag: null,
            lastModified: null,
            size: null,
            status: 404,
          }
    },
    async r2Head(key) {
      if (headFails) throw new Error('R2 did not answer')
      const stored = bucket.get(key)
      return stored ? { metadata: {}, size: stored.byteLength } : null
    },
    async r2PutCreateOnly(key, file) {
      if (bucket.has(key)) return 'exists'
      bucket.set(key, await readFile(file))
      return 'created'
    },
  }
  return {
    bucket,
    deps,
    failHeads: (fails: boolean) => {
      headFails = fails
    },
  }
}

let workDir: string
beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'media-prune-test-'))
})
afterEach(async () => {
  await rm(workDir, { force: true, recursive: true })
})

const entryOf = (
  pathname: string,
  over: Partial<ManifestEntry> = {},
): ManifestEntry => ({
  contentType: 'image/png',
  etag: 'e1',
  key: `objects/${pathname}`,
  pathname,
  sha256: 'a'.repeat(64),
  size: 4,
  status: 'copied',
  uploadedAt: null,
  ...over,
})

const manifestOf = (over: Partial<Manifest> = {}): Manifest => ({
  entries: [entryOf('live.png')],
  generatedAt: T0.toISOString(),
  origin: ORIGIN,
  references: 1,
  version: 1,
  ...over,
})

describe('unreferencedClocks: when a file’s 90 days begin', () => {
  const gone = [entryOf('gone.png')]
  const previous = (over: Partial<Manifest> = {}) =>
    manifestOf({
      unreferenced: gone,
      unreferencedSince: { 'gone.png': T0.toISOString() },
      ...over,
    })

  it('starts at this run for a file a database named last run', () => {
    const now = after(1)
    const clocks = unreferencedClocks({
      now,
      previous: manifestOf({ entries: [entryOf('gone.png')] }),
      unreferenced: gone,
    })
    expect(clocks.get('gone.png')).toBe(now.toISOString())
  })

  it('keeps the recorded start across daily runs', () => {
    const clocks = unreferencedClocks({
      now: after(1),
      previous: previous(),
      unreferenced: gone,
    })
    expect(clocks.get('gone.png')).toBe(T0.toISOString())
  })

  it.each([
    ['there is no previous manifest', null],
    [
      'the previous manifest was written before clocks existed',
      previous({ unreferencedSince: undefined }),
    ],
    [
      'the previous manifest records no time for this file',
      previous({ unreferencedSince: { 'other.png': T0.toISOString() } }),
    ],
    [
      'the recorded time does not parse',
      previous({ unreferencedSince: { 'gone.png': 'ninety days ago' } }),
    ],
    [
      'the recorded time is in the future',
      previous({ unreferencedSince: { 'gone.png': after(30).toISOString() } }),
    ],
    [
      'the recorded time is not a string',
      previous({
        unreferencedSince: { 'gone.png': 0 } as unknown as Record<
          string,
          string
        >,
      }),
    ],
    ['the previous manifest is undated', previous({ generatedAt: '' })],
    [
      'the previous manifest is from the future',
      previous({ generatedAt: after(3).toISOString() }),
    ],
    [
      'the previous manifest listed the file as named',
      previous({ entries: [entryOf('gone.png')], unreferenced: [] }),
    ],
  ])('restarts when %s', (_, prior) => {
    const now = after(1)
    const clocks = unreferencedClocks({
      now,
      previous: prior,
      unreferenced: gone,
    })
    expect(clocks.get('gone.png')).toBe(now.toISOString())
  })

  it('restarts after a silence longer than the gap, and not at the gap itself', () => {
    const prior = previous({ generatedAt: after(10).toISOString() })
    const atGap = new Date(after(10).getTime() + CLOCK_MAX_GAP_HOURS * 3.6e6)
    expect(
      unreferencedClocks({ now: atGap, previous: prior, unreferenced: gone }),
    ).toEqual(new Map([['gone.png', T0.toISOString()]]))

    const past = new Date(atGap.getTime() + 1)
    expect(
      unreferencedClocks({ now: past, previous: prior, unreferenced: gone }),
    ).toEqual(new Map([['gone.png', past.toISOString()]]))
  })

  it('reads a pathname as an own key only', () => {
    const now = after(1)
    const odd = ['__proto__', 'constructor', 'toString'].map((pathname) =>
      entryOf(pathname),
    )
    const clocks = unreferencedClocks({
      now,
      previous: previous({ unreferenced: odd, unreferencedSince: {} }),
      unreferenced: odd,
    })
    expect([...clocks.values()]).toEqual(odd.map(() => now.toISOString()))
  })
})

describe('backup: the clock in the manifest', () => {
  const run = (
    deps: Deps,
    previous: Manifest | null,
    names: string[],
    now: Date,
  ) =>
    backup({
      deps,
      now,
      origin: ORIGIN,
      previous,
      references: names.map((pathname) => ({ pathname })),
      workDir,
    })

  it('records when a file stopped being named, and keeps that time while it stays unnamed', async () => {
    const { deps } = fakes(
      new Map([
        ['a.png', png('A')],
        ['b.png', png('B')],
      ]),
    )
    const first = await run(deps, null, ['a.png', 'b.png'], T0)
    expect(first.unreferencedSince).toBeUndefined()

    const dropped = await run(deps, first, ['b.png'], after(1))
    expect(dropped.unreferenced?.map((e) => e.pathname)).toEqual(['a.png'])
    expect(dropped.unreferencedSince).toEqual({
      'a.png': after(1).toISOString(),
    })

    let manifest = dropped
    for (let day = 2; day <= 5; day += 1) {
      manifest = await run(deps, manifest, ['b.png'], after(day))
    }
    expect(manifest.unreferencedSince).toEqual({
      'a.png': after(1).toISOString(),
    })
    // The entry itself is carried unchanged.
    expect(manifest.unreferenced).toEqual([first.entries[0]])
  })

  it('restarts the clock of a file that is named again, even for one run', async () => {
    const { deps } = fakes(
      new Map([
        ['a.png', png('A')],
        ['b.png', png('B')],
      ]),
    )
    const first = await run(deps, null, ['a.png', 'b.png'], T0)
    const dropped = await run(deps, first, ['b.png'], after(1))
    // A database restored to an earlier day names it again...
    const back = await run(deps, dropped, ['a.png', 'b.png'], after(60))
    expect(back.unreferenced).toBeUndefined()
    expect(back.unreferencedSince).toBeUndefined()
    // ...and it goes again: the 90 days start over.
    const again = await run(deps, back, ['b.png'], after(61))
    expect(again.unreferencedSince).toEqual({
      'a.png': after(61).toISOString(),
    })
  })
})

describe('backup: an entry whose copy was pruned', () => {
  /** `a.png` unnamed since day 1, carried to `day` with daily runs skipped. */
  const unnamedUntil = async (day: number) => {
    const made = fakes(
      new Map([
        ['a.png', png('A')],
        ['b.png', png('B')],
      ]),
    )
    const first = await backup({
      deps: made.deps,
      now: T0,
      origin: ORIGIN,
      previous: null,
      references: [{ pathname: 'a.png' }, { pathname: 'b.png' }],
      workDir,
    })
    const dropped = await backup({
      deps: made.deps,
      now: after(1),
      origin: ORIGIN,
      previous: first,
      references: [{ pathname: 'b.png' }],
      workDir,
    })
    // The last daily run before `day`, with the clock as the runs kept it.
    const previous: Manifest = {
      ...dropped,
      generatedAt: after(day - 1).toISOString(),
    }
    const next = () =>
      backup({
        deps: made.deps,
        now: after(day),
        origin: ORIGIN,
        previous,
        references: [{ pathname: 'b.png' }],
        workDir,
      })
    return { ...made, next }
  }

  it('is left out of the manifest once its retention has passed and R2 answers 404', async () => {
    const { bucket, next } = await unnamedUntil(1 + PRUNE_RETENTION_DAYS)
    bucket.delete('objects/a.png')
    const manifest = await next()
    expect(manifest.unreferenced).toBeUndefined()
    expect(manifest.unreferencedSince).toBeUndefined()
    expect(manifest.retired).toBe(1)
    expect(backupReport(manifest, 'manifests/x')[0]).toContain(
      '1 past retention and pruned, left out',
    )
  })

  it('is kept while its copy is still there', async () => {
    const { next } = await unnamedUntil(1 + PRUNE_RETENTION_DAYS)
    const manifest = await next()
    expect(manifest.unreferenced?.map((e) => e.key)).toEqual(['objects/a.png'])
    expect(manifest.retired).toBeUndefined()
  })

  it('is kept inside its retention even when the copy is gone: that is a loss, not a prune', async () => {
    const { bucket, next } = await unnamedUntil(PRUNE_RETENTION_DAYS)
    bucket.delete('objects/a.png')
    const manifest = await next()
    expect(manifest.unreferenced?.map((e) => e.key)).toEqual(['objects/a.png'])
    expect(manifest.retired).toBeUndefined()
  })

  it('is kept when R2 does not answer: a failed lookup proves nothing', async () => {
    const { bucket, failHeads, next } = await unnamedUntil(
      1 + PRUNE_RETENTION_DAYS,
    )
    bucket.delete('objects/a.png')
    failHeads(true)
    const manifest = await next()
    expect(manifest.unreferenced?.map((e) => e.pathname)).toEqual(['a.png'])
    expect(manifest.retired).toBeUndefined()
  })
})

describe('planPrune: which copies a plan may name', () => {
  const old = after(-PRUNE_RETENTION_DAYS).toISOString()
  /** A fresh manifest with one live file and the given unnamed ones. */
  const withUnnamed = (
    unreferenced: ManifestEntry[],
    since: Record<string, unknown>,
    over: Partial<Manifest> = {},
  ) =>
    manifestOf({
      unreferenced,
      unreferencedSince: since as Record<string, string>,
      ...over,
    })
  const listingOf = (manifest: Manifest, extra: string[] = []) => [
    ...[...manifest.entries, ...(manifest.unreferenced ?? [])].flatMap(
      (entry) => (entry.key ? [entry.key] : []),
    ),
    ...extra,
  ]
  const plan = (manifest: Manifest, listing = listingOf(manifest)) =>
    planPrune({ listing, manifest, maxShare: 1, now: T0 })

  it('names a copy unnamed for the full retention', () => {
    const manifest = withUnnamed([entryOf('gone.png')], { 'gone.png': old })
    expect(plan(manifest)).toEqual({
      candidates: [
        {
          key: 'objects/gone.png',
          pathname: 'gone.png',
          sha256: 'a'.repeat(64),
          since: old,
          size: 4,
        },
      ],
      kept: {
        'foreign-key': 0,
        'named-again': 0,
        'no-clock': 0,
        'no-copy': 0,
        'not-listed': 0,
        'shared-key': 0,
        young: 0,
      },
      refusal: null,
      stored: 2,
      unnamed: 0,
    })
  })

  it('names a changed file’s newest copy under versions/, by its own key', () => {
    const entry = entryOf('gone.png', { key: 'versions/gone.png/abc_123-x.y' })
    const result = plan(withUnnamed([entry], { 'gone.png': old }))
    expect(result.candidates.map((c) => c.key)).toEqual([
      'versions/gone.png/abc_123-x.y',
    ])
  })

  it('keeps a copy one millisecond short of the retention', () => {
    const almost = new Date(Date.parse(old) + 1).toISOString()
    const result = plan(
      withUnnamed([entryOf('gone.png')], { 'gone.png': almost }),
    )
    expect(result.candidates).toEqual([])
    expect(result.kept.young).toBe(1)
  })

  const keeps: [string, PruneKeep, ManifestEntry, Record<string, unknown>][] = [
    ['with no clock recorded', 'no-clock', entryOf('gone.png'), {}],
    [
      'whose clock does not parse',
      'no-clock',
      entryOf('gone.png'),
      { 'gone.png': 'long ago' },
    ],
    [
      'whose clock is in the future',
      'no-clock',
      entryOf('gone.png'),
      { 'gone.png': after(1).toISOString() },
    ],
    [
      'whose clock is not a string',
      'no-clock',
      entryOf('gone.png'),
      { 'gone.png': 0 },
    ],
    [
      'that records a loss, with no key',
      'no-copy',
      entryOf('gone.png', { key: null, status: 'error' }),
      { 'gone.png': old },
    ],
    [
      'with no recorded size to compare before deleting',
      'no-copy',
      entryOf('gone.png', { size: null }),
      { 'gone.png': old },
    ],
    [
      'whose key is another pathname’s',
      'foreign-key',
      entryOf('gone.png', { key: 'objects/other.png' }),
      { 'gone.png': old },
    ],
    [
      'whose key is a manifest',
      'foreign-key',
      entryOf('gone.png', {
        key: 'manifests/2026-09-01/media-manifest-2026-09-01T102300Z.json',
      }),
      { 'gone.png': old },
    ],
    [
      'whose key is a prune record',
      'foreign-key',
      entryOf('gone.png', { key: pruneRecordKey(T0) }),
      { 'gone.png': old },
    ],
    [
      'whose key reaches below its versions/ folder',
      'foreign-key',
      entryOf('gone.png', { key: 'versions/gone.png/a/b' }),
      { 'gone.png': old },
    ],
    [
      'whose pathname the backup would never have copied',
      'foreign-key',
      entryOf('a/../live.png', { key: 'objects/a/../live.png' }),
      { 'a/../live.png': old },
    ],
  ]
  it.each(keeps)('keeps a copy %s', (_, reason, entry, since) => {
    const result = plan(withUnnamed([entry], since))
    expect(result.candidates).toEqual([])
    expect(result.kept[reason]).toBe(1)
    expect(result.refusal).toBeNull()
  })

  it('never names a copy the newest manifest’s current entries name', () => {
    // Every way an unnamed entry past retention could point at a live copy.
    const live = [
      entryOf('live.png'),
      entryOf('changed.png', { key: 'versions/changed.png/e2' }),
      entryOf('kept.png', { status: 'retained' }),
      entryOf('failed.png', { status: 'error' }),
    ]
    const unreferenced = [
      // The same pathname in both lists.
      entryOf('live.png'),
      // Another pathname naming a live key.
      entryOf('ghost.png', { key: 'versions/changed.png/e2' }),
      entryOf('failed.png'),
      // And one honest candidate, to show the plan is not simply empty.
      entryOf('gone.png'),
    ]
    const manifest = manifestOf({
      entries: live,
      unreferenced,
      unreferencedSince: Object.fromEntries(
        unreferenced.map((entry) => [entry.pathname, old]),
      ),
    })
    const result = plan(manifest)
    const liveKeys = new Set(live.map((entry) => entry.key))
    expect(result.candidates.map((c) => c.key)).toEqual(['objects/gone.png'])
    expect(result.candidates.some((c) => liveKeys.has(c.key))).toBe(false)
    expect(result.kept['named-again']).toBe(2)
    expect(result.kept['foreign-key']).toBe(1)
  })

  it('keeps a copy two unnamed entries share', () => {
    // `versions/a/b` is pathname `a` at etag `b`; nothing else may claim it.
    const shared = [
      entryOf('a', { key: 'versions/a/b' }),
      entryOf('a2', { key: 'versions/a/b' }),
    ]
    const result = plan(withUnnamed(shared, { a: old, a2: old }))
    expect(result.candidates).toEqual([])
    expect(result.kept['shared-key'] + result.kept['foreign-key']).toBe(2)
  })

  it('keeps a copy the listing does not hold', () => {
    const manifest = withUnnamed([entryOf('gone.png')], { 'gone.png': old })
    const result = plan(manifest, ['objects/live.png'])
    expect(result.candidates).toEqual([])
    expect(result.kept['not-listed']).toBe(1)
  })

  it('counts stored objects no entry names, and never plans them', () => {
    const manifest = withUnnamed([entryOf('gone.png')], { 'gone.png': old })
    const result = plan(
      manifest,
      listingOf(manifest, [
        'objects/superseded.png',
        'versions/live.png/e0',
        // Not media at all: never counted, never planned.
        'manifests/2026-09-01/media-manifest-2026-09-01T102300Z.json',
        pruneRecordKey(T0),
      ]),
    )
    expect(result.stored).toBe(4)
    expect(result.unnamed).toBe(2)
    expect(result.candidates.map((c) => c.key)).toEqual(['objects/gone.png'])
  })

  describe('refuses the whole plan', () => {
    const honest = () => withUnnamed([entryOf('gone.png')], { 'gone.png': old })

    it.each([
      ['older than the check allows', after(-2).toISOString()],
      ['undated', ''],
      ['from the future', after(1).toISOString()],
    ])('when the newest manifest is %s', (_, generatedAt) => {
      const manifest = { ...honest(), generatedAt }
      const result = plan(manifest)
      expect(result.candidates).toEqual([])
      expect(result.refusal).toContain('older than 36 hours')
    })

    it('when the manifest is not a version it reads', () => {
      const manifest = { ...honest(), version: 2 } as unknown as Manifest
      expect(plan(manifest)).toMatchObject({
        candidates: [],
        refusal: 'the newest manifest is not one this version reads',
      })
    })

    it('when the listing lacks a copy a current entry names', () => {
      const result = plan(honest(), ['objects/gone.png'])
      expect(result.candidates).toEqual([])
      expect(result.refusal).toContain('the listing lacks a copy')
    })

    it('when it would delete more than the share one run may', () => {
      // 1 of 2 stored objects is 50%: over the default, inside a raised cap.
      const manifest = honest()
      const listing = listingOf(manifest)
      const capped = planPrune({ listing, manifest, now: T0 })
      expect(PRUNE_MAX_SHARE).toBe(0.2)
      expect(capped.candidates).toEqual([])
      expect(capped.refusal).toContain('1 of 2 stored objects')

      const raised = planPrune({ listing, manifest, maxShare: 0.5, now: T0 })
      expect(raised.refusal).toBeNull()
      expect(raised.candidates).toHaveLength(1)
    })
  })
})

describe('applyPrune: what an applied plan deletes', () => {
  const candidate = (key: string, size = 4) => ({
    key,
    pathname: key.replace(/^objects\//, ''),
    sha256: null,
    since: T0.toISOString(),
    size,
  })
  const planOf = (keys: string[], refusal: string | null = null) => ({
    candidates: keys.map((key) => candidate(key)),
    kept: {} as Record<PruneKeep, number>,
    refusal,
    stored: 10,
    unnamed: 0,
  })
  const bucketOf = (objects: Record<string, number>) => {
    const bucket = new Map(Object.entries(objects))
    const r2Delete = vi.fn(async (key: string) => {
      bucket.delete(key)
    })
    const r2Head = vi.fn(async (key: string) => {
      const size = bucket.get(key)
      return size === undefined ? null : { metadata: {}, size }
    })
    return { bucket, deps: { r2Delete, r2Head } }
  }

  it('deletes the planned copies and nothing else', async () => {
    const { bucket, deps } = bucketOf({
      'objects/a.png': 4,
      'objects/b.png': 4,
      'objects/live.png': 4,
    })
    const results = await applyPrune({
      deps,
      plan: planOf(['objects/a.png', 'objects/b.png']),
    })
    expect(results.map((r) => r.outcome)).toEqual(['deleted', 'deleted'])
    expect([...bucket.keys()]).toEqual(['objects/live.png'])
  })

  it('leaves a copy that is not as the manifest recorded it', async () => {
    const { bucket, deps } = bucketOf({ 'objects/a.png': 5 })
    const results = await applyPrune({
      deps,
      plan: planOf(['objects/a.png', 'objects/absent.png']),
    })
    expect(results.map((r) => r.outcome)).toEqual(['changed', 'changed'])
    expect(deps.r2Delete).not.toHaveBeenCalled()
    expect(bucket.has('objects/a.png')).toBe(true)
  })

  it('stops at the first failure and deletes no more', async () => {
    const { bucket, deps } = bucketOf({
      'objects/a.png': 4,
      'objects/b.png': 4,
      'objects/c.png': 4,
    })
    deps.r2Delete.mockImplementationOnce(async () => {
      throw new Error('R2 refused')
    })
    const results = await applyPrune({
      deps,
      plan: planOf(['objects/a.png', 'objects/b.png', 'objects/c.png']),
    })
    expect(results.map((r) => r.outcome)).toEqual([
      'error',
      'skipped',
      'skipped',
    ])
    expect(bucket.size).toBe(3)
    expect(deps.r2Delete).toHaveBeenCalledTimes(1)
  })

  it('deletes nothing for a refused plan, whatever it lists', async () => {
    const { bucket, deps } = bucketOf({ 'objects/a.png': 4 })
    const results = await applyPrune({
      deps,
      plan: planOf(['objects/a.png'], 'refused'),
    })
    expect(results.map((r) => r.outcome)).toEqual(['skipped'])
    expect(deps.r2Head).not.toHaveBeenCalled()
    expect(deps.r2Delete).not.toHaveBeenCalled()
    expect(bucket.size).toBe(1)
  })
})

describe('pruneReport: the public log', () => {
  it('prints counts and fixed text, never a pathname or a key', () => {
    const SECRET = 'private-client-logo'
    const manifest = manifestOf({
      unreferenced: [entryOf(`${SECRET}.png`), entryOf(`${SECRET}-2.png`)],
      unreferencedSince: {
        [`${SECRET}.png`]: after(-PRUNE_RETENTION_DAYS).toISOString(),
        [`${SECRET}-2.png`]: after(-1).toISOString(),
      },
    })
    const plan = planPrune({
      listing: [
        'objects/live.png',
        `objects/${SECRET}.png`,
        `objects/${SECRET}-2.png`,
      ],
      manifest,
      maxShare: 1,
      now: T0,
    })
    expect(plan.candidates).toHaveLength(1)
    const key = `manifests/2026-09-01/${SECRET}.json`
    const lines = [
      ...pruneReport(plan, key),
      ...pruneReport(plan, key, [{ outcome: 'deleted' }]),
      ...pruneReport({ ...plan, candidates: [], refusal: 'no' }, key),
    ]
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(lines[0]).toContain('1 of 3 stored objects past 90 days unnamed')
    expect(lines).toContain('  kept, young: 1')
    expect(lines).toContain(
      '  Nothing deleted. To delete these: prune --apply --expect 1',
    )
    expect(lines.join('\n')).toContain('Media prune applied: 1 deleted')
    expect(lines).toContain('  REFUSED: no')
  })
})

describe('prune on the command line', () => {
  it('only plans unless --apply names the count the plan printed', () => {
    expect(parseArgs(['prune', '--out', 'dir'])).toEqual({
      command: 'prune',
      dryRun: false,
      out: 'dir',
      sources: [],
    })
    expect(
      parseArgs(['prune', '--out', 'dir', '--apply', '--expect', '3']),
    ).toMatchObject({ apply: true, expect: 3 })
    expect(parseArgs(['prune', '--max-share', '0.5'])).toMatchObject({
      maxShare: 0.5,
    })
  })

  it.each([
    [['prune', '--apply']],
    [['prune', '--expect', '3']],
    [['prune', '--apply', '--expect', 'all']],
    [['prune', '--apply', '--expect', '-1']],
    [['prune', '--apply', '--expect', '1.5']],
    [['prune', '--dry-run']],
    [['prune', '--refs', 'refs.jsonl']],
    [['prune', '--max-share', '0']],
    [['prune', '--max-share', '1.5']],
    [['prune', '--max-share', 'half']],
    [['backup', '--apply', '--expect', '1']],
    [['check', '--max-share', '0.5']],
    [['seed', '--expect', '1']],
  ])('refuses %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(PublicError)
  })

  it('takes the delete credential from its own variables only', () => {
    const env = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv
    const backupOnly = {
      AWS_ACCESS_KEY_ID: 'backup-id',
      AWS_SECRET_ACCESS_KEY: 'backup-secret',
    }
    expect(() => pruneDeleteEnv(env(backupOnly))).toThrow(PublicError)
    expect(() =>
      pruneDeleteEnv(
        env({ ...backupOnly, MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'id' }),
      ),
    ).toThrow('nothing was deleted')
    expect(
      pruneDeleteEnv(
        env({
          ...backupOnly,
          AWS_ENDPOINT_URL: 'https://example.test',
          MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'prune-id',
          MEDIA_PRUNE_R2_SECRET_ACCESS_KEY: 'prune-secret',
        }),
      ),
    ).toMatchObject({
      AWS_ACCESS_KEY_ID: 'prune-id',
      AWS_ENDPOINT_URL: 'https://example.test',
      AWS_SECRET_ACCESS_KEY: 'prune-secret',
    })
  })

  it('writes its record beside the manifests, in a prefix no lifecycle rule names', () => {
    expect(pruneRecordKey(new Date('2026-12-28T17:05:09.123Z'))).toBe(
      'prunes/2026-12-28/media-prune-2026-12-28T170509Z.json',
    )
  })
})
