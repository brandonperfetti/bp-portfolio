import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-postgres'

/**
 * Throwaway no-op migration for #588: a PR preview must skip migrate, so this
 * migration is never recorded in the staging database's `payload_migrations`.
 * It changes nothing anywhere it runs, and it is removed before the PR merges.
 *
 * @param _args - Unused.
 */
export async function up(_args: MigrateUpArgs): Promise<void> {}

/**
 * The no-op's reverse, also a no-op.
 *
 * @param _args - Unused.
 */
export async function down(_args: MigrateDownArgs): Promise<void> {}
