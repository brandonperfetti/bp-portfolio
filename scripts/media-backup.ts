/**
 * Daily incremental backup of the media table's files, from Vercel Blob's
 * public URLs into a private R2 bucket, with a dated manifest and a check that
 * every file is in it (#328); and `seed`, which fills a store from that backup
 * (#548).
 *
 * @remarks **One store per database (#548).** Staging and production upload to
 * separate Blob stores, so each `--refs` file carries the `--origin` of its
 * database's store. A file both databases name is copied once, from the first
 * store that does not answer 404 for it (the workflow lists production first,
 * so while production's store serves a file it is always the source and
 * staging's etag never mints a new version; any other failure there fails
 * the file rather than switching stores), and
 * every other store that names it must answer 200 too: production deleting or
 * replacing its copy must not hide that staging still links it.
 *
 * **Why public URLs, not the Blob API.** Vercel Blob has no read-only
 * token: listing the store takes `BLOB_READ_WRITE_TOKEN`, which can also
 * overwrite and delete every object in it — the failure this backup exists to
 * survive. Every object is public to read, so this job holds no Blob
 * credential at all. What it cannot see is an object no media row names, so the
 * backup covers the media table's files only (each row's filename and any size
 * variant's): an object named only by an older database dump, by a URL typed
 * into text, or by nothing, is not copied. That scope is the owner's decision
 * (#328); the store listing (`vercel storage inspect`) gives the total for
 * comparison.
 *
 * **Never overwrite, never delete.** The first copy of a pathname goes to
 * `objects/<pathname>`, which mirrors the Blob pathname under one prefix, so
 * the bucket can seed an R2-primary store later. A changed file (another etag
 * or size) goes to `versions/<pathname>/<etag>`. Every write is a create-only
 * PUT (`If-None-Match: *`, which R2 evaluates atomically), so a second writer
 * or a re-run can never replace bytes already backed up. The manifest records
 * which key holds each pathname's current bytes.
 *
 * **Incremental.** A pathname whose etag and size match the newest manifest,
 * and whose recorded object still answers a HEAD in R2, is carried forward
 * without a download.
 *
 * Usage (the workflow runs the first two; the R2 settings come from the
 * environment, and `--origin` defaults to `MEDIA_BLOB_ORIGIN`):
 * `node scripts/media-backup.ts backup --refs FILE --origin URL ... --out DIR`,
 * `node scripts/media-backup.ts check --refs FILE --origin URL ...`, and, by
 * hand only,
 * `node scripts/media-backup.ts seed --refs FILE --origin URL --out DIR`
 * (add `--dry-run` to write nothing).
 *
 * **`seed` is the only command that writes to Blob**, and only by hand: it
 * takes the target store's read-write token from
 * `MEDIA_SEED_BLOB_READ_WRITE_TOKEN`, refuses an `--origin` that is not that
 * token's store, uploads create-only and never deletes. The scheduled backup
 * and check hold no Blob credential. Runbook: `docs/MAINTENANCE.md` § Media
 * backups.
 *
 * Exit codes follow `audit-served-prefix.yml`: 0 clean, 1 a finding (a missing
 * or uncopied file), 2 the run did not complete (bad input, no manifest,
 * an R2 or network error).
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

/**
 * One media file a database names: its Blob pathname, which is its stored
 * filename because Media is kept flat (no `prefix`, no `_objectKey`; #339,
 * enforced by {@link parseReferences}).
 */
export type Reference = {
  /**
   * The public origin of the Blob store of the database that names the file
   * (#548). Staging and production have a store each, so a file is checked
   * where the database naming it serves it. Absent: the run's default origin.
   */
  origin?: string
  pathname: string
}

/** A store that names a file but did not serve it, with the status it gave. */
export type Unserved = {
  origin: string
  /** The HEAD's status, or 0 when the request itself failed. */
  status: number
}

/** What a HEAD on a public Blob URL tells us. */
export type PublicHead = {
  contentType: string | null
  etag: string | null
  lastModified: string | null
  size: number | null
  status: number
}

/**
 * An error whose message this module composed from fixed text, counts and
 * key names only, so it is safe to print in the public Actions log.
 *
 * @remarks Every other error reaching the top-level handler prints a fixed
 * line: a parse error quotes its input, which can be a private pathname,
 * and a library error can quote a connection string or a URL.
 */
export class PublicError extends Error {
  override name = 'PublicError'
}

/**
 * The one line the CLI prints when a run does not complete.
 *
 * @remarks Exported so tests pin the terminal boundary with a sensitive marker:
 * only a {@link PublicError}'s message passes through. Anything else prints a
 * fixed line: an error's `name` is data too, and reading it can throw.
 */
export function publicFailureLine(error: unknown): string {
  if (error instanceof PublicError) {
    return `::error::media backup did not complete: ${error.message}`
  }
  void error
  return '::error::media backup did not complete: an unexpected error (detail withheld from the public log)'
}

/** One pathname's line in a manifest. */
export type ManifestEntry = {
  contentType: string | null
  detail?: string
  etag: string | null
  key: string | null
  /** The store origin the bytes were read from, when one served them. */
  origin?: string
  pathname: string
  sha256: string | null
  size: number | null
  status: 'copied' | 'unchanged' | 'retained' | 'missing' | 'error'
  /**
   * Every other store whose database names the file and that did not answer
   * 200 for it (#548). {@link check} fails the file: a page in that
   * environment links a file its own store does not serve.
   */
  unserved?: Unserved[]
  uploadedAt: string | null
}

/** A dated manifest, written once per run under `manifests/`. */
export type Manifest = {
  /** One entry per pathname the databases name in this run. */
  entries: ManifestEntry[]
  generatedAt: string
  /** The run's default store origin. */
  origin: string
  /** Every store origin this run read, in source order, when more than one. */
  origins?: string[]
  references: number
  /**
   * The last entry of every pathname an earlier run backed up or saw lost and
   * no database names now (a deleted media row, a database restored to an
   * earlier day). Carried forward unchanged on every run, so the newest
   * manifest still maps the file to its last good copy, and a loss once
   * recorded survives the row's absence: a returning row never falls back to
   * an older first copy. Absent from a manifest with nothing to carry.
   */
  unreferenced?: ManifestEntry[]
  version: 1
}

