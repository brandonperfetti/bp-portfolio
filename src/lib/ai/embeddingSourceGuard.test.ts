import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { describe, expect, it, vi } from 'vitest'

import { guardEmbeddingSource } from './embeddingSourceGuard'

const snapshot = {
  id: 12,
  updatedAt: '2026-11-27T13:00:00.000Z',
  _status: 'published',
}

describe('guardEmbeddingSource', () => {
  function database(rows: unknown[]) {
    const execute = vi.fn().mockResolvedValueOnce({ rows })
    const transaction = vi.fn(async (run) => run({ execute }))
    return {
      execute,
      transaction,
      db: { transaction } as unknown as PostgresAdapter['drizzle'],
    }
  }

  it('runs the embedding statement in the same transaction as the snapshot check', async () => {
    const { db, execute, transaction } = database([{ id: 12 }])
    const statement = sql`select 1`
    execute.mockResolvedValueOnce({ rows: [{ value: 1 }] })

    await expect(
      guardEmbeddingSource(db, 'pages', snapshot).execute(statement),
    ).resolves.toEqual({ rows: [{ value: 1 }] })
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenNthCalledWith(2, statement)
  })

  it('accepts a row with no status, so the store can delete its rows (#581)', async () => {
    const { db, execute } = database([{ id: 12 }])
    execute.mockResolvedValueOnce({ rows: [] })
    const { _status: _ignored, ...withoutStatus } = snapshot
    void _ignored

    await expect(
      guardEmbeddingSource(db, 'projects', withoutStatus).execute(
        sql`select 1`,
      ),
    ).resolves.toEqual({ rows: [] })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('leaves embeddings untouched when the source snapshot no longer matches', async () => {
    const { db, execute } = database([])
    await expect(
      guardEmbeddingSource(db, 'pages', snapshot).execute(sql`select 1`),
    ).rejects.toThrow('Embedding snapshot changed')
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
