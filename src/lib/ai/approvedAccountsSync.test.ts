import { describe, expect, it, vi } from 'vitest'

import {
  type ApprovedAccount,
  UnpublishableAccountError,
  approvedAccountDocId,
  chunkApprovedAccount,
} from '@/lib/ai/approvedAccounts'
import { syncApprovedAccounts } from '@/lib/ai/approvedAccountsSync'

/**
 * The `approved-account` write path (#559), asserted as counts and as the
 * rows a pass removes. The database is a recording fake, as in
 * `privateRepoSummariesSync.test.ts`.
 */

const { embedChunksMock } = vi.hoisted(() => ({
  embedChunksMock: vi.fn(async (values: readonly string[]) =>
    values.map(() => new Array(1536).fill(0.001)),
  ),
}))

vi.mock('@/lib/ai/embeddings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/embeddings')>()
  return { ...actual, embedChunks: embedChunksMock }
})

const account: ApprovedAccount = {
  slug: 'sample-account',
  title: 'A sample account',
  account: 'The team checked both paths and Brandon made the call.',
  notice: 'Brandon approved this account for Corvus.',
  sourceUrl: null,
}

function createFakeDb(
  indexed: Array<{ doc_id: number; title: string | null }> = [],
  stored: Record<number, Array<Record<string, unknown>>> = {},
) {
  const statements: string[] = []
  const deletedParams: number[][] = []
  return {
    statements,
    deletedParams,
    execute: async (query: unknown) => {
      const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? []
      const isText = (part: unknown) =>
        Array.isArray((part as { value?: unknown } | null)?.value)
      const text = chunks
        .filter(isText)
        .map((part) => (part as { value: string[] }).value.join(''))
        .join(' ')
      const params = chunks.filter((part) => !isText(part))
      statements.push(text)
      if (text.includes('DELETE')) {
        deletedParams.push(
          params.filter((value): value is number => typeof value === 'number'),
        )
      }
      if (text.includes('DISTINCT')) return { rows: indexed }
      if (text.includes('SELECT') && text.includes('chunk_index')) {
        const docId = params.find(
          (value): value is number =>
            typeof value === 'number' && stored[value] !== undefined,
        )
        return { rows: docId === undefined ? [] : stored[docId] }
      }
      return { rows: [], rowCount: 0 }
    },
  }
}

const storedRowFor = (entry: ApprovedAccount) => {
  const chunk = chunkApprovedAccount(entry)
  return {
    chunk_index: 0,
    content_hash: chunk.contentHash,
    visibility: chunk.visibility,
    published_at: null,
    source_url: chunk.sourceUrl,
    model: 'text-embedding-3-small',
  }
}

const indexedRowFor = (entry: ApprovedAccount) => ({
  doc_id: approvedAccountDocId(entry.slug),
  title: chunkApprovedAccount(entry).title,
})

const writes = (statements: string[]) =>
  statements.filter((text) => /INSERT|UPDATE|DELETE/.test(text))