/** An object already in R2, as HEAD reports it. */
export type StoredObject = { metadata: Record<string, string>; size: number }

/** Everything the backup touches outside its own memory, injectable for tests. */
export type Deps = {
  downloadPublic: (
    url: string,
    dest: string,
  ) => Promise<{ etag: string | null; sha256: string; size: number }>
  headPublic: (url: string) => Promise<PublicHead>
  r2Head: (key: string) => Promise<StoredObject | null>
  r2PutCreateOnly: (
    key: string,
    file: string,
    options: { contentType: string | null; metadata: Record<string, string> },
  ) => Promise<'created' | 'exists'>
}

/** Key prefixes. A pathname's first copy mirrors the Blob pathname. */
export const OBJECTS_PREFIX = 'objects/'
export const VERSIONS_PREFIX = 'versions/'
export const MANIFESTS_PREFIX = 'manifests/'

/**
 * Parse the reference query's output (`scripts/media-backup-references.sql`).
 *
 * @remarks Every `filename` row is a media file's stored filename, which is
 * its Blob pathname exactly while Media is flat: nothing is read out of URLs
 * or text, so there is no boundary to guess (owner's decision, #328).
 * Throws on a row of any other kind, and when the closing `end` line is
 * absent or its count disagrees, so a failed or truncated query can never
 * pass as "no references".
 *
 * Also throws, after those checks, when any `coordinates` row arrived: a
 * media row with a non-empty `prefix` or `_objectKey` (#339). Since Payload
 * 3.90 the adapter stores such a file at `prefix/_objectKey/filename`, so
 * backing up or checking `filename` could copy nothing and vouch for an
 * older object at the root (release review 2026-11-15, F2). The app refuses
 * those writes (`refuseStorageCoordinateWrite`); this is the backup's own
 * fail-closed side, so a row that got one anyway stops the job (exit 2)
 * instead of reporting clean. The full path is deliberately not derived
 * here: that is for the day a prefix or client uploads are adopted.
 */
export function parseReferences(jsonl: string): Reference[] {
  const references: Reference[] = []
  let rows = 0
  let endCount: number | null = null
  let withCoordinates = 0
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    const row = JSON.parse(line) as {
      count?: number
      kind: string
      value?: unknown
    }
    if (row.kind === 'end') {
      endCount = Number(row.count)
      continue
    }
    rows += 1
    if (row.kind === 'coordinates') {
      withCoordinates += 1
      continue
    }
    if (
      row.kind !== 'filename' ||
      typeof row.value !== 'string' ||
      !row.value
    ) {
      throw new PublicError('reference query output has a row of unknown kind')
    }
    references.push({ pathname: row.value })
  }
  if (endCount === null) {
    throw new PublicError(
      'reference query output has no end line: it did not complete',
    )
  }
  if (endCount !== rows) {
    throw new PublicError(
      `reference query reported ${endCount} rows but ${rows} arrived`,
    )
  }
  if (withCoordinates > 0) {
    throw new PublicError(
      `${withCoordinates} storage coordinate${withCoordinates === 1 ? '' : 's'} (prefix or _objectKey) set on media rows: the backup assumes flat media storage, where a filename is the Blob pathname, and cannot vouch for such a row`,
    )
  }
  return references
}

/**
 * Why a pathname cannot be backed up safely, or `null` when it can.
 *
 * @remarks Pathnames come from editor-written rows. URL parsing folds `.` and
 * `..` segments, so `a/../b` would fetch `b` and store it as `a/../b`; control
 * characters and empty segments make keys no tool round-trips; R2 caps a key
 * at 1,024 bytes, and the `versions/` key adds the prefix and an etag. Such a
 * pathname is recorded as an error, which fails the check, never copied.
 */
export function unsafePathname(pathname: string): string | null {
  if (/[\u0000-\u001f\u007f]/.test(pathname)) return 'control character'
  const segments = pathname.split('/')
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    return 'empty, . or .. path segment'
  }
  if (Buffer.byteLength(pathname) > 900) return 'longer than 900 bytes'
  return null
}

/** The public URL for a pathname: each segment percent-encoded, as Blob serves it. */
export function publicUrl(origin: string, pathname: string): string {
  return `${origin.replace(/\/+$/, '')}/${pathname
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`
}

/** An etag without its quotes or weak prefix, safe inside an object key. */
export function normalizeEtag(etag: string | null): string | null {
  if (!etag) return null
  const bare = etag.replace(/^W\//, '').replace(/"/g, '').trim()
  return bare || null
}

/** The two keys a pathname's bytes may live under, in the order they are tried. */
export function candidateKeys(pathname: string, etag: string): string[] {
  return [
    `${OBJECTS_PREFIX}${pathname}`,
    `${VERSIONS_PREFIX}${pathname}/${etag.replace(/[^\w.-]/g, '_')}`,
  ]
}

/** A manifest key that sorts by time, so the greatest key is the newest. */
export function manifestKey(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[:.]/g, '')
    .replace(/\d{3}Z$/, 'Z')
  return `${MANIFESTS_PREFIX}${stamp.slice(0, 10)}/media-manifest-${stamp}.json`
}

/** The shape of every key {@link manifestKey} makes. */
export const CANONICAL_MANIFEST_KEY =
  /^manifests\/\d{4}-\d{2}-\d{2}\/media-manifest-\d{4}-\d{2}-\d{2}T\d{6}Z\.json$/

/** Unique pathnames, in first-seen order. */
export function uniquePathnames(references: Reference[]): string[] {
  return [...new Set(references.map((reference) => reference.pathname))]
}

/** What one pathname's backup reads and writes through. */
type BackupContext = {
  deps: Deps
  previous: Map<string, ManifestEntry>
  workDir: string
}

/**
 * Back up one pathname, returning its manifest entry.
 *
 * @remarks Never throws for a single object's failure: that becomes an
 * `error` entry, the run continues, and the check fails on it.
 */
