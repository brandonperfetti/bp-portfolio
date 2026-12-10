import { APIError, type CollectionBeforeChangeHook } from 'payload'

/**
 * Refuse an update that writes any status but `published` without a
 * transaction (#581).
 *
 * @remarks An unpublish has to take the document's Corvus rows with it, and
 * `refreshCorvusEmbeddings` deletes them inside the content transaction, so a
 * failed delete undoes the unpublish rather than leaving withdrawn content
 * retrievable. With no transaction (a Local-API `disableTransaction` update)
 * that delete would run after the unpublish had already persisted, and a
 * failure would only be logged.
 *
 * By `beforeChange` an unpublish and a draft save are the same write:
 * Payload stamps `data._status: 'draft'` on a `draft: true` update, and
 * an unpublish sends that value itself (see `draftSaveIntent.ts`). Both are
 * refused, which costs nothing real: no caller in the repo writes without a
 * transaction, and the admin, REST and MCP always have one. An explicit
 * `null` status is refused too: the column is nullable, and a row with no
 * status is withdrawn as surely as a draft. A create, a publish, or an edit
 * that sends no status carries no withdrawal and goes through.
 */
export const refuseDraftWithoutTransaction: CollectionBeforeChangeHook =
  async ({ data, operation, req }) => {
    const status: unknown = data?._status
    if (operation !== 'update' || status === undefined) return data
    if (status === 'published') return data
    if (await req.transactionID) return data
    throw new APIError(
      'Saving a draft or unpublishing needs a transaction, so its Corvus delete commits with it.',
      400,
    )
  }
