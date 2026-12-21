import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * Add the per-key `ingestMedia` permission column to MCP API keys (#241).
 *
 * @remarks Additive, `boolean DEFAULT false`: every existing key row reads
 * back `false`, so no key gains the tool until its owner ticks it in /admin.
 * The plugin's own default for a custom tool is `true`;
 * `defaultMcpCustomToolsOff` in `src/plugins/mcpCustomToolDefaults.ts` is what
 * makes this column default to `false`, and a test pins it. No new table, so
 * no RLS line is owed. Rollback drops the column and every tick stored in it.
 * Keep the column on ordinary app rollback. Retire every deployment using it
 * and verify the down batch before removal (docs/PAYLOAD.md, Operating via MCP).
 */
export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "payload_mcp_api_keys" ADD COLUMN "payload_mcp_tool_ingest_media" boolean DEFAULT false;`)
}

export async function down({
  db,
  payload,
  req,
}: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "payload_mcp_api_keys" DROP COLUMN "payload_mcp_tool_ingest_media";`)
}