export async function backupOne(
  pathname: string,
  context: BackupContext & {
    /**
     * The stores of the databases naming the file, in source order. The first
     * that does not answer 404 is the one copied from, so while it serves the
     * file every run reads the same store and the other store's etag never
     * mints a new version; every other store must answer 200.
     */
    origins: string[]
  },
): Promise<ManifestEntry> {
  const base = {
    contentType: null,
    etag: null,
    key: null,
    pathname,
    sha256: null,
    size: null,
    uploadedAt: null,
  }
  const unsafe = unsafePathname(pathname)
  if (unsafe) return { ...base, detail: unsafe, status: 'error' }
  try {
    let source: { head: PublicHead; origin: string; url: string } | null = null
    const unserved: Unserved[] = []
    for (const origin of context.origins) {
      const url = publicUrl(origin, pathname)
      let head: PublicHead
      try {
        head = await context.deps.headPublic(url)
      } catch (error) {
        // With no source yet this store would have been it: fail the entry.
        // Otherwise keep the source already found, and fail the check.
        if (!source) throw error
        unserved.push({ origin, status: 0 })
        continue
      }
      if (!source && head.status !== 404) source = { head, origin, url }
      else if (head.status !== 200)
        unserved.push({ origin, status: head.status })
    }
    if (!source) return await goneFromStore(pathname, base, context)
    const entry = await copyFrom(base, source.url, source.head, context)
    return {
      ...entry,
      origin: source.origin,
      ...(unserved.length > 0 ? { unserved } : {}),
    }
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim()
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...base,
      detail: stderr ? `${message}: ${stderr.slice(0, 500)}` : message,
      status: 'error',
    }
  }
}

/**
 * Copy one pathname from the store that served it, or carry it forward.
 *
 * @remarks Throws on an R2 or network failure; {@link backupOne} turns that
 * into an `error` entry.
 */
async function copyFrom(
  base: Omit<ManifestEntry, 'status'>,
  url: string,
  head: PublicHead,
  context: BackupContext,
): Promise<ManifestEntry> {
  const { deps, previous, workDir } = context
  const { pathname } = base
  const etag = normalizeEtag(head.etag)
  if (head.status !== 200 || !etag || head.size === null) {
    return {
      ...base,
      detail: `public HEAD answered ${head.status} without etag and size`,
      status: 'error',
    }
  }
  const found = {
    contentType: head.contentType,
    etag,
    key: null,
    sha256: null,
    pathname,
    size: head.size,
    uploadedAt: head.lastModified,
  }

  const prior = previous.get(pathname)
  if (
    prior?.key &&
    isBackedUp(prior.status) &&
    prior.etag === etag &&
    prior.size === head.size
  ) {
    const stored = await deps.r2Head(prior.key)
    if (stored && stored.size === head.size) {
      return {
        ...found,
        key: prior.key,
        sha256: prior.sha256,
        status: 'unchanged',
      }
    }
  }

  for (const key of candidateKeys(pathname, etag)) {
    const stored = await deps.r2Head(key)
    if (stored) {
      if (stored.metadata['blob-etag'] === etag && stored.size === head.size) {
        return {
          ...found,
          key,
          sha256: stored.metadata.sha256 ?? null,
          status: 'unchanged',
        }
      }
      continue // other bytes hold this key: never overwrite them
    }
    const file = path.join(
      workDir,
      createHash('sha256').update(key).digest('hex'),
    )
    try {
      const downloaded = await deps.downloadPublic(url, file)
      if (downloaded.size !== head.size) {
        return {
          ...found,
          detail: `downloaded ${downloaded.size} bytes, HEAD said ${head.size}`,
          status: 'error',
        }
      }
      if (normalizeEtag(downloaded.etag) !== etag) {
        return {
          ...found,
          detail:
            'the object changed between HEAD and GET; the next run retries',
          status: 'error',
        }
      }
      const put = await deps.r2PutCreateOnly(key, file, {
        contentType: head.contentType,
        metadata: { 'blob-etag': etag, sha256: downloaded.sha256 },
      })
      if (put === 'exists') {
        return {
          ...found,
          detail: 'its key was created by another writer during this run',
          status: 'error',
        }
      }
      return { ...found, key, sha256: downloaded.sha256, status: 'copied' }
    } finally {
      // A temporary file left behind must not discard a copy already made.
      await rm(file, { force: true }).catch(() => undefined)
    }
  }
  return {
    ...found,
    detail: 'both candidate keys hold other bytes',
    status: 'error',
  }
}

/** Run `task` over `items` with at most `limit` in flight, keeping order. */
async function mapPool<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  )
  return results
}

/**
 * Back up every pathname the databases name and return the run's manifest.
 *
 * @remarks The previous manifest's entries and its `unreferenced` list are
 * both read, so a pathname that comes back after a run without it resumes
 * from its last recorded state; every pathname not named now is carried into
 * this manifest's `unreferenced` list unchanged.
 */
export async function backup(options: {
  concurrency?: number
  deps: Deps
  now: Date
  origin: string
  previous: Manifest | null
  references: Reference[]
  workDir: string
}): Promise<Manifest> {
  const previous = new Map(
    [
      ...(options.previous?.unreferenced ?? []),
      ...(options.previous?.entries ?? []),
    ].map((entry) => [entry.pathname, entry]),
  )
  await mkdir(options.workDir, { recursive: true })
  const pathnames = uniquePathnames(options.references)
  const originsOf = new Map<string, string[]>()
  const origins: string[] = []
  for (const reference of options.references) {
    const origin = reference.origin ?? options.origin
    const list = originsOf.get(reference.pathname) ?? []
    if (!list.includes(origin)) list.push(origin)
    originsOf.set(reference.pathname, list)
    if (!origins.includes(origin)) origins.push(origin)
  }
  const named = new Set(pathnames)
  const unreferenced = [...previous.values()].filter(
    (entry) => !named.has(entry.pathname),
  )
  const entries = await mapPool(
    pathnames,
    options.concurrency ?? 4,
    async (pathname) =>
      keepLastGood(
        await backupOne(pathname, {
          deps: options.deps,
          origins: originsOf.get(pathname) ?? [options.origin],
          previous,
          workDir: options.workDir,
        }),
        previous.get(pathname),
        options.deps,
      ),
  )
  return {
    entries,
    generatedAt: options.now.toISOString(),
    origin: options.origin,
    ...(origins.length > 1 ? { origins } : {}),
    references: options.references.length,
    ...(unreferenced.length > 0 ? { unreferenced } : {}),
    version: 1,
  }
}

