import { sql, type PostgresAdapter } from '@payloadcms/db-postgres'
import { describe, expect, it, vi } from 'vitest'

import {
  EmbeddingSourceChangedError,
  guardEmbeddingSource,
  guardFlatEmbeddingSource,
} from './embeddingSourceGuard'

const snapshot = {
  id: 12,
  updatedAt: '2026-11-27T13:00:00.000Z',
  _status: 'published',
}

/** The literal text of a drizzle `sql` template, nested fragments included. */
function sqlText(node: unknown): string {
  if (typeof node !== 'object' || node === null) return ''
  const { queryChunks, value } = node as {
    queryChunks?: unknown[]
    value?: unknown
  }
  if (Array.isArray(queryChunks)) return queryChunks.map(sqlText).join('')
  return Array.isArray(value) ? value.join('') : ''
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
    // Null-safe: `=` would never match a missing status.
    const text = sqlText(execute.mock.calls[0][0])
    expect(text).toContain('"_status"::text IS NOT DISTINCT FROM')
    expect(text).not.toContain('published_at')
  })

  it('leaves embeddings untouched when the source snapshot no longer matches', async () => {
    const { db, execute } = database([])
    await expect(
      guardEmbeddingSource(db, 'pages', snapshot).execute(sql`select 1`),
    ).rejects.toThrow('Embedding snapshot changed')
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('guardFlatEmbeddingSource', () => {
  it('throws a typed error when a later write moved the row (#581)', async () => {
    const check = vi.fn().mockResolvedValueOnce({ rows: [] })
    const db = {
      execute: vi.fn().mockResolvedValueOnce({ rows: [{ revision: '42' }] }),
      transaction: vi.fn(async (run) => run({ execute: check })),
    } as unknown as PostgresAdapter['drizzle']

    const guard = await guardFlatEmbeddingSource(db, 'projects', 7)

    await expect(guard?.execute(sql`select 1`)).rejects.toBeInstanceOf(
      EmbeddingSourceChangedError,
    )
    expect(check).toHaveBeenCalledTimes(1)
  })
})
