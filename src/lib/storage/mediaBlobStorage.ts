import { vercelBlobStorage } from '@payloadcms/storage-vercel-blob'

import { buildMediaBlobUrl } from './mediaBlobUrl'

/**
 * The Vercel Blob storage plugin for the `media` collection, as
 * `src/payload.config.ts` installs it.
 *
 * @remarks Its own module so a test can run the real adapter with exactly
 * these options against an in-memory store (`mediaBlobStorage.test.ts`).
 *
 * **New uploads can never overwrite an existing object (#452).** Staging and
 * production shared one Blob store but not one database when this was
 * written; since #548 each has its own store (`docs/CONTENT_WORKFLOW.md`
 * § Gotchas), and the suffix still keeps every upload off any existing name.
 * Payload picks a "safe" filename by checking only this environment's `media`
 * rows (`getSafeFileName`), and the adapter always writes with
 * `allowOverwrite: true`
 * [source: storage-vercel-blob 3.94.2 `dist/uploadFile.js`], so a name free
 * here but used by the other environment was written over in place.
 * `addRandomSuffix: true` makes the store append a random token to every new
 * upload's pathname (`cover-1.png` → `cover-1-<random>.png`), so the pathname
 * written is one no existing object has. The adapter then sets the row's
 * `filename` to the pathname the store chose (`uploadFile.js`, through the
 * plugin's metadata write-back, `plugin-cloud-storage` `hooks/afterChange.js`),
 * so `url`, the media backup's filename-is-the-pathname check and a later
 * delete all name the row's own object. Nothing backfills: an existing row
 * keeps its filename and URL until its file is re-uploaded (a replacement,
 * crop or focal-point edit), which stores a suffixed name like any upload.
 *
 * One caller-facing cost: the doc a `create` returns carries the new
 * `filename` but the `url` built from the pre-suffix name, because the
 * plugin's `afterChange` merges the write-back onto a doc read before it
 * [source: plugin-cloud-storage 3.94.2 `hooks/afterChange.js`; payload
 * 3.94.2 `collections/operations/create.js`]. The stored row is right; a
 * caller that needs the URL reads the row back, as `POST /api/media/ingest`
 * does.
 *
 * Client uploads stay off: for those the adapter turns the suffix off
 * (`dist/adapter.js`, `addRandomSuffix && !isClientUpload`) and they would
 * set `_objectKey`, which flat Media refuses (#339).
 */
export function mediaBlobStorage({
  token,
}: {
  token: string | undefined
}): ReturnType<typeof vercelBlobStorage> {
  return vercelBlobStorage({
    // Never overwrite: every new upload gets a pathname of its own (#452).
    addRandomSuffix: true,
    // Insert the adapter's Media fields (`prefix`, `_objectKey`) whether or
    // not a token is set, so the schema is the same everywhere (#257).
    // Since 3.90 an enabled adapter always adds `_objectKey`; without this,
    // the tokenless `migrate:create` (CI's drift check, local dev) never
    // sees the column, the migration omits it, and every Media read on a
    // tokened deploy fails with Postgres 42703
    // [source: plugin-cloud-storage 3.90.2 dist/fields/getFields.js;
    // storage-vercel-blob 3.90.2 dist/index.js].
    alwaysInsertFields: true,
    enabled: Boolean(token),
    collections: {
      media: {
        // Emit the public blob origin as `media.url` instead of the
        // canonical-domain `/api/media/file/**` route, so OG/social and every
        // media URL resolves to where the bytes live regardless of the serving
        // host (fixes production-pinned OG image URLs that 404 off-production).
        // `generateFileURL` is checked before `disablePayloadAccessControl` in
        // the url afterRead hook, so the static file route stays registered.
        generateFileURL: ({ filename, prefix }) =>
          buildMediaBlobUrl({ filename, prefix }),
      },
    },
    token: token || '',
  })
}