/**
 * One check problem. `reason` never contains the pathname or a key: output
 * names a problem by {@link referenceId} only.
 */
export type CheckIssue = { pathname: string; reason: string }

/** The outcome of checking references against a manifest. */
export type CheckResult = {
  failures: CheckIssue[]
  verified: number
}

/**
 * An opaque id for a pathname, safe to print in a public log.
 *
 * @remarks Media rows include files only drafts and gated posts use, and this
 * repository's Actions logs are public. A pathname can name unannounced work
 * even when its bytes are public by URL, so logs and summaries carry this id;
 * the private manifest carries the pathname, and `sha256(pathname)` finds it
 * there. A manifest is named the same way, by the id of its key.
 */
export function referenceId(pathname: string): string {
  return createHash('sha256').update(pathname).digest('hex').slice(0, 12)
}

/**
 * The lines a backup run prints to the public log, the first also to the run
 * summary: counts and opaque ids only, never a pathname, key, bucket or
 * error detail.
 */
export function backupReport(
  manifest: Manifest,
  manifestKeyWritten: string,
): string[] {
  const count = (status: ManifestEntry['status']) =>
    manifest.entries.filter((entry) => entry.status === status).length
  const lines = [
    `Media backup: ${manifest.entries.length} files from ${manifest.references} media filenames — ${count('copied')} copied, ${count('unchanged')} unchanged, ${count('retained')} kept though gone from the store, ${count('missing')} missing, ${count('error')} errors; ${manifest.unreferenced?.length ?? 0} no longer named, carried forward. Manifest ${referenceId(manifestKeyWritten)}.`,
  ]
  for (const entry of manifest.entries) {
    if (
      entry.status === 'missing' ||
      entry.status === 'error' ||
      entry.status === 'retained'
    ) {
      lines.push(`  ${entry.status}: ${referenceId(entry.pathname)}`)
    }
    if (entry.unserved?.length) {
      lines.push(
        `  not served by every store that names it: ${referenceId(entry.pathname)}`,
      )
    }
  }
  return lines
}

/**
 * The lines a check run prints to the public log, the first also to the run
 * summary: counts, opaque ids and fixed reasons only.
 */
export function checkReport(
  result: CheckResult,
  manifestKeyRead: string,
): string[] {
  return [
    `Media check against manifest ${referenceId(manifestKeyRead)}: ${result.verified} verified, ${result.failures.length} failing.`,
    ...result.failures.map(
      (issue) =>
        `  FAIL ${issue.pathname ? `${referenceId(issue.pathname)} ` : ''}${issue.reason}`,
    ),
  ]
}

/** The detail of an entry whose last good R2 copy was found gone. */
const LOST_COPY_DETAIL = 'its last good R2 copy is gone'

/** The detail of an entry whose last good R2 copy could not be looked up. */
const UNVERIFIED_COPY_DETAIL =
  'R2 did not answer for its last good copy; the next run retries'

/**
 * The prior entry that still names the pathname's last good R2 copy: a backed
 * up entry, or an `error` entry that carried that key forward.
 */
function lastGood(prior: ManifestEntry | undefined): ManifestEntry | null {
  if (!prior?.key) return null
  return isBackedUp(prior.status) || prior.status === 'error' ? prior : null
}

/**
 * Carry the last good R2 mapping through a failed run.
 *
 * @remarks An `error` entry would otherwise record `key: null`, and the
 * newest manifest would forget where the pathname's newest bytes are (say
 * `versions/<pathname>/<etag>`). A later 404 would then fall back to the
 * first copy under `objects/`, an older version, and a restore would follow
 * it. The entry stays `error`, so {@link check} still fails it; only the
 * mapping survives, for the next run and for a person restoring by hand. The
 * carried key is re-checked in R2 first: a copy found gone (R2 answers 404, or
 * another size) is recorded as lost ({@link LOST_COPY_DETAIL}, key `null`),
 * and a loss once recorded stays an error on every later run until a new copy
 * is made, never silently replaced by an older first copy. A lookup that
 * fails (an outage, a refused token) proves nothing either way, so the
 * mapping is kept for the next run to verify.
 */
async function keepLastGood(
  entry: ManifestEntry,
  prior: ManifestEntry | undefined,
  deps: Pick<Deps, 'r2Head'>,
): Promise<ManifestEntry> {
  if (entry.status !== 'error' || entry.key) return entry
  if (entry.detail === LOST_COPY_DETAIL) return entry
  if (prior?.detail === LOST_COPY_DETAIL && !prior.key) {
    // A loss once seen stays an error until a new copy is made.
    return { ...entry, detail: LOST_COPY_DETAIL }
  }
  const good = lastGood(prior)
  if (!good?.key) return entry
  let stored: StoredObject | null
  let detail = entry.detail
  try {
    stored = await deps.r2Head(good.key)
  } catch {
    stored = null
    detail = UNVERIFIED_COPY_DETAIL
  }
  if (
    detail !== UNVERIFIED_COPY_DETAIL &&
    (!stored || stored.size !== good.size)
  ) {
    return { ...entry, detail: LOST_COPY_DETAIL }
  }
  return {
    ...entry,
    detail,
    contentType: good.contentType,
    etag: good.etag,
    key: good.key,
    // The store those bytes came from, not the one that just failed.
    origin: good.origin,
    sha256: good.sha256,
    size: good.size,
    uploadedAt: good.uploadedAt,
  }
}

/** Statuses whose entry names an R2 key holding the pathname's bytes. */
function isBackedUp(status: ManifestEntry['status']): boolean {
  return status === 'copied' || status === 'unchanged' || status === 'retained'
}

