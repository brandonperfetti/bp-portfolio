import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * #567: adds the Projects case-study fields bpOS reads: `repository` (a GitHub
 * address kept apart from `link`), `cover_image_id` (a media upload) and
 * `case_study` (Lexical JSON).
 *
 * @remarks All three columns are nullable, so every existing project keeps
 * saving unchanged. No table is added, so no new `ENABLE ROW LEVEL SECURITY`
 * line is needed: `projects` already has RLS on.
 */
export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "projects" ADD COLUMN "repository" varchar;
  ALTER TABLE "projects" ADD COLUMN "cover_image_id" integer;
  ALTER TABLE "projects" ADD COLUMN "case_study" jsonb;
  ALTER TABLE "projects" ADD CONSTRAINT "projects_cover_image_id_media_id_fk" FOREIGN KEY ("cover_image_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;
  CREATE INDEX "projects_cover_image_idx" ON "projects" USING btree ("cover_image_id");`)
}

/**
 * Removes the three columns, dropping the cover-image foreign key and index
 * first.
 *
 * @remarks A rollback deletes any repository address, cover image link and
 * case-study body entered since `up`; the media rows themselves are kept.
 */
export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "projects" DROP CONSTRAINT "projects_cover_image_id_media_id_fk";
  
  DROP INDEX "projects_cover_image_idx";
  ALTER TABLE "projects" DROP COLUMN "repository";
  ALTER TABLE "projects" DROP COLUMN "cover_image_id";
  ALTER TABLE "projects" DROP COLUMN "case_study";`)
}
