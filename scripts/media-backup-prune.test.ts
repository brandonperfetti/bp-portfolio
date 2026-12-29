// @vitest-environment node
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type Deps,
  type Manifest,
  type ManifestEntry,
  type PruneKeep,
  type Reference,
  applyPrune,
  backup,
  backupReport,
  CLOCK_MAX_GAP_HOURS,
  loadPruneDelete,
  parseArgs,
  planPrune,
  PRUNE_MAX_SHARE,
  PRUNE_RETENTION_DAYS,
  prune,
  type PruneDeps,
  pruneDeleteEnv,
  prunePlanId,
  pruneRecordKey,
  pruneReport,
  PublicError,
  unreferencedClocks,
} from './media-backup'
import { r2Delete } from './media-backup-prune-delete'

/**
 * The 90-day prune of the media backup (#642): when a file's retention
 * starts and restarts, which copies a plan may name, and that nothing is
 * deleted outside an applied plan.
 *
 * @remarks No bucket is touched: R2 is an in-memory map, and the planner is
 * pure. The rule under test throughout is that every doubt keeps the copy.
 */

const ORIGIN = 'https://store.public.blob.vercel-storage.com'
/** A child environment from a few variables: the real type requires NODE_ENV. */
const envOf = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv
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
    [
      'the previous manifest listed the file as named and as unnamed',
      previous({ entries: [entryOf('gone.png')] }),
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
      '1 past retention with no copy left, left out',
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

  /** One run with a handwritten previous manifest, naming only `b.png`. */
  const runAfter = (deps: Deps, previous: Manifest, day: number) =>
    backup({
      deps,
      now: after(day),
      origin: ORIGIN,
      previous,
      references: [{ pathname: 'b.png' }],
      workDir,
    })
  const carrying = (entry: ManifestEntry, day: number) =>
    manifestOf({
      entries: [],
      generatedAt: after(day).toISOString(),
      unreferenced: [entry],
      unreferencedSince: { [entry.pathname]: T0.toISOString() },
    })

  it('is kept while the file’s earlier bytes are still stored: a returning row must not be handed them', async () => {
    // `a.png` changed once: its newest copy went to versions/, and its first
    // bytes stay at objects/a.png, which no entry names.
    const { bucket, deps } = fakes(new Map([['b.png', png('B')]]))
    bucket.set('objects/a.png', Buffer.from('OLD1'))
    const entry = entryOf('a.png', { key: 'versions/a.png/e2' })

    const kept = await runAfter(deps, carrying(entry, 100), 101)
    expect(kept.unreferenced).toEqual([entry])
    expect(kept.retired).toBeUndefined()

    // A row names it again while its store answers 404: the recorded loss,
    // never the older first copy.
    const back = await backup({
      deps,
      now: after(102),
      origin: ORIGIN,
      previous: kept,
      references: [{ pathname: 'a.png' }, { pathname: 'b.png' }],
      workDir,
    })
    const returned = back.entries.find((e) => e.pathname === 'a.png')
    expect(returned).toMatchObject({ key: null, status: 'error' })

    // With no copy of the file left at all, there is nothing to map.
    bucket.delete('objects/a.png')
    const left = await runAfter(deps, kept, 102)
    expect(left.unreferenced).toBeUndefined()
    expect(left.retired).toBe(1)
  })

  it('is kept when only the lookup of its first copy fails', async () => {
    // The recorded copy answers 404; whether the first copy is there is
    // not known, so the entry stays.
    const { deps } = fakes(new Map([['b.png', png('B')]]))
    const entry = entryOf('a.png', { key: 'versions/a.png/e2' })
    const heads: string[] = []
    const flaky: Deps = {
      ...deps,
      r2Head: (key) => {
        heads.push(key)
        return key === 'objects/a.png'
          ? Promise.reject(new Error('no answer'))
          : deps.r2Head(key)
      },
    }
    const manifest = await runAfter(flaky, carrying(entry, 100), 101)
    expect(heads).toEqual(
      expect.arrayContaining(['versions/a.png/e2', 'objects/a.png']),
    )
    expect(manifest.unreferenced).toEqual([entry])
    expect(manifest.retired).toBeUndefined()
  })

  it('is kept when it records a loss, and no copy is looked for', async () => {
    const { deps } = fakes(new Map([['b.png', png('B')]]))
    const heads: unknown[] = []
    const watched: Deps = {
      ...deps,
      r2Head: (key) => {
        heads.push(key)
        return deps.r2Head(key)
      },
    }
    const lost = entryOf('a.png', { key: null, status: 'error' })
    const manifest = await runAfter(watched, carrying(lost, 100), 101)
    expect(manifest.unreferenced).toEqual([lost])
    expect(manifest.retired).toBeUndefined()
    expect(heads).not.toContain(null)
    expect(heads).not.toContain('objects/a.png')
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
  const plan = (
    manifest: Manifest,
    listing = listingOf(manifest),
    sizes?: Record<string, number>,
  ) =>
    planPrune({
      listing,
      manifest,
      maxShare: 1,
      now: T0,
      ...(sizes ? { sizes: new Map(Object.entries(sizes)) } : {}),
    })

  it('names a copy unnamed for the full retention', () => {
    const manifest = withUnnamed([entryOf('gone.png')], { 'gone.png': old })
    expect(plan(manifest)).toEqual({
      candidates: [
        {
          key: 'objects/gone.png',
          pathname: 'gone.png',
          recorded: true,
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
        'other-copies': 0,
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

  it.each([
    [
      'the newest copy of a file whose first bytes are still stored',
      'versions/gone.png/e2',
      'objects/gone.png',
    ],
    [
      'the first copy of a file with a later copy stored',
      'objects/gone.png',
      'versions/gone.png/e2',
    ],
    ['one of two later copies', 'versions/gone.png/e2', 'versions/gone.png/e1'],
  ])('prunes %s together with it, the other copy first', (_, key, other) => {
    // The recorded copy goes last: an apply stopped part way leaves the copy
    // the manifest names, never the other bytes as the file's only backup.
    const manifest = withUnnamed([entryOf('gone.png', { key })], {
      'gone.png': old,
    })
    const result = plan(manifest, listingOf(manifest, [other]), { [other]: 7 })
    expect(result.candidates).toEqual([
      {
        key: other,
        pathname: 'gone.png',
        recorded: false,
        sha256: null,
        since: old,
        size: 7,
      },
      {
        key,
        pathname: 'gone.png',
        recorded: true,
        sha256: 'a'.repeat(64),
        since: old,
        size: 4,
      },
    ])
    expect(result.kept['other-copies']).toBe(0)
    expect(result.unnamed).toBe(1)
  })

  it('names every other copy of a changed file, in key order', () => {
    const manifest = withUnnamed(
      [entryOf('gone.png', { key: 'versions/gone.png/e3' })],
      { 'gone.png': old },
    )
    const others = ['versions/gone.png/e2', 'objects/gone.png']
    const result = plan(
      manifest,
      listingOf(manifest, others),
      Object.fromEntries(others.map((key) => [key, 4])),
    )
    expect(result.candidates.map((c) => [c.key, c.recorded])).toEqual([
      ['objects/gone.png', false],
      ['versions/gone.png/e2', false],
      ['versions/gone.png/e3', true],
    ])
  })

  it.each([
    ['the listing gives no size for another copy', {}],
    ['the listing gives a size that is no byte count', { other: -1 }],
    ['the listing gives a fractional size', { other: 1.5 }],
  ])('keeps a changed file whole when %s', (_, given) => {
    const other = 'objects/gone.png'
    const manifest = withUnnamed(
      [entryOf('gone.png', { key: 'versions/gone.png/e2' })],
      { 'gone.png': old },
    )
    const sizes: Record<string, number> =
      'other' in given ? { [other]: given.other as number } : {}
    const result = plan(manifest, listingOf(manifest, [other]), sizes)
    expect(result.candidates).toEqual([])
    expect(result.kept['other-copies']).toBe(1)
  })

  it('keeps a changed file whole when an entry names its other copy', () => {
    // `ghost.png` claims a key of `gone.png`'s: neither may be planned.
    const manifest = withUnnamed(
      [
        entryOf('gone.png', { key: 'versions/gone.png/e2' }),
        entryOf('ghost.png', { key: 'objects/gone.png' }),
      ],
      { 'ghost.png': old, 'gone.png': old },
    )
    const result = plan(manifest, listingOf(manifest), {
      'objects/gone.png': 4,
    })
    expect(result.candidates).toEqual([])
    expect(result.kept['other-copies']).toBe(1)
    expect(result.kept['foreign-key']).toBe(1)
  })

  it('keeps every copy of a changed file still inside its retention', () => {
    const almost = new Date(Date.parse(old) + 1).toISOString()
    const manifest = withUnnamed(
      [entryOf('gone.png', { key: 'versions/gone.png/e2' })],
      { 'gone.png': almost },
    )
    const result = plan(manifest, listingOf(manifest, ['objects/gone.png']), {
      'objects/gone.png': 4,
    })
    expect(result.candidates).toEqual([])
    expect(result.kept.young).toBe(1)
  })

  it('keeps every copy of a changed file a current entry names again', () => {
    const manifest = manifestOf({
      entries: [
        entryOf('live.png'),
        entryOf('gone.png', { key: 'versions/gone.png/e3' }),
      ],
      unreferenced: [entryOf('gone.png', { key: 'versions/gone.png/e2' })],
      unreferencedSince: { 'gone.png': old },
    })
    const result = plan(manifest, listingOf(manifest, ['objects/gone.png']), {
      'objects/gone.png': 4,
    })
    expect(result.candidates).toEqual([])
    expect(result.kept['named-again']).toBe(1)
  })

  it('does not take another pathname’s copies for this file’s', () => {
    // `versions/gone.png/x/e1` is a copy of `gone.png/x`; `objects/gone.png2`
    // is another file.
    const manifest = withUnnamed([entryOf('gone.png')], { 'gone.png': old })
    const result = plan(
      manifest,
      listingOf(manifest, ['versions/gone.png/x/e1', 'objects/gone.png2']),
    )
    expect(result.candidates.map((c) => c.key)).toEqual(['objects/gone.png'])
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

    it.each([
      ['its entries are not a list', { entries: {} }],
      ['its unreferenced entries are not a list', { unreferenced: {} }],
    ])('when %s', (_, shape) => {
      const manifest = { ...honest(), ...shape } as unknown as Manifest
      expect(
        planPrune({
          listing: ['objects/live.png', 'objects/gone.png'],
          manifest,
          maxShare: 1,
          now: T0,
        }),
      ).toMatchObject({
        candidates: [],
        refusal: 'the newest manifest is not one this version reads',
      })
    })

    it('when the listing lacks a copy a current entry names', () => {
      const result = plan(honest(), ['objects/gone.png'])
      expect(result.candidates).toEqual([])
      expect(result.refusal).toContain('the listing lacks a copy')
    })

    it('when the listing lacks the copy a current error entry still carries', () => {
      // A file the store would not serve keeps its last good copy's key.
      const manifest = withUnnamed(
        [entryOf('gone.png')],
        { 'gone.png': old },
        { entries: [entryOf('live.png', { status: 'error' })] },
      )
      expect(plan(manifest, ['objects/gone.png'])).toMatchObject({
        candidates: [],
        refusal:
          'the listing lacks a copy the newest manifest names: it is cut short, or the backup is broken',
      })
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
  const candidate = (
    key: string,
    size = 4,
    pathname = key.replace(/^objects\//, ''),
    recorded = true,
  ) => ({
    key,
    pathname,
    recorded,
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

  describe('a changed file’s copies', () => {
    /** `a.png` with its earlier bytes and its recorded copy, then `b.png`. */
    const changedPlan = () => ({
      ...planOf([]),
      candidates: [
        candidate('objects/a.png', 3, 'a.png', false),
        candidate('versions/a.png/e2', 4, 'a.png'),
        candidate('objects/b.png'),
      ],
    })
    const stored = () =>
      bucketOf({
        'objects/a.png': 3,
        'objects/b.png': 4,
        'objects/live.png': 4,
        'versions/a.png/e2': 4,
      })

    it('go together, the recorded copy last', async () => {
      const { bucket, deps } = stored()
      const results = await applyPrune({ deps, plan: changedPlan() })
      expect(results).toEqual([
        { key: 'objects/a.png', outcome: 'deleted' },
        { key: 'versions/a.png/e2', outcome: 'deleted' },
        { key: 'objects/b.png', outcome: 'deleted' },
      ])
      expect(deps.r2Delete.mock.calls.map(([key]) => key)).toEqual([
        'objects/a.png',
        'versions/a.png/e2',
        'objects/b.png',
      ])
      expect([...bucket.keys()]).toEqual(['objects/live.png'])
    })

    it.each([
      ['an earlier copy differs', 'objects/a.png', 9],
      ['an earlier copy is already gone', 'objects/a.png', null],
      ['the recorded copy differs', 'versions/a.png/e2', 9],
    ])(
      'are all left alone when %s, and the next file still goes',
      async (_, key, size) => {
        const { bucket, deps } = stored()
        if (size === null) bucket.delete(key)
        else bucket.set(key, size)
        const results = await applyPrune({ deps, plan: changedPlan() })
        expect(results.map((r) => r.outcome)).toEqual([
          'changed',
          'changed',
          'deleted',
        ])
        expect(deps.r2Delete.mock.calls.map(([k]) => k)).toEqual([
          'objects/b.png',
        ])
        expect(bucket.has('versions/a.png/e2')).toBe(true)
      },
    )

    it('keep the recorded copy when deleting an earlier one fails', async () => {
      const { bucket, deps } = stored()
      deps.r2Delete.mockImplementationOnce(async () => {
        throw new Error('R2 refused')
      })
      const results = await applyPrune({ deps, plan: changedPlan() })
      expect(results).toEqual([
        { key: 'objects/a.png', outcome: 'error' },
        { key: 'versions/a.png/e2', outcome: 'skipped' },
        { key: 'objects/b.png', outcome: 'skipped' },
      ])
      expect(bucket.has('versions/a.png/e2')).toBe(true)
      expect(bucket.has('objects/b.png')).toBe(true)
    })

    it('are none of them deleted when a lookup fails', async () => {
      const { bucket, deps } = stored()
      deps.r2Head.mockImplementationOnce(async () => ({
        metadata: {},
        size: 3,
      }))
      deps.r2Head.mockImplementationOnce(async () => {
        throw new Error('R2 did not answer')
      })
      const results = await applyPrune({ deps, plan: changedPlan() })
      expect(results).toEqual([
        { key: 'objects/a.png', outcome: 'skipped' },
        { key: 'versions/a.png/e2', outcome: 'error' },
        { key: 'objects/b.png', outcome: 'skipped' },
      ])
      expect(deps.r2Delete).not.toHaveBeenCalled()
      expect(bucket.size).toBe(4)
    })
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
  const key = `manifests/2026-09-01/${SECRET}.json`

  it('prints counts, opaque ids and fixed text, never a pathname or a key', () => {
    expect(plan.candidates).toHaveLength(1)
    const id = prunePlanId(plan, key)
    expect(id).toMatch(/^1-[0-9a-f]{12}$/)
    const lines = [
      ...pruneReport(plan, key),
      ...pruneReport(plan, key, [{ outcome: 'deleted' }]),
    ]
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(lines[0]).toContain('1 of 3 stored objects past 90 days unnamed')
    expect(lines).toContain('  kept, young: 1')
    expect(lines).toContain(
      `  Nothing deleted. To delete these: prune --apply --expect ${id}`,
    )
    expect(lines.join('\n')).toContain('Media prune applied: 1 deleted')
  })

  it('says a refused plan is refused, and claims no count for it', () => {
    const lines = pruneReport({ ...plan, candidates: [], refusal: 'no' }, key)
    expect(lines[0]).toMatch(/: refused\. 3 stored objects, 0 that no entry/)
    expect(lines.join('\n')).not.toContain('past 90 days')
    expect(lines.join('\n')).not.toContain('--expect')
    expect(lines.at(-1)).toBe('  REFUSED: no')
    expect(lines.join('\n')).not.toContain(SECRET)
  })
})

describe('prunePlanId: what an apply is bound to', () => {
  const base = {
    kept: {} as Record<PruneKeep, number>,
    refusal: null,
    stored: 9,
    unnamed: 0,
  }
  const candidate = (key: string) => ({
    key,
    pathname: key,
    recorded: true,
    sha256: null,
    since: T0.toISOString(),
    size: 1,
  })
  const of = (keys: string[], manifestKey = 'manifests/a') =>
    prunePlanId({ ...base, candidates: keys.map(candidate) }, manifestKey)

  it('is the same for the same set, whatever its order', () => {
    expect(of(['objects/a', 'objects/b'])).toBe(of(['objects/b', 'objects/a']))
  })

  it('changes with a planned copy’s size', () => {
    const plan = { ...base, candidates: [candidate('objects/a')] }
    const resized = {
      ...base,
      candidates: [{ ...candidate('objects/a'), size: 2 }],
    }
    expect(prunePlanId(plan, 'manifests/a')).not.toBe(
      prunePlanId(resized, 'manifests/a'),
    )
  })

  it('changes with the set, its size or the manifest it was read from', () => {
    const ids = new Set([
      of(['objects/a', 'objects/b']),
      of(['objects/a', 'objects/c']),
      of(['objects/a']),
      of(['objects/a', 'objects/b'], 'manifests/b'),
      of([]),
    ])
    expect(ids.size).toBe(5)
  })
})

describe('prune on the command line', () => {
  it('only plans unless --apply names the id the plan printed', () => {
    expect(parseArgs(['prune', '--out', 'dir'])).toEqual({
      command: 'prune',
      dryRun: false,
      out: 'dir',
      sources: [],
    })
    expect(
      parseArgs([
        'prune',
        '--out',
        'dir',
        '--apply',
        '--expect',
        '3-0123456789ab',
      ]),
    ).toMatchObject({ apply: true, expect: '3-0123456789ab' })
    expect(parseArgs(['prune', '--max-share', '0.5'])).toMatchObject({
      maxShare: 0.5,
    })
    expect(
      parseArgs([
        'prune',
        '--apply',
        '--expect',
        '3-0123456789ab',
        '--refs',
        'prod.jsonl',
        '--refs',
        'staging.jsonl',
      ]),
    ).toMatchObject({
      apply: true,
      sources: [{ file: 'prod.jsonl' }, { file: 'staging.jsonl' }],
    })
  })

  it.each([
    [['prune', '--apply']],
    [['prune', '--expect', '3-0123456789ab']],
    [['prune', '--apply', '--expect', '3']],
    [['prune', '--apply', '--expect', 'all']],
    [['prune', '--apply', '--expect', '-1-0123456789ab']],
    [['prune', '--apply', '--expect', '3-0123456789AB']],
    [['prune', '--apply', '--expect', '3-0123456789abc']],
    [['prune', '--dry-run']],
    [['prune', '--refs', 'refs.jsonl']],
    [['prune', '--max-share', '0']],
    [['prune', '--max-share', '1.5']],
    [['prune', '--max-share', 'half']],
    [['backup', '--apply', '--expect', '1-0123456789ab']],
    [['check', '--max-share', '0.5']],
    [['seed', '--expect', '1-0123456789ab']],
  ])('refuses %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(PublicError)
  })

  const env = envOf
  const backupOnly = {
    AWS_ACCESS_KEY_ID: 'backup-id',
    AWS_SECRET_ACCESS_KEY: 'backup-secret',
  }

  it('takes the delete credential from its own variables only', () => {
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

  it('refuses the key pair already in the AWS variables', () => {
    expect(() =>
      pruneDeleteEnv(
        env({
          ...backupOnly,
          MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'backup-id',
          MEDIA_PRUNE_R2_SECRET_ACCESS_KEY: 'backup-secret',
        }),
      ),
    ).toThrow('it must be its own; nothing was deleted')
  })

  it('refuses when the reading pair is not in AWS_ACCESS_KEY_ID: there is nothing to tell the prune’s pair from', () => {
    const readings: Record<string, string>[] = [{}, { AWS_ACCESS_KEY_ID: '' }]
    for (const reading of readings) {
      expect(() =>
        pruneDeleteEnv(
          envOf({
            ...reading,
            MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'backup-id',
            MEDIA_PRUNE_R2_SECRET_ACCESS_KEY: 'backup-secret',
          }),
        ),
      ).toThrow("needs the backup's key pair in AWS_ACCESS_KEY_ID")
    }
  })

  it('names the plan record and the result record by the run’s time', () => {
    const at = new Date('2026-12-28T17:05:09.123Z')
    expect(pruneRecordKey(at)).toBe(
      'prunes/2026-12-28/media-prune-2026-12-28T170509Z.json',
    )
    expect(pruneRecordKey(at, 'result')).toBe(
      'prunes/2026-12-28/media-prune-2026-12-28T170509Z-result.json',
    )
  })
})

describe('prune: the command, end to end against an in-memory bucket', () => {
  const MANIFEST_KEY =
    'manifests/2026-09-01/media-manifest-2026-09-01T102300Z.json'
  const OLD = after(-PRUNE_RETENTION_DAYS).toISOString()
  const PRUNE_ENV = envOf({
    AWS_ACCESS_KEY_ID: 'backup-id',
    AWS_SECRET_ACCESS_KEY: 'backup-secret',
    MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'prune-id',
    MEDIA_PRUNE_R2_SECRET_ACCESS_KEY: 'prune-secret',
  })

  /** `live` named files and `gone` files unnamed for the full retention. */
  const bucketOf = (
    live: number,
    gone: number,
    over: Partial<Manifest> = {},
  ) => {
    const names = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}.png`)
    const unreferenced = names('private-gone', gone).map((n) => entryOf(n))
    const manifest = manifestOf({
      entries: names('live', live).map((n) => entryOf(n)),
      ...(gone > 0
        ? {
            unreferenced,
            unreferencedSince: Object.fromEntries(
              unreferenced.map((entry) => [entry.pathname, OLD]),
            ),
          }
        : {}),
      ...over,
    })
    const objects = new Map(
      [...manifest.entries, ...unreferenced].map((entry) => [
        entry.key as string,
        4,
      ]),
    )
    const calls: string[] = []
    const puts = new Map<string, Record<string, unknown>>()
    const putFiles = new Map<string, string>()
    // What the databases name now: the live files only.
    const refs: Reference[] = manifest.entries.map((entry) => ({
      pathname: entry.pathname,
    }))
    const deleteEnvs: NodeJS.ProcessEnv[] = []
    const state = {
      afterManifestRead: null as (() => void) | null,
      failDelete: null as string | null,
      manifest: { key: MANIFEST_KEY, manifest } as {
        key: string
        manifest: Manifest
      } | null,
      put: (_key: string): 'created' | 'exists' | 'throw' => 'created',
    }
    const deps: PruneDeps = {
      async latestManifest() {
        calls.push('manifest')
        const answer = state.manifest
        state.afterManifestRead?.()
        return answer
      },
      async listObjects(prefix) {
        calls.push(`list ${prefix}`)
        return [...objects]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, size]) => ({ key, size }))
      },
      async loadDelete(deleteEnv) {
        calls.push('load-delete')
        deleteEnvs.push(deleteEnv)
        return async (key) => {
          calls.push(`delete ${key}`)
          if (key === state.failDelete) throw new Error(`cannot delete ${key}`)
          objects.delete(key)
        }
      },
      async r2Head(key) {
        const size = objects.get(key)
        return size === undefined ? null : { metadata: {}, size }
      },
      async r2PutCreateOnly(key, file) {
        calls.push(`put ${key}`)
        const answer = state.put(key)
        if (answer === 'throw') throw new Error(`cannot put ${key}`)
        if (answer === 'exists') return 'exists'
        putFiles.set(key, file)
        puts.set(key, JSON.parse(await readFile(file, 'utf8')))
        return 'created'
      },
    }
    const lines: string[] = []
    const run = (
      options: {
        apply?: true
        env?: NodeJS.ProcessEnv
        expect?: string
        maxShare?: number
        out?: string | null
        references?: Reference[] | null
      } = {},
    ) =>
      prune({
        ...(options.apply ? { apply: true as const } : {}),
        ...(options.apply && options.references !== null
          ? { references: options.references ?? refs }
          : {}),
        deps,
        env: options.env ?? PRUNE_ENV,
        ...(options.expect === undefined ? {} : { expect: options.expect }),
        log: (line) => lines.push(line),
        ...(options.maxShare === undefined
          ? {}
          : { maxShare: options.maxShare }),
        now: T0,
        ...(options.out === null ? {} : { out: options.out ?? workDir }),
      })
    /** The id a plan-only run prints. */
    const planned = async () => {
      expect(await run()).toBe(0)
      const id = /--expect (\d+-[0-9a-f]{12})$/.exec(lines.at(-1) ?? '')?.[1]
      expect(id).toBeDefined()
      calls.length = 0
      lines.length = 0
      return id as string
    }
    const wrote = () =>
      calls.filter((c) => c.startsWith('put') || c.startsWith('delete'))
    return {
      calls,
      deleteEnvs,
      lines,
      objects,
      planned,
      putFiles,
      puts,
      refs,
      run,
      state,
      wrote,
    }
  }
  const localJson = async (name: string) =>
    JSON.parse(await readFile(path.join(workDir, name), 'utf8')) as {
      candidates: { key: string }[]
      id: string
      results?: { key: string; outcome: string }[]
    }

  it('plans without writing to the bucket or loading the delete', async () => {
    const { calls, lines, objects, run } = bucketOf(9, 2)
    expect(await run()).toBe(0)
    expect(calls).toEqual(['manifest', 'list objects/', 'list versions/'])
    expect(objects.size).toBe(11)
    const plan = await localJson('prune-plan.json')
    expect(plan.candidates.map((c) => c.key)).toEqual([
      'objects/private-gone-1.png',
      'objects/private-gone-2.png',
    ])
    expect(lines.at(-1)).toBe(
      `  Nothing deleted. To delete these: prune --apply --expect ${plan.id}`,
    )
    expect(lines.join('\n')).not.toContain('private-gone')
  })

  it('applies the plan it printed: record first, then the delete under the prune’s own pair, then the result', async () => {
    const { calls, deleteEnvs, lines, objects, planned, putFiles, puts, run } =
      bucketOf(9, 2)
    const id = await planned()
    expect(await run({ apply: true, expect: id })).toBe(0)

    const planKey = pruneRecordKey(T0)
    const resultKey = pruneRecordKey(T0, 'result')
    expect(calls).toEqual([
      'manifest',
      'list objects/',
      'list versions/',
      'manifest',
      `put ${planKey}`,
      'load-delete',
      'delete objects/private-gone-1.png',
      'delete objects/private-gone-2.png',
      `put ${resultKey}`,
    ])
    expect(deleteEnvs).toHaveLength(1)
    expect(deleteEnvs[0]).toMatchObject({
      AWS_ACCESS_KEY_ID: 'prune-id',
      AWS_SECRET_ACCESS_KEY: 'prune-secret',
    })
    expect([...objects.keys()].sort()).toEqual(
      Array.from({ length: 9 }, (_, i) => `objects/live-${i + 1}.png`).sort(),
    )
    expect(puts.get(planKey)).toMatchObject({ id })
    // From this run's own file, not the prune-plan.json another plan may
    // rewrite meanwhile.
    expect(path.basename(putFiles.get(planKey) as string)).toBe(
      path.basename(planKey),
    )
    const results = [
      { key: 'objects/private-gone-1.png', outcome: 'deleted' },
      { key: 'objects/private-gone-2.png', outcome: 'deleted' },
    ]
    expect(puts.get(resultKey)).toMatchObject({ id, results })
    expect((await localJson(path.basename(resultKey))).results).toEqual(results)
    expect(lines.join('\n')).toContain('Media prune applied: 2 deleted')
    expect(lines.join('\n')).not.toContain('private-gone')
  })

  it('reads nothing when --apply comes without the prune’s own pair', async () => {
    const { calls, run } = bucketOf(9, 2)
    await expect(
      run({
        apply: true,
        env: envOf({
          AWS_ACCESS_KEY_ID: 'backup-id',
          AWS_SECRET_ACCESS_KEY: 'backup-secret',
        }),
        expect: '2-0123456789ab',
      }),
    ).rejects.toThrow('nothing was deleted')
    expect(calls).toEqual([])
  })

  it('reads nothing when the prune’s pair is the one in the AWS variables', async () => {
    const { calls, run } = bucketOf(9, 2)
    await expect(
      run({
        apply: true,
        env: {
          ...PRUNE_ENV,
          MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'backup-id',
        } as NodeJS.ProcessEnv,
        expect: '2-0123456789ab',
      }),
    ).rejects.toThrow('it must be its own')
    expect(calls).toEqual([])
  })

  it('reads nothing when --apply comes without the current references', async () => {
    for (const references of [null, [] as Reference[]]) {
      const { calls, run } = bucketOf(9, 2)
      await expect(
        run({ apply: true, expect: '2-0123456789ab', references }),
      ).rejects.toThrow('prune --apply needs --refs')
      expect(calls).toEqual([])
    }
  })

  it('deletes nothing when a database names a planned file again', async () => {
    const { objects, planned, refs, run, wrote } = bucketOf(9, 2)
    const id = await planned()
    await expect(
      run({
        apply: true,
        expect: id,
        references: [...refs, { pathname: 'private-gone-2.png' }],
      }),
    ).rejects.toThrow('a database names 1 of the planned files again')
    expect(wrote()).toEqual([])
    expect(objects.size).toBe(11)
  })

  describe('a changed file (#657)', () => {
    /** `private-gone-1.png` also has a later copy, at its listed size. */
    const changed = () => {
      const bucket = bucketOf(20, 2)
      bucket.objects.set('versions/private-gone-1.png/e2', 6)
      return bucket
    }

    it('plans and deletes every copy, recording each key', async () => {
      const { calls, objects, planned, puts, run } = changed()
      const id = await planned()
      const plan = (await localJson('prune-plan.json')) as unknown as {
        candidates: { key: string; recorded: boolean; size: number }[]
      }
      expect(
        plan.candidates.map(({ key, recorded, size }) => [key, recorded, size]),
      ).toEqual([
        ['versions/private-gone-1.png/e2', false, 6],
        ['objects/private-gone-1.png', true, 4],
        ['objects/private-gone-2.png', true, 4],
      ])
      expect(await run({ apply: true, expect: id })).toBe(0)
      expect(calls.filter((c) => c.startsWith('delete'))).toEqual([
        'delete versions/private-gone-1.png/e2',
        'delete objects/private-gone-1.png',
        'delete objects/private-gone-2.png',
      ])
      expect([...objects.keys()].some((k) => k.includes('private-gone'))).toBe(
        false,
      )
      expect(puts.get(pruneRecordKey(T0))).toMatchObject({
        candidates: plan.candidates,
        id,
      })
    })

    it('deletes no copy when a database names the file again', async () => {
      const { objects, planned, refs, run, wrote } = changed()
      const id = await planned()
      await expect(
        run({
          apply: true,
          expect: id,
          references: [...refs, { pathname: 'private-gone-1.png' }],
        }),
      ).rejects.toThrow('a database names 1 of the planned files again')
      expect(wrote()).toEqual([])
      expect(objects.has('versions/private-gone-1.png/e2')).toBe(true)
    })

    it('deletes nothing when another copy’s size changed after the plan', async () => {
      // The manifest records no size for it: the id carries the listed one.
      const { objects, planned, run, wrote } = changed()
      const id = await planned()
      objects.set('versions/private-gone-1.png/e2', 7)
      await expect(run({ apply: true, expect: id })).rejects.toThrow(
        '--expect is not the id of this plan',
      )
      expect(wrote()).toEqual([])
      expect(objects.has('versions/private-gone-1.png/e2')).toBe(true)
    })
  })

  it('records the plan it applies, whatever another plan writes to --out meanwhile', async () => {
    const { planned, puts, run, state } = bucketOf(9, 2)
    const id = await planned()
    // A plan-only run with the same --out lands between the apply's own
    // plan and its record.
    let overwritten = false
    const planFile = path.join(workDir, 'prune-plan.json')
    const put = state.put
    state.put = (key) => {
      if (!overwritten) {
        overwritten = true
        writeFileSync(planFile, '{"candidates":[],"id":"0-000000000000"}\n')
      }
      return put(key)
    }
    expect(await run({ apply: true, expect: id })).toBe(0)
    expect(puts.get(pruneRecordKey(T0))).toMatchObject({
      candidates: [
        { key: 'objects/private-gone-1.png' },
        { key: 'objects/private-gone-2.png' },
      ],
      id,
    })
  })

  it('reads nothing when the reading pair is in a profile, not in AWS_ACCESS_KEY_ID', async () => {
    const { calls, run } = bucketOf(9, 2)
    await expect(
      run({
        apply: true,
        env: envOf({
          MEDIA_PRUNE_R2_ACCESS_KEY_ID: 'backup-id',
          MEDIA_PRUNE_R2_SECRET_ACCESS_KEY: 'backup-secret',
        }),
        expect: '2-0123456789ab',
      }),
    ).rejects.toThrow("needs the backup's key pair in AWS_ACCESS_KEY_ID")
    expect(calls).toEqual([])
  })

  it('deletes nothing when a backup writes a new manifest after the apply read its own', async () => {
    const { calls, objects, planned, run, state, wrote } = bucketOf(9, 2)
    const id = await planned()
    // The apply reads the manifest it plans from; the backup's lands next.
    const { manifest } = state.manifest as { manifest: Manifest }
    state.afterManifestRead = () => {
      state.manifest = {
        key: 'manifests/2026-09-02/media-manifest-2026-09-02T102300Z.json',
        manifest,
      }
    }
    await expect(run({ apply: true, expect: id })).rejects.toThrow(
      'a backup wrote a new manifest while this prune ran',
    )
    expect(calls.filter((c) => c === 'manifest')).toHaveLength(2)
    expect(wrote()).toEqual([])
    expect(calls).not.toContain('load-delete')
    expect(objects.size).toBe(11)
  })

  it.each([
    ['the right count with another digest', () => '2-0123456789ab'],
    ['another count', () => '1-0123456789ab'],
    ['no id at all', () => undefined],
  ])('deletes nothing when --expect is %s', async (_, expected) => {
    const { objects, run, wrote } = bucketOf(9, 2)
    await expect(run({ apply: true, expect: expected() })).rejects.toThrow(
      '--expect is not the id of this plan',
    )
    expect(wrote()).toEqual([])
    expect(objects.size).toBe(11)
  })

  it('deletes nothing when the plan changed after it was read', async () => {
    // The backup ran in between: a new newest manifest, the same files.
    const { objects, planned, run, state, wrote } = bucketOf(9, 2)
    const id = await planned()
    state.manifest = {
      key: 'manifests/2026-09-02/media-manifest-2026-09-02T102300Z.json',
      manifest: (state.manifest as { manifest: Manifest }).manifest,
    }
    await expect(run({ apply: true, expect: id })).rejects.toThrow(
      '--expect is not the id of this plan',
    )
    expect(wrote()).toEqual([])
    expect(objects.size).toBe(11)
  })

  it('deletes nothing for a refused plan, whatever --expect says', async () => {
    const { objects, run, wrote } = bucketOf(9, 2, {
      generatedAt: after(-3).toISOString(),
    })
    expect(await run({ apply: true, expect: '2-0123456789ab' })).toBe(2)
    expect(wrote()).toEqual([])
    expect(objects.size).toBe(11)
    expect((await localJson('prune-plan.json')).candidates).toEqual([])
  })

  it('holds to the share cap unless --max-share raises it', async () => {
    const capped = bucketOf(1, 1)
    expect(await capped.run()).toBe(2)
    expect(capped.lines.at(-1)).toContain(
      'REFUSED: the plan would delete 1 of 2',
    )

    const raised = bucketOf(1, 1)
    expect(await raised.run({ maxShare: 0.5 })).toBe(0)
    expect((await localJson('prune-plan.json')).candidates).toHaveLength(1)
  })

  it('deletes nothing when the record cannot be written first', async () => {
    for (const answer of ['exists', 'throw'] as const) {
      const { calls, objects, planned, run, state } = bucketOf(9, 2)
      const id = await planned()
      state.put = () => answer
      await expect(run({ apply: true, expect: id })).rejects.toThrow(
        answer === 'exists' ? 'already exists; nothing was deleted' : 'cannot',
      )
      expect(calls).not.toContain('load-delete')
      expect(calls.filter((c) => c.startsWith('delete'))).toEqual([])
      expect(objects.size).toBe(11)
    }
  })

  it('stops at a failed delete, exits 1, and records which keys went', async () => {
    const { lines, objects, planned, puts, run, state } = bucketOf(20, 3)
    const id = await planned()
    state.failDelete = 'objects/private-gone-2.png'
    expect(await run({ apply: true, expect: id })).toBe(1)

    const results = [
      { key: 'objects/private-gone-1.png', outcome: 'deleted' },
      { key: 'objects/private-gone-2.png', outcome: 'error' },
      { key: 'objects/private-gone-3.png', outcome: 'skipped' },
    ]
    const resultKey = pruneRecordKey(T0, 'result')
    expect(puts.get(resultKey)).toMatchObject({ results })
    expect((await localJson(path.basename(resultKey))).results).toEqual(results)
    expect(objects.has('objects/private-gone-1.png')).toBe(false)
    expect(objects.has('objects/private-gone-2.png')).toBe(true)
    expect(objects.has('objects/private-gone-3.png')).toBe(true)
    expect(lines.join('\n')).toContain('1 deleted, 0 left alone')
    expect(lines.join('\n')).not.toContain('private-gone')
  })

  it('exits 1 when the result cannot be recorded in the bucket, and keeps it locally', async () => {
    for (const answer of ['exists', 'throw'] as const) {
      const { lines, objects, planned, run, state } = bucketOf(9, 2)
      const id = await planned()
      const resultKey = pruneRecordKey(T0, 'result')
      state.put = (key) => (key === resultKey ? answer : 'created')
      expect(await run({ apply: true, expect: id })).toBe(1)
      expect(objects.size).toBe(9)
      expect(lines.at(-1)).toContain('The result was not written to the bucket')
      expect(lines.join('\n')).not.toContain('cannot put')
      expect((await localJson(path.basename(resultKey))).results).toHaveLength(
        2,
      )
    }
  })

  it('exits 1 when the result cannot be written at all, and says the counts are the only record', async () => {
    const { calls, lines, objects, planned, run } = bucketOf(9, 2)
    const id = await planned()
    const resultKey = pruneRecordKey(T0, 'result')
    // A directory where the result file goes: the local write fails.
    await mkdir(path.join(workDir, path.basename(resultKey)))
    expect(await run({ apply: true, expect: id })).toBe(1)
    expect(objects.size).toBe(9)
    expect(calls).not.toContain(`put ${resultKey}`)
    expect(lines.join('\n')).toContain('Media prune applied: 2 deleted')
    expect(lines.at(-1)).toContain('The result could not be written')
    expect(lines.join('\n')).not.toContain('private-gone')
  })

  it('applies an empty plan without touching the bucket', async () => {
    const { calls, lines, run } = bucketOf(9, 0)
    expect(await run()).toBe(0)
    expect(lines.at(-1)).toBe('  Nothing to delete.')
    const { id } = await localJson('prune-plan.json')
    expect(id).toMatch(/^0-[0-9a-f]{12}$/)
    calls.length = 0
    expect(await run({ apply: true, expect: id })).toBe(0)
    expect(calls).toEqual(['manifest', 'list objects/', 'list versions/'])
  })

  it('stops before planning with no manifest, or nowhere to write the plan', async () => {
    const { calls, run, state } = bucketOf(9, 2)
    await expect(run({ out: null })).rejects.toThrow('prune needs --out')
    expect(calls).toEqual([])
    state.manifest = null
    await expect(run()).rejects.toThrow('the backup has never run')
    expect(calls).toEqual(['manifest'])
  })
})

describe('media-backup-prune-delete: the one deleting call', () => {
  /** A stand-in `aws` on PATH that records what it was run with. */
  const standIn = async (script: string) => {
    const bin = path.join(workDir, 'bin')
    await mkdir(bin)
    await writeFile(path.join(bin, 'aws'), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    })
    return {
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      SEEN: path.join(workDir, 'seen.txt'),
    }
  }

  it('runs one delete-object for the key, under the environment it is given', async () => {
    const base = await standIn(
      'printf \'%s\\n\' "$AWS_ACCESS_KEY_ID" "$@" > "$SEEN"',
    )
    await r2Delete(
      'the-bucket',
      envOf({ ...base, AWS_ACCESS_KEY_ID: 'prune-id' }),
    )('objects/a b.png')
    expect((await readFile(base.SEEN, 'utf8')).trimEnd().split('\n')).toEqual([
      'prune-id',
      's3api',
      'delete-object',
      '--bucket',
      'the-bucket',
      '--key',
      'objects/a b.png',
    ])
  })

  it('is loaded for the prune with the environment the prune gives, never this process’s', async () => {
    const base = await standIn(
      'printf \'%s\\n\' "$AWS_ACCESS_KEY_ID" "$2" > "$SEEN"',
    )
    // This process holds the backup's pair, as `main`'s does. Were the
    // loader to pass it on, the same stand-in would record `backup-id`.
    vi.stubEnv('PATH', base.PATH)
    vi.stubEnv('SEEN', base.SEEN)
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'backup-id')
    try {
      const remove = await loadPruneDelete('the-bucket')(
        envOf({ ...base, AWS_ACCESS_KEY_ID: 'prune-id' }),
      )
      await remove('objects/a.png')
    } finally {
      vi.unstubAllEnvs()
    }
    expect((await readFile(base.SEEN, 'utf8')).trimEnd().split('\n')).toEqual([
      'prune-id',
      'delete-object',
    ])
  })

  it('fails in fixed text: the CLI’s own error repeats the key', async () => {
    const base = await standIn('echo "failed on $*" >&2; exit 254')
    const failure = await r2Delete(
      'the-bucket',
      envOf(base),
    )('objects/private-client-logo.png').then(
      () => null,
      (error: Error) => error,
    )
    expect(failure?.message).toBe('aws s3api delete-object failed')
    expect(String(failure?.stack)).not.toContain('private-client-logo')
  })
})