/**
 * The entry for a pathname whose public URL answers 404.
 *
 * @remarks A 404 alone is not proof nothing can be restored: an earlier run
 * may hold its bytes. The prior manifest's last good key (carried through a
 * failed run by {@link keepLastGood}, and through runs that did not name the
 * file in `unreferenced`), or, with no prior entry at all, the first-copy key
 * `objects/<pathname>`, is checked in R2, and a copy found there is kept as
 * `retained`, so the newest manifest still maps the pathname to its bytes when
 * older manifests expire. With no copy at either key it is `missing`, which
 * means only "none found there" (a `versions/` copy is not searched for), so
 * {@link check} fails it rather than excusing it; a prior successful key whose
 * object has gone is an `error`.
 */
async function goneFromStore(
  pathname: string,
  base: Omit<ManifestEntry, 'status'>,
  context: { deps: Deps; previous: Map<string, ManifestEntry> },
): Promise<ManifestEntry> {
  const before = context.previous.get(pathname)
  if (before?.detail === LOST_COPY_DETAIL && !before.key) {
    // Seen lost before: never fall back to an older first copy silently.
    return { ...base, detail: LOST_COPY_DETAIL, status: 'error' }
  }
  const prior = lastGood(before)
  if (prior?.key) {
    const stored = await context.deps.r2Head(prior.key)
    if (stored && stored.size === prior.size) {
      // No store serves it now: an earlier run's serving record no longer holds.
      const { origin: _origin, unserved: _unserved, ...kept } = prior
      return {
        ...kept,
        detail: 'public URL answers 404; earlier R2 copy kept',
        status: 'retained',
      }
    }
    return {
      ...base,
      detail: LOST_COPY_DETAIL,
      status: 'error',
    }
  }
  const firstKey = `${OBJECTS_PREFIX}${pathname}`
  const stored = await context.deps.r2Head(firstKey)
  if (stored) {
    return {
      ...base,
      detail: 'public URL answers 404; earlier R2 copy kept',
      etag: stored.metadata['blob-etag'] ?? null,
      key: firstKey,
      sha256: stored.metadata.sha256 ?? null,
      size: stored.size,
      status: 'retained',
    }
  }
  return { ...base, detail: 'public URL answers 404', status: 'missing' }
}

/**
 * Check that every media file is in the manifest with its bytes in R2.
 *
 * @remarks Fails closed: every file fails unless its manifest entry names an
 * R2 object that answers at the recorded size. A `missing` entry fails, and so
 * does a `retained` one: its bytes are safe in R2, but a media row points at a
 * file the store answers 404 for, so a page is broken and a person decides.
 * Reasons are fixed text: manifest fields are never quoted into them, since
 * they are printed in the public log. A manifest older than `maxAgeHours`
 * fails, so a backup that stopped running cannot keep passing on an old
 * manifest.
 */
export async function check(options: {
  deps: Pick<Deps, 'r2Head'>
  manifest: Manifest
  maxAgeHours?: number
  now: Date
  references: Reference[]
}): Promise<CheckResult> {
  const failures: CheckIssue[] = []
  const ageHours =
    (options.now.getTime() - Date.parse(options.manifest.generatedAt)) / 3.6e6
  if (!(ageHours <= (options.maxAgeHours ?? 36))) {
    failures.push({
      pathname: '',
      reason: `the newest manifest is older than ${options.maxAgeHours ?? 36} hours, or undated`,
    })
  }
  const entries = new Map(
    options.manifest.entries.map((entry) => [entry.pathname, entry]),
  )

  let verified = 0
  for (const pathname of uniquePathnames(options.references)) {
    const entry = entries.get(pathname)
    if (!entry) {
      failures.push({ pathname, reason: 'not in the manifest' })
      continue
    }
    if (entry.unserved?.length) {
      // Only a copied or unchanged entry proves another store served the
      // file; an error entry means the copy failed too (#584).
      const served = entry.status === 'copied' || entry.status === 'unchanged'
      const gone = entry.unserved.some((store) => store.status === 404)
      failures.push({
        pathname,
        reason: served
          ? gone
            ? 'gone from the store of a database that names it (404), though another store serves it'
            : 'a store of a database that names it did not answer for it'
          : gone
            ? 'the backup could not copy it, and a store of a database that names it answered 404'
            : 'the backup could not copy it, and a store of a database that names it did not answer for it',
      })
      continue
    }
    if (entry.status === 'retained') {
      failures.push({
        pathname,
        reason: 'gone from the store (404); an R2 copy is kept',
      })
      continue
    }
    if (
      !isBackedUp(entry.status) ||
      typeof entry.key !== 'string' ||
      !entry.key
    ) {
      failures.push({
        pathname,
        reason:
          entry.status === 'missing'
            ? 'gone from the store (404) and no R2 copy found'
            : 'not backed up in the manifest',
      })
      continue
    }
    const stored = await options.deps.r2Head(entry.key)
    if (
      !stored ||
      typeof entry.size !== 'number' ||
      stored.size !== entry.size
    ) {
      failures.push({
        pathname,
        reason: 'its object is not in R2 at the recorded size',
      })
      continue
    }
    verified += 1
  }
  return { failures, verified }
}

// ---------------------------------------------------------------------------
// The real dependencies: public HTTPS for Blob, the AWS CLI for R2.
// ---------------------------------------------------------------------------

/**
 * Headers for every public Blob request. The CDN compresses text types such as
 * SVG when asked, and then sends a weak etag and no content length, so neither
 * size nor identity could be checked [measured 2026-11-14, curl with and
 * without `accept-encoding: br`]. Asking for the stored bytes keeps both.
 */
export const PUBLIC_FETCH_HEADERS = { 'accept-encoding': 'identity' } as const

function aws(args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'aws',
      args,
      { maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // Not execFile's own error: its message repeats the command line,
          // which holds the object key and so the pathname. The stderr rides
          // along for the 404/412 tests and the private manifest only.
          reject(
            Object.assign(
              new PublicError(`aws ${args.slice(0, 2).join(' ')} failed`),
              { stderr: String(stderr) },
            ),
          )
        } else {
          resolve({ stdout: String(stdout) })
        }
      },
    )
  })
}

