import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * The Certifications collection (#566): its table, its draft-versions table,
 * and a `_rels` table for each, because `tech` is a `hasMany` relationship.
 *
 * ## RLS on every one of them (#72 convention)
 *
 * All four tables are new, so all four owe
 * `ALTER TABLE … ENABLE ROW LEVEL SECURITY;` **in this file**:
 * `docs/PAYLOAD.md` §"New-table RLS convention (#72)", gated by
 * `scripts/check-migrations-rls.mjs`. Payload connects as the owner, so this
 * changes nothing for the app; it keeps Supabase's Data API roles out.
 * `payload_locked_documents_rels` only gains a column, and RLS is a table
 * property, so it owes nothing new. The generated `down` already disables RLS
 * before dropping each table.
 */

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE TYPE "public"."enum_certifications_status" AS ENUM('draft', 'published');
  CREATE TYPE "public"."enum__certifications_v_version_status" AS ENUM('draft', 'published');
  CREATE TABLE "certifications" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"name" varchar,
  	"issuer" varchar,
  	"credential_url" varchar,
  	"credential_id" varchar,
  	"badge_id" integer,
  	"issued_date" timestamp(3) with time zone,
  	"expiry_date" timestamp(3) with time zone,
  	"sort_order" numeric,
  	"slug" varchar,
  	"slug_lock" boolean DEFAULT true,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"_status" "enum_certifications_status" DEFAULT 'draft'
  );
  
  CREATE TABLE "certifications_rels" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"order" integer,
  	"parent_id" integer NOT NULL,
  	"path" varchar NOT NULL,
  	"tech_stack_id" integer
  );
  
  CREATE TABLE "_certifications_v" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"parent_id" integer,
  	"version_name" varchar,
  	"version_issuer" varchar,
  	"version_credential_url" varchar,
  	"version_credential_id" varchar,
  	"version_badge_id" integer,
  	"version_issued_date" timestamp(3) with time zone,
  	"version_expiry_date" timestamp(3) with time zone,
  	"version_sort_order" numeric,
  	"version_slug" varchar,
  	"version_slug_lock" boolean DEFAULT true,
  	"version_updated_at" timestamp(3) with time zone,
  	"version_created_at" timestamp(3) with time zone,
  	"version__status" "enum__certifications_v_version_status" DEFAULT 'draft',
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"latest" boolean
  );
  
  CREATE TABLE "_certifications_v_rels" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"order" integer,
  	"parent_id" integer NOT NULL,
  	"path" varchar NOT NULL,
  	"tech_stack_id" integer
  );
  
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "certifications_id" integer;
  ALTER TABLE "certifications" ADD CONSTRAINT "certifications_badge_id_media_id_fk" FOREIGN KEY ("badge_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "certifications_rels" ADD CONSTRAINT "certifications_rels_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."certifications"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "certifications_rels" ADD CONSTRAINT "certifications_rels_tech_stack_fk" FOREIGN KEY ("tech_stack_id") REFERENCES "public"."tech_stack"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "_certifications_v" ADD CONSTRAINT "_certifications_v_parent_id_certifications_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."certifications"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "_certifications_v" ADD CONSTRAINT "_certifications_v_version_badge_id_media_id_fk" FOREIGN KEY ("version_badge_id") REFERENCES "public"."media"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "_certifications_v_rels" ADD CONSTRAINT "_certifications_v_rels_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."_certifications_v"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "_certifications_v_rels" ADD CONSTRAINT "_certifications_v_rels_tech_stack_fk" FOREIGN KEY ("tech_stack_id") REFERENCES "public"."tech_stack"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "certifications_badge_idx" ON "certifications" USING btree ("badge_id");
  CREATE UNIQUE INDEX "certifications_slug_idx" ON "certifications" USING btree ("slug");
  CREATE INDEX "certifications_updated_at_idx" ON "certifications" USING btree ("updated_at");
  CREATE INDEX "certifications_created_at_idx" ON "certifications" USING btree ("created_at");
  CREATE INDEX "certifications__status_idx" ON "certifications" USING btree ("_status");
  CREATE INDEX "certifications_rels_order_idx" ON "certifications_rels" USING btree ("order");
  CREATE INDEX "certifications_rels_parent_idx" ON "certifications_rels" USING btree ("parent_id");
  CREATE INDEX "certifications_rels_path_idx" ON "certifications_rels" USING btree ("path");
  CREATE INDEX "certifications_rels_tech_stack_id_idx" ON "certifications_rels" USING btree ("tech_stack_id");
  CREATE INDEX "_certifications_v_parent_idx" ON "_certifications_v" USING btree ("parent_id");
  CREATE INDEX "_certifications_v_version_version_badge_idx" ON "_certifications_v" USING btree ("version_badge_id");
  CREATE INDEX "_certifications_v_version_version_slug_idx" ON "_certifications_v" USING btree ("version_slug");
  CREATE INDEX "_certifications_v_version_version_updated_at_idx" ON "_certifications_v" USING btree ("version_updated_at");
  CREATE INDEX "_certifications_v_version_version_created_at_idx" ON "_certifications_v" USING btree ("version_created_at");
  CREATE INDEX "_certifications_v_version_version__status_idx" ON "_certifications_v" USING btree ("version__status");
  CREATE INDEX "_certifications_v_created_at_idx" ON "_certifications_v" USING btree ("created_at");
  CREATE INDEX "_certifications_v_updated_at_idx" ON "_certifications_v" USING btree ("updated_at");
  CREATE INDEX "_certifications_v_latest_idx" ON "_certifications_v" USING btree ("latest");
  CREATE INDEX "_certifications_v_rels_order_idx" ON "_certifications_v_rels" USING btree ("order");
  CREATE INDEX "_certifications_v_rels_parent_idx" ON "_certifications_v_rels" USING btree ("parent_id");
  CREATE INDEX "_certifications_v_rels_path_idx" ON "_certifications_v_rels" USING btree ("path");
  CREATE INDEX "_certifications_v_rels_tech_stack_id_idx" ON "_certifications_v_rels" USING btree ("tech_stack_id");
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_certifications_fk" FOREIGN KEY ("certifications_id") REFERENCES "public"."certifications"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "payload_locked_documents_rels_certifications_id_idx" ON "payload_locked_documents_rels" USING btree ("certifications_id");
  ALTER TABLE "certifications" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "certifications_rels" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "_certifications_v" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "_certifications_v_rels" ENABLE ROW LEVEL SECURITY;`)
}

/**
 * Remove the collection: the locked-documents column first, then the four
 * tables and the two status enums.
 *
 * @remarks The order is by hand. As generated, dropping the `certifications`
 * table with `CASCADE` came first and removed the locked-documents foreign key
 * with it, so the explicit `DROP CONSTRAINT` after it failed and the rollback
 * aborted.
 * Rolling back deletes every stored certification and its version history;
 * tech-stack rows and media are untouched, since only the join rows reference
 * them.
 */
export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  // Reordered by hand from the generated statements: the locked-documents
  // column goes first. Generated, `DROP TABLE "certifications" CASCADE` already
  // removed that column's foreign key, so the explicit `DROP CONSTRAINT` that
  // followed failed and the rollback aborted [measured: scratch pgvector:pg16,
  // 2026-12-08, "constraint … does not exist"].
  await db.execute(sql`
   ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT "payload_locked_documents_rels_certifications_fk";
  DROP INDEX "payload_locked_documents_rels_certifications_id_idx";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "certifications_id";
  ALTER TABLE "certifications" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "certifications_rels" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "_certifications_v" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "_certifications_v_rels" DISABLE ROW LEVEL SECURITY;
  DROP TABLE "certifications" CASCADE;
  DROP TABLE "certifications_rels" CASCADE;
  DROP TABLE "_certifications_v" CASCADE;
  DROP TABLE "_certifications_v_rels" CASCADE;
  DROP TYPE "public"."enum_certifications_status";
  DROP TYPE "public"."enum__certifications_v_version_status";`)
}
