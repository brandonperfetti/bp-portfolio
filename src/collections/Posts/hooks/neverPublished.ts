import { sql } from '@payloadcms/db-postgres'
import { APIError } from 'payload'
import type {
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionBeforeOperationHook,
  PayloadRequest,
} from 'payload'

import { isAgent } from '@/access/roles'
import { transactionDb } from '@/access/transactionDb'

/** The agent refusals, exported so tests pin the exact wording callers see. */
export const AGENT_POST_ERRORS = {
  operation:
    'An agent account cannot delete or duplicate a post, restore a version of one, or update several at once.',
  privateReference:
    'An agent account cannot refer to an account, a key or another internal record.',
  published:
    'An agent account can only edit a post that has never been published. Ask the owner to make this change.',
  publishedAt:
    'An agent account cannot set a publish date. Leave publishedAt empty.',
  scheduled:
    'This post is scheduled to publish, so an agent account cannot edit it. Ask the owner to cancel the schedule first.',
  slug: 'Another post already has this slug, and an agent account cannot share one.',
  status:
    'An agent account cannot publish or unpublish. Save the post with _status "draft" and ask the owner to publish it.',
} as const

const refuse = (reason: keyof typeof AGENT_POST_ERRORS): never => {
  throw new APIError(AGENT_POST_ERRORS[reason], 403, undefined, true)
}

type PublicationState = {
  /** Public now, or at any time before. */
  everPublished: boolean
  /** A publish date is stored on the live row or on the latest version. */
  hasPublishDate: boolean
  /** A scheduled publish or unpublish has not run yet. */
  scheduled: boolean
}

/**
 * What the database knows about a post's publication, read inside the write's
 * own transaction, with the live row locked unless the write is an owner's publish.
 *
 * @remarks Read with SQL, not through `originalDoc` or a Payload read: both of
 * those answer with the latest DRAFT, and a draft saved over a published post
 * says `draft` while the post is public. The row lock is what makes the answer
 * hold until the write commits: an owner's publish updates the same row, so
 * it either commits first and is seen here, or waits. The lock is its own
 * statement because a statement that waits for one keeps its old view of
 * every other table. It is the lock the write itself takes; `FOR UPDATE` would
 * deadlock two posts that list each other as related. Only an owner's publish
 * goes without: it sets the marker whatever it reads. Every other write of an
 * owner's needs it, or what it read before a publish would be stored over it.
 *
 * A published or marked row in `_posts_v` counts too. It catches a post that the
 * previous release published and unpublished after the migration had run but
 * before this code was live, which left the marker unset.
 */
const readPublicationState = async (
  req: PayloadRequest,
  id: number | string,
  lock: boolean,
): Promise<PublicationState> => {
  const db = await transactionDb(req)
  const locked = await db.execute(sql`
    SELECT _status = 'published' OR ever_published IS TRUE AS ever_published,
           published_at IS NOT NULL AS has_publish_date
      FROM posts WHERE id = ${Number(id)}
      ${lock ? sql`FOR NO KEY UPDATE` : sql``}`)
  const related = await db.execute(sql`
    SELECT EXISTS (
             SELECT 1 FROM _posts_v
              WHERE parent_id = ${Number(id)}
                AND (version__status = 'published' OR version_ever_published)
           ) AS published_version,
           EXISTS (
             SELECT 1 FROM _posts_v
              WHERE parent_id = ${Number(id)}
                AND latest
                AND version_published_at IS NOT NULL
           ) AS dated_version,
           EXISTS (
             SELECT 1 FROM payload_jobs
              WHERE task_slug = 'schedulePublish'
                AND completed_at IS NULL
                AND input->'doc'->>'relationTo' = 'posts'
                AND input->'doc'->>'value' = ${String(id)}
           ) AS scheduled`)

  const row = locked.rows[0]
  return {
    // No live row is not "never published": refuse what cannot be read.
    everPublished:
      !row ||
      row.ever_published === true ||
      related.rows[0]?.published_version === true,
    hasPublishDate:
      row?.has_publish_date === true || related.rows[0]?.dated_version === true,
    scheduled: related.rows[0]?.scheduled === true,
  }
}

/**
 * Refuse the post operations an agent never gets, and make its saves ordinary.
 *
 * @remarks Access refuses `delete` already. A duplicate is a `create` with the
 * source's fields, its publish date and status included, read with access
 * overridden; a restore is authorized by update access. Neither is told apart
 * by an access function, so both are refused by operation. So is an update by
 * `where`: one transaction over many posts would hold each of them for as long
 * as the agent likes. A create that asks for `published` with `draft: true` is
 * refused here because Payload turns it into a draft before any later hook
 * sees what was asked. The locale flags are refused with it: an unpublish of
 * all locales skips validation and overwrites the latest version in place.
 * Hooks also run where access does not (Local API with
 * `overrideAccess`).
 *
 * Every other agent save drops `draft` and `autosave`, which only choose
 * whether Payload validates and which row it writes. On a post that was never
 * published nothing is public either way, and without them an agent's post is
 * always complete and valid: an incomplete one placed under a page would make
 * the owner's rename of that page fail.
 */
