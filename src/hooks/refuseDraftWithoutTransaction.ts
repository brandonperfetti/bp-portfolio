import { APIError, type CollectionBeforeChangeHook } from 'payload'

/**
 * Refuse an update that writes a draft status without a transaction (#581).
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
 * transaction, and the admin, REST and MCP always have one. A create, or a
 * publish, carries no withdrawal and goes through.
 */
export const refuseDraftWithoutTransaction: CollectionBeforeChangeHook =
  async ({ data, operation, req }) => {
    if (operation !== 'update' || data?._status !== 'draft') return data
    if (await req.transactionID) return data
    throw new APIError(
      'Saving a draft or unpublishing needs a transaction, so its Corvus rows are removed with it.',
      400,
    )
  }
