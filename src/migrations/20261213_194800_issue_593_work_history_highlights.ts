import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Add ordered résumé highlights without rewriting existing Work History rows.
 *
 * @remarks Rollback drops only the highlights table and any entries added to it.
 */
export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
  CREATE TABLE "work_history_highlights" (
    "_order" integer NOT NULL,
    "_parent_id" integer NOT NULL,
    "id" varchar PRIMARY KEY NOT NULL,
    "text" varchar NOT NULL
  );

  ALTER TABLE "work_history_highlights" ADD CONSTRAINT "work_history_highlights_parent_id_fk" FOREIGN KEY ("_parent_id") REFERENCES "public"."work_history"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "work_history_highlights_order_idx" ON "work_history_highlights" USING btree ("_order");
  CREATE INDEX "work_history_highlights_parent_id_idx" ON "work_history_highlights" USING btree ("_parent_id");`)

  await db.execute(
    sql`ALTER TABLE "work_history_highlights" ENABLE ROW LEVEL SECURITY;`,
  )
}

export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
  DROP TABLE "work_history_highlights" CASCADE;`)
}