describe('syncApprovedAccounts', () => {
  it('writes nothing for an empty allowlist', async () => {
    embedChunksMock.mockClear()
    const db = createFakeDb()
    const totals = await syncApprovedAccounts({ db, accounts: [] })
    expect(totals).toEqual({
      listed: 0,
      written: 0,
      skipped: 0,
      metadataUpdated: 0,
      deleted: 0,
    })
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('embeds a new account once, with its exact passage', async () => {
    embedChunksMock.mockClear()
    const db = createFakeDb()
    const totals = await syncApprovedAccounts({ db, accounts: [account] })
    expect(totals.written).toBe(1)
    expect(embedChunksMock).toHaveBeenCalledTimes(1)
    expect(embedChunksMock.mock.calls[0][0]).toEqual([
      chunkApprovedAccount(account).content,
    ])
  })

  it('skips an unchanged account with zero provider calls', async () => {
    embedChunksMock.mockClear()
    const id = approvedAccountDocId(account.slug)
    const db = createFakeDb([indexedRowFor(account)], {
      [id]: [storedRowFor(account)],
    })
    const totals = await syncApprovedAccounts({ db, accounts: [account] })
    expect(totals).toMatchObject({ written: 0, skipped: 1, deleted: 0 })
    expect(embedChunksMock).not.toHaveBeenCalled()
    expect(writes(db.statements)).toEqual([])
  })

  it('moves a changed source link without re-embedding', async () => {
    embedChunksMock.mockClear()
    const id = approvedAccountDocId(account.slug)
    const db = createFakeDb([indexedRowFor(account)], {
      [id]: [storedRowFor(account)],
    })
    const moved = { ...account, sourceUrl: '/projects' }
    const totals = await syncApprovedAccounts({ db, accounts: [moved] })
    expect(totals).toMatchObject({ metadataUpdated: 1, written: 0 })
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('sweeps an account the allowlist dropped', async () => {
    embedChunksMock.mockClear()
    const dropped = { ...account, slug: 'dropped-account', title: 'Dropped' }
    const db = createFakeDb([indexedRowFor(dropped)])
    const totals = await syncApprovedAccounts({ db, accounts: [] })
    expect(totals.deleted).toBe(1)
    expect(db.deletedParams).toEqual([
      [approvedAccountDocId('dropped-account')],
    ])
  })

  it('sweeps a row whose title is not the claiming entry’s', async () => {
    const id = approvedAccountDocId(account.slug)
    const db = createFakeDb([
      { doc_id: id, title: 'Someone else (approved account)' },
    ])
    const totals = await syncApprovedAccounts({ db, accounts: [account] })
    expect(totals.deleted).toBe(1)
    expect(totals.written).toBe(1)
  })

  it('sweeps before it embeds, so a failed embed still revokes', async () => {
    embedChunksMock.mockClear()
    embedChunksMock.mockRejectedValueOnce(new Error('provider down'))
    const dropped = { ...account, slug: 'dropped-account', title: 'Dropped' }
    const db = createFakeDb([indexedRowFor(dropped)])
    await expect(
      syncApprovedAccounts({ db, accounts: [account] }),
    ).rejects.toThrow('provider down')
    expect(db.deletedParams).toEqual([
      [approvedAccountDocId('dropped-account')],
    ])
  })

  it('refuses a bad entry after the sweep, writes nothing, and keeps its row', async () => {
    embedChunksMock.mockClear()
    const bad = { ...account, account: 'See https://example.com.' }
    const dropped = { ...account, slug: 'dropped-account', title: 'Dropped' }
    const db = createFakeDb([indexedRowFor(account), indexedRowFor(dropped)])
    await expect(syncApprovedAccounts({ db, accounts: [bad] })).rejects.toThrow(
      UnpublishableAccountError,
    )
    // The dropped account is revoked; the refused one keeps its last row.
    expect(db.deletedParams).toEqual([
      [approvedAccountDocId('dropped-account')],
    ])
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('keeps the row of a refused entry whose title also changed', async () => {
    // Renamed and broken in one edit: the stored row carries the old title,
    // and the refusal must still protect it (Standards review, #559).
    embedChunksMock.mockClear()
    const renamedAndBroken = { ...account, title: 'New title', notice: '' }
    const db = createFakeDb([indexedRowFor(account)])
    await expect(
      syncApprovedAccounts({ db, accounts: [renamedAndBroken] }),
    ).rejects.toThrow(UnpublishableAccountError)
    expect(db.deletedParams).toEqual([])
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('refuses two entries that share a slug', async () => {
    const db = createFakeDb()
    await expect(
      syncApprovedAccounts({
        db,
        accounts: [account, { ...account, title: 'Another title' }],
      }),
    ).rejects.toThrow(/derive doc_id/)
    expect(writes(db.statements)).toEqual([])
  })

  it('counts on a dry run and writes nothing', async () => {
    embedChunksMock.mockClear()
    const dropped = { ...account, slug: 'dropped-account', title: 'Dropped' }
    const db = createFakeDb([indexedRowFor(dropped)])
    const totals = await syncApprovedAccounts({
      db,
      accounts: [account],
      dryRun: true,
    })
    expect(totals).toMatchObject({ written: 1, deleted: 1 })
    expect(embedChunksMock).not.toHaveBeenCalled()
    expect(writes(db.statements)).toEqual([])
  })

  it('stops after the sweep once aborted', async () => {
    embedChunksMock.mockClear()
    const controller = new AbortController()
    controller.abort()
    const db = createFakeDb()
    await expect(
      syncApprovedAccounts({
        db,
        accounts: [account],
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow()
    expect(embedChunksMock).not.toHaveBeenCalled()
  })
})
