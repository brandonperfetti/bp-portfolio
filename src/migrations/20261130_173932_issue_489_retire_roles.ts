import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * #489: the account roles are gone, and no account may be left that the code
 * without them would promote.
 *
 * **Refuses while an account is not an owner.** Without roles every account has
 * the whole CMS, and an MCP key acts as its account. The migration does not
 * decide about such an account and deletes nothing: it stops the build. The lock
 * makes the check hold until the constraint does. While it waits for that lock
 * every sign-in waits behind it, so it gives up after ten seconds, with nothing
 * changed, and the build can be run again.
 *
 * **Afterwards the database holds owners only.** The build runs this before the
 * new code is live, and Previews share a database with other branches, so code
 * with the roles keeps serving. It can no longer store an account that is not an
 * owner. Code without them, newer or older, does not name the column, and the
 * default makes its accounts owners for the code that does.
 *
 * **Drops nothing**, although the generated statements did: code that reads
 * the four columns and the enum still serves. Dropping them is a later
 * migration (`docs/MAINTENANCE.md` § Account-role columns). The JSON snapshot
 * beside this file has them dropped, because the config no longer has them.
 *
 * No new table, so no RLS statement.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   SET LOCAL lock_timeout = '10s';
   LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;
   DO $$
   DECLARE others integer;
   BEGIN
     SELECT count(*) INTO others FROM "users" WHERE "role" IS DISTINCT FROM 'owner';
     IF others > 0 THEN
       RAISE EXCEPTION 'issue_489 retire_roles refused: % account(s) are not owners, and without roles each of them and its keys would have the whole CMS. Decide about them first (docs/MAINTENANCE.md, Account-role columns)', others;
     END IF;
   END $$;

  ALTER TABLE "users" ALTER COLUMN "role" SET DEFAULT 'owner';
  ALTER TABLE "users" ALTER COLUMN "role" SET NOT NULL;
  ALTER TABLE "users" ADD CONSTRAINT "users_role_owner_only" CHECK ("role" = 'owner');`)
}

/**
 * Puts the column back as the role migration left it: nullable, no default.
 *
 * @remarks Only for going back to the code that has the roles. Code without
 * them must not serve afterwards: an account stored then may not be an owner.
 */
export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "users" DROP CONSTRAINT "users_role_owner_only";
  ALTER TABLE "users" ALTER COLUMN "role" DROP NOT NULL;
  ALTER TABLE "users" ALTER COLUMN "role" DROP DEFAULT;`)
}