/** The R2 and Blob dependencies, from the workflow's environment. */
export function realDeps(bucket: string): Deps & {
  getObject: (key: string) => Promise<string>
  listKeys: (prefix: string) => Promise<string[]>
  r2Download: SeedDeps['r2Download']
} {
  return {
    async downloadPublic(url, dest) {
      const response = await fetch(url, {
        headers: PUBLIC_FETCH_HEADERS,
        redirect: 'error',
      })
      if (!response.ok || !response.body) {
        throw new Error(`GET ${url} answered ${response.status}`)
      }
      const hash = createHash('sha256')
      const body = Readable.fromWeb(response.body as never)
      body.on('data', (chunk: Buffer) => hash.update(chunk))
      await pipeline(body, createWriteStream(dest))
      return {
        etag: response.headers.get('etag'),
        sha256: hash.digest('hex'),
        size: (await stat(dest)).size,
      }
    },
    async getObject(key) {
      const file = path.join(
        process.env.RUNNER_TEMP ?? '/tmp',
        'media-manifest.json',
      )
      await aws(['s3api', 'get-object', '--bucket', bucket, '--key', key, file])
      return readFile(file, 'utf8')
    },
    async headPublic(url) {
      const response = await fetch(url, {
        headers: PUBLIC_FETCH_HEADERS,
        method: 'HEAD',
        redirect: 'error',
      })
      const length = response.headers.get('content-length')
      return {
        contentType: response.headers.get('content-type'),
        etag: response.headers.get('etag'),
        lastModified: response.headers.get('last-modified'),
        size: length === null ? null : Number(length),
        status: response.status,
      }
    },
    async listKeys(prefix) {
      const { stdout } = await aws([
        's3api',
        'list-objects-v2',
        '--bucket',
        bucket,
        '--prefix',
        prefix,
        '--query',
        'Contents[].Key',
        '--output',
        'json',
      ])
      return (JSON.parse(stdout || 'null') as string[] | null) ?? []
    },
    async r2Download(key, dest) {
      await aws(['s3api', 'get-object', '--bucket', bucket, '--key', key, dest])
      const bytes = await readFile(dest)
      return {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.byteLength,
      }
    },
    async r2Head(key) {
      try {
        const { stdout } = await aws([
          's3api',
          'head-object',
          '--bucket',
          bucket,
          '--key',
          key,
          '--output',
          'json',
        ])
        const parsed = JSON.parse(stdout) as {
          ContentLength: number
          Metadata?: Record<string, string>
        }
        return { metadata: parsed.Metadata ?? {}, size: parsed.ContentLength }
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? ''
        if (/\(404\)|Not Found|NoSuchKey/i.test(stderr)) return null
        throw error
      }
    },
    async r2PutCreateOnly(key, file, { contentType, metadata }) {
      const args = [
        's3api',
        'put-object',
        '--bucket',
        bucket,
        '--key',
        key,
        '--body',
        file,
        '--if-none-match',
        '*',
      ]
      const pairs = Object.entries(metadata)
      if (pairs.length > 0) {
        args.push(
          '--metadata',
          pairs.map(([name, value]) => `${name}=${value}`).join(','),
        )
      }
      if (contentType) args.push('--content-type', contentType)
      try {
        await aws(args)
        return 'created'
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? ''
        if (/PreconditionFailed|\(412\)/i.test(stderr)) return 'exists'
        throw error
      }
    },
  }
}

/** The newest manifest in the bucket, or `null` when there is none yet. */
async function latestManifest(
  deps: ReturnType<typeof realDeps>,
): Promise<{ key: string; manifest: Manifest } | null> {
  const keys = (await deps.listKeys(MANIFESTS_PREFIX)).sort()
  const key = keys.at(-1)
  if (!key) return null
  // Only this job's own shape, never whatever else sits under the prefix.
  if (!CANONICAL_MANIFEST_KEY.test(key)) {
    throw new PublicError(
      'the newest object under manifests/ is not one this job wrote',
    )
  }
  return { key, manifest: JSON.parse(await deps.getObject(key)) as Manifest }
}

/**
 * Join the references read from each database, refusing any source that
 * names no media.
 *
 * @remarks Each source is checked on its own, not only their union: an empty
 * production read (a secret pointing at an empty restore, a role that sees
 * no rows) would otherwise hide behind staging's rows, and production-only
 * files would never be backed up while the check passed. Sources are named by
 * position, never by connection string.
 */
export function combineSources(perSource: Reference[][]): Reference[] {
  if (perSource.length === 0)
    throw new PublicError('at least one --refs file is required')
  perSource.forEach((list, index) => {
    if (list.length === 0) {
      throw new PublicError(
        `reference source ${index + 1} of ${perSource.length} names no media at all: refusing to call that clean`,
      )
    }
  })
  return perSource.flat()
}

/** A public Blob store origin, and nothing else (#548). */
const PUBLIC_STORE_ORIGIN =
  /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com$/

/** One `--refs` file and the store origin of the database it was read from. */
export type Source = { file: string; origin?: string }

/**
 * Parse the CLI's arguments: `--refs FILE` may repeat, each optionally followed
 * by `--origin URL`, the public origin of that database's store (#548);
 * `--out DIR` and the `--dry-run` flag.
 *
 * @remarks An origin is checked against the public Blob origin shape, so a
 * typo cannot send the check to another host. Errors never quote an argument:
 * a file name can carry a pathname.
 */
