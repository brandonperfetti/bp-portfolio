import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "identity" ALTER COLUMN "job_title" SET DEFAULT 'Senior Frontend Software Engineer';`)
}

export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "identity" ALTER COLUMN "job_title" SET DEFAULT 'Technical PM + Software Engineer';`)
}
