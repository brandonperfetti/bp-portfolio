import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Route Projects (#582): redirect rows may reference a project, and each
 * project remembers the slug it was last published under.
 *
 * @remarks No new table, so no row-level-security change: `redirects_rels`
 * and both project tables already have RLS enabled.
 *
 * The backfill seeds `last_published_slug` from the slug of every project that
 * is published now, on the main row and on its latest version. Payload copies
 * a draft save from the latest version, so the value has to be there too, or
 * the first draft save after this migration would carry `NULL` forward and
 * an unpublish, rename and republish would write no redirect.
 */
export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "projects" ADD COLUMN "last_published_slug" varchar;
  ALTER TABLE "_projects_v" ADD COLUMN "version_last_published_slug" varchar;
  ALTER TABLE "redirects_rels" ADD COLUMN "projects_id" integer;
  ALTER TABLE "redirects_rels" ADD CONSTRAINT "redirects_rels_projects_fk" FOREIGN KEY ("projects_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "redirects_rels_projects_id_idx" ON "redirects_rels" USING btree ("projects_id");`)

  // Hand-written backfill (#582); see the TSDoc above.
  await db.execute(sql`
  UPDATE "projects"
     SET "last_published_slug" = "slug"
   WHERE "_status" = 'published' AND "slug" IS NOT NULL;
  UPDATE "_projects_v" v
     SET "version_last_published_slug" = p."slug"
    FROM "projects" p
   WHERE v."parent_id" = p."id"
     AND v."latest" = true
     AND p."_status" = 'published'
     AND p."slug" IS NOT NULL;`)
}

/**
 * Remove the column pair and the redirect relation. Rolling back deletes
 * every redirect row's link to a project: `ON DELETE cascade` on the
 * relation's foreign key does not apply to a dropped column, so a redirect
 * that pointed at a project is left with no destination and 404s.
 */
export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "redirects_rels" DROP CONSTRAINT "redirects_rels_projects_fk";
  DROP INDEX "redirects_rels_projects_id_idx";
  ALTER TABLE "projects" DROP COLUMN "last_published_slug";
  ALTER TABLE "_projects_v" DROP COLUMN "version_last_published_slug";
  ALTER TABLE "redirects_rels" DROP COLUMN "projects_id";`)
}