export const refuseAgentPostOperations: CollectionBeforeOperationHook = ({
  args,
  operation,
  req,
}) => {
  if (!isAgent(req.user)) return args
  const { data, duplicateFromID, id, ...flags } = args as {
    data?: { _status?: unknown }
    duplicateFromID?: unknown
    id?: unknown
    publishAllLocales?: unknown
    publishSpecificLocale?: unknown
    unpublishAllLocales?: unknown
  }
  if (
    operation === 'delete' ||
    operation === 'restoreVersion' ||
    (operation === 'update' && (id === undefined || id === null)) ||
    (duplicateFromID !== undefined && duplicateFromID !== null)
  ) {
    refuse('operation')
  }
  if (
    data?._status === 'published' ||
    flags.publishAllLocales ||
    flags.publishSpecificLocale ||
    flags.unpublishAllLocales
  ) {
    refuse('status')
  }
  return operation === 'create' || operation === 'update'
    ? { ...args, autosave: false, draft: false }
    : args
}

/**
 * Whether a value refers to a record readers may not see, at any depth.
 *
 * @remarks Rich text and blocks store references as `{ relationTo, value }`,
 * and the draft readers populate them with access overridden.
 */
const refersToPrivateRecord = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return false
  const { relationTo } = value as { relationTo?: unknown }
  if (
    [relationTo]
      .flat()
      .some((slug) => /^(users$|payload-)/.test(String(slug ?? '')))
  ) {
    return true
  }
  return Object.values(value).some(refersToPrivateRecord)
}

/** Whether another post uses this slug, or will once its draft is published. */
const slugIsTaken = async (
  req: PayloadRequest,
  slug: unknown,
  id: unknown,
): Promise<boolean> => {
  if (slug === undefined || slug === null) return false
  const db = await transactionDb(req)
  const own = id === undefined ? null : Number(id)
  const { rows } = await db.execute(sql`
    SELECT 1 FROM posts WHERE slug = ${String(slug)} AND id IS DISTINCT FROM ${own}
    UNION ALL
    SELECT 1 FROM _posts_v
     WHERE version_slug = ${String(slug)} AND latest
       AND parent_id IS DISTINCT FROM ${own}
    LIMIT 1`)
  return rows.length > 0
}

/**
 * Hold an agent's write to a never-published post, and keep the record of
 * which posts those are (#489).
 *
 * @remarks For every writer: `everPublished` is set when the write publishes,
 * stays set for ever, and takes no value from the caller. It exists because
 * nothing else Payload stores survives: an unpublish puts `_status` back to
 * `draft`, and `maxPerDoc` prunes the published version after fifty saves.
 *
 * For an agent, all of these are refused, whatever combination of `draft`,
 * `autosave`, `_status` and locale flags the request used, because the test is
 * on the document about to be stored:
 *
 * - the result is not a draft;
 * - the result, the live row or the latest version carries a publish date
 *   (any value: `0` is a date to Postgres, and clearing the owner's is a
 *   change to it);
 * - the post is or ever was published;
 * - a scheduled publish or unpublish is pending: the job publishes whatever
 *   the latest version is when it runs, so an edit now would go public
 *   unreviewed (`guardScheduling` holds the other order);
 * - it refers to an account, a key or another internal record;
 * - another post has the slug, which would make the draft answer for it in
 *   preview.
 *
 * A `beforeChange` hook, so `data` is already merged with the stored document.
 */
export const enforceNeverPublished: CollectionBeforeChangeHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  const publishing = data._status === 'published'
  const state =
    operation === 'update'
      ? await readPublicationState(
          req,
          originalDoc?.id,
          isAgent(req.user) || !publishing,
        )
      : { everPublished: false, hasPublishDate: false, scheduled: false }

  if (isAgent(req.user)) {
    if (data._status !== 'draft') refuse('status')
    if (state.everPublished) refuse('published')
    if ((data.publishedAt ?? null) !== null || state.hasPublishDate) {
      refuse('publishedAt')
    }
    if (state.scheduled) refuse('scheduled')
    if (refersToPrivateRecord(data)) refuse('privateReference')
    if (await slugIsTaken(req, data.slug, originalDoc?.id)) refuse('slug')
  }

  const next = { ...data }
  // Only ever stored as true, so no write can undo it.
  if (publishing || state.everPublished) next.everPublished = true
  else delete next.everPublished
  return next
}

/**
 * Lock a post before it is deleted, versions and all.
 *
 * @remarks Payload deletes the versions first and the post last, the other way
 * round from `enforceNeverPublished`, which holds the post while its save
 * writes a version. Without this lock an owner's delete would deadlock with an
 * agent that keeps saving the draft, and fail each time.
 */
export const lockPostForDelete: CollectionBeforeDeleteHook = async ({
  id,
  req,
}) => {
  const db = await transactionDb(req)
  await db.execute(
    sql`SELECT id FROM posts WHERE id = ${Number(id)} FOR NO KEY UPDATE`,
  )
}
