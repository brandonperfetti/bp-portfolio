import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * #489: account roles, and the two facts the agent role is decided on.
 *
 * **Safe while the previous release still serves.** The build runs this before
 * the new code is live. Every column is nullable or has a default, so the old
 * code's inserts, which name their columns, keep working. What it writes in
 * between fails closed once the new code is live: an account it inserts has a
 * NULL role and so no access, an upload has no uploader and so is no agent's,
 * and a post it publishes is recognised from its status, its published version
 * or its publish date even though the marker was not set.
 *
 * **Every existing account becomes an owner**, which is the access it has
 * today; its MCP keys act as it and so keep theirs.
 *
 * **`ever_published` is backfilled wide.** A post that was unpublished long
 * ago may have lost its published version to `maxPerDoc`, but publishing
 * filled `published_at` and unpublishing does not clear it. So a draft that
 * merely has a date counts as published too: an agent cannot edit it, and the
 * owner can. `_posts_v` carries the same value because update access is tested
 * on the latest version's row.
 *
 * No new table, so no RLS statement.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE TYPE "public"."enum_users_role" AS ENUM('owner', 'agent');
  ALTER TABLE "posts" ADD COLUMN "ever_published" boolean DEFAULT false;
  ALTER TABLE "_posts_v" ADD COLUMN "version_ever_published" boolean DEFAULT false;
  ALTER TABLE "media" ADD COLUMN "uploaded_by" numeric;
  ALTER TABLE "users" ADD COLUMN "role" "enum_users_role";

  UPDATE "users" SET "role" = 'owner';

  UPDATE "posts" SET "ever_published" = true
   WHERE "_status" = 'published'
      OR "published_at" IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM "_posts_v" v
         WHERE v."parent_id" = "posts"."id"
           AND (v."version__status" = 'published' OR v."version_published_at" IS NOT NULL)
      );
  UPDATE "_posts_v" SET "version_ever_published" = true
   WHERE "parent_id" IN (SELECT "id" FROM "posts" WHERE "ever_published");`)
}

/**
 * Refuses while any account is not an owner.
 *
 * @remarks Without the column, and under the code that predates it, every
 * account has the whole CMS, so dropping the column would promote every agent
 * account. Delete those accounts (and with them their keys' power) first. The
 * lock makes the check hold: without it, an account inserted by a transaction
 * that commits after the check would lose its role with the column.
 */
export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;
   DO $$
   BEGIN
     IF EXISTS (SELECT 1 FROM "users" WHERE "role" IS DISTINCT FROM 'owner') THEN
       RAISE EXCEPTION 'issue_489 down refused: delete the accounts that are not owners first, because the previous release gives every account full access';
     END IF;
   END $$;

  ALTER TABLE "posts" DROP COLUMN "ever_published";
  ALTER TABLE "_posts_v" DROP COLUMN "version_ever_published";
  ALTER TABLE "media" DROP COLUMN "uploaded_by";
  ALTER TABLE "users" DROP COLUMN "role";
  DROP TYPE "public"."enum_users_role";`)
}
