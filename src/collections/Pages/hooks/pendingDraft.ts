import { sql } from '@payloadcms/db-postgres'
import type { PayloadRequest } from 'payload'

import { transactionDb } from '@/access/transactionDb'
import { resolveChildPath } from '@/fields/slug/documentPath'
import type { SlugRoutedCollection } from '@/fields/slug/slugPaths'

/**
 * Takes a published document's pending draft out of the way of one update, so
 * that update starts from what is published (#443).
 *
 * @param req - The request whose transaction the update belongs to.
 * @param collection - The document's collection.
 * @param id - The document's id.
 * @returns `restore`, to call once the move has been written, or `null` when
 * the document has no pending draft.
 *
 * @remarks An update by id starts from the document's **latest** version, so
 * one that sends no fields publishes the pending draft's content, or takes the
 * document offline with the draft's status. No argument asks for the published
 * version instead. With no version marked latest, Payload reads the main row,
 * which is the published document
 * `[source: payload 3.94.2 versions/getLatestCollectionVersion.js]`.
 *
 * The draft's own row is kept rather than copied, so its blocks, rich text and
 * relations are untouched. `restore` makes it the latest version again, newer
 * than the one the update saved, and gives it the path its own slug and parent
 * compose now, which is what its preview opens.
 */
export const setAsidePendingDraft = async (
  req: PayloadRequest,
  collection: SlugRoutedCollection,
  id: number | string,
): Promise<(() => Promise<void>) | null> => {
  const db = await transactionDb(req)
  const versions = sql.identifier(`_${collection}_v`)
  // The document before its versions, the order every save of a post takes its
  // locks in (`lockPostUpdate`): the other order deadlocks with an autosave.
  await db.execute(sql`
    SELECT id FROM ${sql.identifier(collection)}
    WHERE id = ${id} FOR NO KEY UPDATE`)
  const { rows } = await db.execute(sql`
    UPDATE ${versions} SET latest = false
    WHERE parent_id = ${id} AND latest AND version__status = 'draft'
    RETURNING id, version_slug AS slug, version_parent_id AS parent,
      extract(epoch FROM updated_at)::float8 AS at`)
  // Two can be marked latest, when clocks differ: Payload reads the newest.
  const [draft] = (
    rows as {
      at: number
      id: number
      parent: number | null
      slug: string | null
    }[]
  ).sort((a, b) => b.at - a.at)
  if (!draft) return null

  return async () => {
    // A post outside every page stores no path; a draft with no slug keeps its.
    const unplaced = collection === 'posts' && draft.parent === null
    const path =
      unplaced || !draft.slug
        ? null
        : await resolveChildPath(req, draft.slug, draft.parent)
    await db.execute(sql`
      UPDATE ${versions} SET latest = false
      WHERE parent_id = ${id} AND latest`)
    // Newer than every other version by the database's own values: the admin
    // and Payload both tell a pending draft by its time, and two clocks differ.
    await db.execute(sql`
      UPDATE ${versions} AS v
      SET latest = true,
          version_path = CASE WHEN ${unplaced} THEN NULL
            ELSE COALESCE(${path}, v.version_path) END,
          updated_at = newest.at,
          version_updated_at = newest.at
      FROM (
        SELECT max(updated_at) + interval '1 millisecond' AS at
        FROM ${versions} WHERE parent_id = ${id}
      ) AS newest
      WHERE v.id = ${draft.id}`)
  }
}
