import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  // Hand-written (#581). The slug becomes unique, because /projects/<slug>
  // (#582) and bpOS resolve a project by it. Two projects sharing one is a
  // content decision, so this stops the deploy and names them rather than
  // rewriting a slug a link may already use. Runs first, so nothing below
  // has changed when it stops.
  await db.execute(sql`
  DO $$
  DECLARE duplicates text;
  BEGIN
    SELECT string_agg(format('%L (ids %s)', "slug", ids), ', ')
      INTO duplicates
      FROM (
        SELECT "slug", string_agg("id"::text, ', ' ORDER BY "id") AS ids
          FROM "projects"
         WHERE "slug" IS NOT NULL
         GROUP BY "slug"
        HAVING count(*) > 1
      ) d;
    IF duplicates IS NOT NULL THEN
      RAISE EXCEPTION 'projects.slug must be unique before #581 can add the constraint; rename one project of each: %', duplicates;
    END IF;
  END $$;`)

  await db.execute(sql`
   CREATE TYPE "public"."enum_projects_status" AS ENUM('draft', 'published');
  CREATE TYPE "public"."enum__projects_v_version_status" AS ENUM('draft', 'published');
  CREATE TABLE "_projects_v" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"parent_id" integer,
  	"version_title" varchar,
  	"version_description" varchar,
  	"version_link" varchar,
  	"version_repository" varchar,
  	"version_link_label" varchar,
  	"version_logo_id" integer,
  	"version_cover_image_id" integer,
  	"version_case_study" jsonb,
  	"version_featured" boolean DEFAULT false,
  	"version_year" numeric,
  	"version_sort_order" numeric,
  	"version_slug" varchar,
  	"version_slug_lock" boolean DEFAULT true,
  	"version_updated_at" timestamp(3) with time zone,
  	"version_created_at" timestamp(3) with time zone,
  	"version__status" "enum__projects_v_version_status" DEFAULT 'draft',
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"latest" boolean
  );
  
  CREATE TABLE "_projects_v_rels" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"order" integer,
  	"parent_id" integer NOT NULL,
  	"path" varchar NOT NULL,
  	"tech_stack_id" integer
  );
  
  DROP INDEX "projects_slug_idx";
  ALTER TABLE "projects" ALTER COLUMN "title" DROP NOT NULL;
  ALTER TABLE "projects" ADD COLUMN "_status" "enum_projects_status" DEFAULT 'draft';
  ALTER TABLE "_projects_v" ADD CONSTRAINT "_projects_v_parent_id_projects_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "_projects_v" ADD CONSTRAINT "_projects_v_version_logo_id_media_id_fk" FOREIGN KEY ("version_logo_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "_projects_v" ADD CONSTRAINT "_projects_v_version_cover_image_id_media_id_fk" FOREIGN KEY ("version_cover_image_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "_projects_v_rels" ADD CONSTRAINT "_projects_v_rels_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."_projects_v"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "_projects_v_rels" ADD CONSTRAINT "_projects_v_rels_tech_stack_fk" FOREIGN KEY ("tech_stack_id") REFERENCES "public"."tech_stack"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "_projects_v_parent_idx" ON "_projects_v" USING btree ("parent_id");
  CREATE INDEX "_projects_v_version_version_logo_idx" ON "_projects_v" USING btree ("version_logo_id");
  CREATE INDEX "_projects_v_version_version_cover_image_idx" ON "_projects_v" USING btree ("version_cover_image_id");
  CREATE INDEX "_projects_v_version_version_slug_idx" ON "_projects_v" USING btree ("version_slug");
  CREATE INDEX "_projects_v_version_version_updated_at_idx" ON "_projects_v" USING btree ("version_updated_at");
  CREATE INDEX "_projects_v_version_version_created_at_idx" ON "_projects_v" USING btree ("version_created_at");
  CREATE INDEX "_projects_v_version_version__status_idx" ON "_projects_v" USING btree ("version__status");
  CREATE INDEX "_projects_v_created_at_idx" ON "_projects_v" USING btree ("created_at");
  CREATE INDEX "_projects_v_updated_at_idx" ON "_projects_v" USING btree ("updated_at");
  CREATE INDEX "_projects_v_latest_idx" ON "_projects_v" USING btree ("latest");
  CREATE INDEX "_projects_v_rels_order_idx" ON "_projects_v_rels" USING btree ("order");
  CREATE INDEX "_projects_v_rels_parent_idx" ON "_projects_v_rels" USING btree ("parent_id");
  CREATE INDEX "_projects_v_rels_path_idx" ON "_projects_v_rels" USING btree ("path");
  CREATE INDEX "_projects_v_rels_tech_stack_id_idx" ON "_projects_v_rels" USING btree ("tech_stack_id");
  CREATE INDEX "projects__status_idx" ON "projects" USING btree ("_status");
  CREATE UNIQUE INDEX "projects_slug_idx" ON "projects" USING btree ("slug");`)

  // RLS on the new tables, in the same migration (#72, docs/PAYLOAD.md).
  await db.execute(sql`
  ALTER TABLE "_projects_v" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "_projects_v_rels" ENABLE ROW LEVEL SECURITY;`)

  // Hand-written (#581). Every project that exists before drafts were turned
  // on was live, so it stays live: the generated column defaults to 'draft',
  // which would hide every project at deploy. The down migration drops
  // `_status`, so up after a rollback publishes every project again, including
  // one that was a draft before the rollback.
  //
  // Each one also gets a version row, published and latest, carrying its
  // current fields and tech relations. The admin list and every draft read
  // query the versions table only (`queryDrafts` reads
  // `_projects_v` where `latest`), so a project with no version row would
  // vanish from /admin until someone saved it.
  await db.execute(sql`
  UPDATE "projects" SET "_status" = 'published';

  INSERT INTO "_projects_v" (
    "parent_id", "version_title", "version_description", "version_link",
    "version_repository", "version_link_label", "version_logo_id",
    "version_cover_image_id", "version_case_study", "version_featured",
    "version_year", "version_sort_order", "version_slug", "version_slug_lock",
    "version_updated_at", "version_created_at", "version__status",
    "created_at", "updated_at", "latest"
  )
  SELECT
    "id", "title", "description", "link",
    "repository", "link_label", "logo_id",
    "cover_image_id", "case_study", "featured",
    "year", "sort_order", "slug", "slug_lock",
    "updated_at", "created_at", 'published',
    "updated_at", "updated_at", true
  FROM "projects";

  INSERT INTO "_projects_v_rels" ("order", "parent_id", "path", "tech_stack_id")
  SELECT r."order", v."id", 'version.' || r."path", r."tech_stack_id"
  FROM "projects_rels" r
  JOIN "_projects_v" v ON v."parent_id" = r."parent_id";`)
}

export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "_projects_v" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "_projects_v_rels" DISABLE ROW LEVEL SECURITY;
  DROP TABLE "_projects_v" CASCADE;
  DROP TABLE "_projects_v_rels" CASCADE;
  DROP INDEX "projects__status_idx";
  DROP INDEX "projects_slug_idx";
  -- A draft may be saved without a title, which NOT NULL would refuse; name it
  -- so the rollback cannot fail on it, as the authors down migration did (#579).
  UPDATE "projects" SET "title" = 'Untitled project' WHERE "title" IS NULL;
  ALTER TABLE "projects" ALTER COLUMN "title" SET NOT NULL;
  CREATE INDEX "projects_slug_idx" ON "projects" USING btree ("slug");
  ALTER TABLE "projects" DROP COLUMN "_status";
  DROP TYPE "public"."enum_projects_status";
  DROP TYPE "public"."enum__projects_v_version_status";`)
}