export function parseArgs(argv: string[]): {
  command: string
  dryRun: boolean
  out?: string
  sources: Source[]
} {
  const [command = '', ...rest] = argv
  const sources: Source[] = []
  let out: string | undefined
  let dryRun = false
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]
    if (flag === '--dry-run') {
      dryRun = true
      continue
    }
    const value = rest[index + 1]
    index += 1
    // A flag in a value's place (`--out --dry-run`) is a missing value, never
    // a value: taken as one, it would drop the dry run and write.
    if (value === undefined || value.startsWith('--')) {
      throw new PublicError('an argument is missing its value')
    }
    if (flag === '--refs') sources.push({ file: value })
    else if (flag === '--out') out = value
    else if (flag === '--origin') {
      const last = sources.at(-1)
      if (!last || last.origin !== undefined) {
        throw new PublicError('--origin must follow the --refs it applies to')
      }
      if (!PUBLIC_STORE_ORIGIN.test(value)) {
        throw new PublicError(
          'an --origin is not a public Blob store origin (https://<store id>.public.blob.vercel-storage.com)',
        )
      }
      last.origin = value
    } else
      throw new PublicError('unknown argument (see the usage in this file)')
  }
  return { command, dryRun, out, sources }
}

// ---------------------------------------------------------------------------
// Seeding a store from the backup (#548).
// ---------------------------------------------------------------------------

/** What seeding touches outside its own memory, injectable for tests. */
export type SeedDeps = {
  /** A create-only upload to the target store; `exists` when the pathname is taken. */
  blobPutCreateOnly: (
    pathname: string,
    file: string,
    options: { contentType: string | null },
  ) => Promise<'created' | 'exists'>
  /**
   * The size the target store's API reports for a pathname, or `null` when it
   * holds none. It alone decides whether the store holds a file, before and
   * after an upload: the public URL can keep answering, from the CDN, a stale
   * 404 or 200 [measured 2026-12-08: 74 of 177 fresh uploads answered 404 at
   * once, all 200 minutes later].
   */
  blobSize: (pathname: string) => Promise<number | null>
  r2Download: (
    key: string,
    dest: string,
  ) => Promise<{ sha256: string; size: number }>
}

/** One file's seed outcome. */
export type SeedStatus =
  'conflict' | 'error' | 'no-copy' | 'present' | 'seeded' | 'would-seed'

/** A seed run: one result per unique pathname, and the counts. */
export type SeedResult = {
  counts: Record<SeedStatus, number>
  results: { detail?: string; pathname: string; status: SeedStatus }[]
}

/**
 * The public origin of the store a Blob read-write token writes to, or `null`
 * for anything that is not one.
 *
 * @remarks The same parse as `getMediaBlobBaseUrl` (`src/lib/storage/mediaBlobUrl.ts`),
 * which this script cannot import: it runs on plain Node with no bundler.
 */
export function storeOriginFromToken(token: string): string | null {
  const storeId = /^vercel_blob_rw_([a-z\d]+)_[a-z\d]+$/i.exec(token)?.[1]
  return storeId
    ? `https://${storeId.toLowerCase()}.public.blob.vercel-storage.com`
    : null
}

/**
 * Seed a store with the files a database names, from their backed-up copies
 * in R2, at the same pathnames (#548).
 *
 * @remarks Staging has its own store, and a staging database restored from
 * production names production's files, which that store lacks; this puts them
 * there. Each file's bytes come from the newest manifest's last good key and
 * must match its recorded size and sha256 before anything is written.
 * Create-only: a pathname the target's Blob API says it holds is left alone
 * (`present` at the recorded size, `conflict` at another), and nothing is ever deleted
 * or overwritten. A file with no backed-up copy is `no-copy`: run the backup
 * first. Uploads keep the pathname exactly (no random suffix), because the
 * database row names it.
 */
export async function seed(options: {
  concurrency?: number
  deps: SeedDeps
  dryRun: boolean
  manifest: Manifest | null
  references: Reference[]
  workDir: string
}): Promise<SeedResult> {
  const known = new Map(
    [
      ...(options.manifest?.unreferenced ?? []),
      ...(options.manifest?.entries ?? []),
    ].map((entry) => [entry.pathname, entry]),
  )
  await mkdir(options.workDir, { recursive: true })
  const results = await mapPool(
    uniquePathnames(options.references),
    options.concurrency ?? 4,
    async (pathname): Promise<SeedResult['results'][number]> => {
      const unsafe = unsafePathname(pathname)
      if (unsafe) return { detail: unsafe, pathname, status: 'error' }
      const good = lastGood(known.get(pathname))
      const file = path.join(
        options.workDir,
        createHash('sha256').update(pathname).digest('hex'),
      )
      try {
        // The Blob API alone decides whether the store holds it: the CDN can
        // answer 200 for a blob just deleted, 404 for one just uploaded, or
        // an error while the store is fine.
        const held = await options.deps.blobSize(pathname)
        if (held !== null) {
          return good && typeof good.size === 'number' && held !== good.size
            ? {
                detail: 'the target holds other bytes',
                pathname,
                status: 'conflict',
              }
            : { pathname, status: 'present' }
        }
        if (!good?.key) return { pathname, status: 'no-copy' }
        if (options.dryRun) return { pathname, status: 'would-seed' }
        const copy = await options.deps.r2Download(good.key, file)
        if (
          copy.size !== good.size ||
          (good.sha256 !== null && copy.sha256 !== good.sha256)
        ) {
          return {
            detail: 'the R2 copy does not match the manifest',
            pathname,
            status: 'error',
          }
        }
        const put = await options.deps.blobPutCreateOnly(pathname, file, {
          contentType: good.contentType,
        })
        if (put === 'exists') {
          // The CDN can answer a cached 404 for a file already uploaded (an
          // earlier run's); the store's API is the authority on what it holds.
          return (await options.deps.blobSize(pathname)) === good.size
            ? { pathname, status: 'present' }
            : {
                detail: 'the target holds other bytes',
                pathname,
                status: 'conflict',
              }
        }
        const size = await options.deps.blobSize(pathname)
        return size === good.size
          ? { pathname, status: 'seeded' }
          : {
              detail: `after upload the store reports size ${size}`,
              pathname,
              status: 'error',
            }
      } catch (error) {
        return {
          detail: error instanceof Error ? error.message : String(error),
          pathname,
          status: 'error',
        }
      } finally {
        await rm(file, { force: true }).catch(() => undefined)
      }
    },
  )
  const counts: SeedResult['counts'] = {
    conflict: 0,
    error: 0,
    'no-copy': 0,
    present: 0,
    seeded: 0,
    'would-seed': 0,
  }
  for (const result of results) counts[result.status] += 1
  return { counts, results }
}

