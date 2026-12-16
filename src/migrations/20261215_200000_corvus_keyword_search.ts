import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Corvus hybrid retrieval — the keyword half of the index.
 *
 * @remarks Adds `search_tsv`, a stored generated `tsvector` over a chunk's
 * title and text, and a GIN index on it. `buildKeywordQuery`
 * (`src/lib/ai/retrieval.ts`) matches a question's terms against it and scores
 * the matches with BM25, beside the existing pgvector search; the two lists are
 * merged by reciprocal rank fusion (`docs/AI.md` § Hybrid retrieval).
 *
 * Generated and stored, not computed per query, so nothing on the write path
 * changes: the hooks and the backfill keep writing the columns they always
 * have, and Postgres keeps this one in step on every insert and update. Adding
 * a stored generated column rewrites the table once; at a few hundred rows that
 * is a moment, and the table is a derived index the backfill can rebuild.
 *
 * `'english'` is the configuration the query side uses too, so stemming and
 * stop words agree on both sides ("projects" matches "project", "the" matches
 * nothing). The config is named explicitly, never `default_text_search_config`,
 * because a generated column must be immutable and a session setting is not.
 *
 * No RLS or grant change: this alters an existing table whose RLS and revokes
 * were set by `20260828_155359_corvus_embeddings`, and a new column and index
 * inherit them.
 */
export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    ALTER TABLE "corvus_embeddings"
      ADD COLUMN IF NOT EXISTS "search_tsv" tsvector
      GENERATED ALWAYS AS (
        to_tsvector('english', coalesce("title", '') || ' ' || "content")
      ) STORED;
  `)

  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "corvus_embeddings_search_tsv"
      ON "corvus_embeddings" USING gin ("search_tsv");
  `)
}

/**
 * Drop the keyword index and column; vector retrieval is untouched.
 *
 * @remarks Code that still issues the keyword query against a table without
 * the column fails that query, and `retrieveCorvusContext` then keeps the
 * vector results alone, so a rollback of the schema before the code degrades
 * to the pre-hybrid behavior rather than to an ungrounded answer.
 */
export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`DROP INDEX IF EXISTS "corvus_embeddings_search_tsv";`)

  await db.execute(
    sql`ALTER TABLE "corvus_embeddings" DROP COLUMN IF EXISTS "search_tsv";`,
  )
}
