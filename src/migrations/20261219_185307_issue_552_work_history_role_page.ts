import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Add the optional `role_page` column to Work History (#552).
 *
 * @remarks Additive and nullable: every existing row reads back `NULL`, which
 * cites `/work/<slug>` exactly as before. No new table, so no RLS line is
 * owed. Rollback drops the column and any role pages written to it; a row that
 * named one falls back to citing its own slug.
 */
export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "work_history" ADD COLUMN "role_page" varchar;`)
}

export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "work_history" DROP COLUMN "role_page";`)
}