/** The lines a seed run prints: counts and opaque ids only. */
export function seedReport(result: SeedResult): string[] {
  const { counts } = result
  return [
    `Media seed: ${result.results.length} files — ${counts.seeded} seeded, ${counts.present} already present, ${counts['would-seed']} would be seeded, ${counts.conflict} held by other bytes, ${counts['no-copy']} with no backed-up copy, ${counts.error} errors.`,
    ...result.results
      .filter((entry) =>
        ['conflict', 'error', 'no-copy'].includes(entry.status),
      )
      .map((entry) => `  ${entry.status}: ${referenceId(entry.pathname)}`),
  ]
}

/**
 * The real create-only upload and size lookup, for `seed` only.
 *
 * @remarks Imported on demand: the scheduled backup runs on a bare checkout
 * with no `node_modules`, and holds no Blob credential.
 */
async function blobDeps(
  token: string,
): Promise<Pick<SeedDeps, 'blobPutCreateOnly' | 'blobSize'>> {
  const { BlobNotFoundError, head, put } = await import('@vercel/blob')
  const blobSize = async (pathname: string) => {
    try {
      return (await head(pathname, { token })).size
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null
      throw error
    }
  }
  const blobPutCreateOnly: SeedDeps['blobPutCreateOnly'] = async (
    pathname,
    file,
    { contentType },
  ) => {
    if ((await blobSize(pathname)) !== null) return 'exists'
    await put(pathname, await readFile(file), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: false,
      // The Payload Blob adapter's own default, so a seeded file caches like an uploaded one.
      cacheControlMaxAge: 60 * 60 * 24 * 365,
      ...(contentType ? { contentType } : {}),
      token,
    })
    return 'created'
  }
  return { blobPutCreateOnly, blobSize }
}

async function main(argv: string[]): Promise<number> {
  const { command, dryRun, out, sources } = parseArgs(argv)
  const bucket = process.env.R2_MEDIA_BACKUP_BUCKET
  if (!bucket) throw new PublicError('R2_MEDIA_BACKUP_BUCKET must be set')
  const fallback = process.env.MEDIA_BLOB_ORIGIN
  if (sources.some((source) => !source.origin) && !fallback) {
    throw new PublicError(
      'every --refs needs an --origin, or MEDIA_BLOB_ORIGIN must be set',
    )
  }
  const origin = sources[0]?.origin ?? fallback ?? ''
  const references = combineSources(
    await Promise.all(
      sources.map(async (source) =>
        parseReferences(await readFile(source.file, 'utf8')).map(
          (reference) => ({
            ...reference,
            origin: source.origin ?? fallback,
          }),
        ),
      ),
    ),
  )
  const deps = realDeps(bucket)
  const summary = process.env.GITHUB_STEP_SUMMARY

  if (command === 'backup') {
    if (!out) throw new PublicError('backup needs --out <dir>')
    const now = new Date()
    const prior = await latestManifest(deps)
    const manifest = await backup({
      deps,
      now,
      origin,
      previous: prior?.manifest ?? null,
      references,
      workDir: path.join(out, 'work'),
    })
    const file = path.join(out, 'manifest.json')
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`)
    const key = manifestKey(now)
    if (
      (await deps.r2PutCreateOnly(key, file, {
        contentType: 'application/json',
        metadata: {},
      })) === 'exists'
    ) {
      throw new PublicError(
        "a manifest with this run's timestamp already exists",
      )
    }
    const lines = backupReport(manifest, key)
    for (const line of lines) console.log(line)
    if (summary) await writeFile(summary, `${lines[0]}\n`, { flag: 'a' })
    return 0 // the check step decides pass or fail, from the manifest in R2
  }

  if (command === 'check') {
    const prior = await latestManifest(deps)
    if (!prior)
      throw new PublicError(
        'no manifest in the bucket: the backup has never run',
      )
    const result = await check({
      deps,
      manifest: prior.manifest,
      now: new Date(),
      references,
    })
    const lines = checkReport(result, prior.key)
    for (const line of lines) console.log(line)
    if (summary) await writeFile(summary, `${lines[0]}\n`, { flag: 'a' })
    return result.failures.length === 0 ? 0 : 1
  }

  if (command === 'seed') {
    // Writes to one store, the target, with its own token, never printed.
    const token = process.env.MEDIA_SEED_BLOB_READ_WRITE_TOKEN ?? ''
    const target = storeOriginFromToken(token)
    if (!target) {
      throw new PublicError(
        "seed needs MEDIA_SEED_BLOB_READ_WRITE_TOKEN, the target store's read-write token",
      )
    }
    if (sources.some((source) => (source.origin ?? fallback) !== target)) {
      throw new PublicError(
        "seed: every --origin must be the store the token writes to, so a database's files land in its own store",
      )
    }
    if (!out) throw new PublicError('seed needs --out <dir>')
    await mkdir(out, { recursive: true })
    const prior = await latestManifest(deps)
    // Its own scratch directory per run, so two runs sharing --out never
    // download into the file the other is about to upload; removed after.
    const workDir = await mkdtemp(path.join(out, 'seed-'))
    let result: SeedResult
    try {
      result = await seed({
        deps: {
          ...(await blobDeps(token)),
          r2Download: deps.r2Download,
        },
        dryRun,
        manifest: prior?.manifest ?? null,
        references,
        workDir,
      })
    } finally {
      // A cleanup failure never changes what the uploads did.
      await rm(workDir, { force: true, recursive: true }).catch(() => undefined)
    }
    for (const line of seedReport(result)) console.log(line)
    const { conflict, error, 'no-copy': noCopy } = result.counts
    return conflict + error + noCopy === 0 ? 0 : 1
  }

  throw new PublicError('unknown command (backup | check | seed)')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(publicFailureLine(error))
      process.exit(2)
    },
  )
}
