// @vitest-environment node
import { createRequire } from 'node:module'

import type { MigrateUpArgs } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrations } from '../src/migrations'

/**
 * The #489 migration over rows the previous schema wrote.
 *
 * @remarks `agent-role-integration.test.ts` creates its owners through the new
 * code with the role spelled out, so it would stay green if the backfill were
 * deleted, while every real account would lose its access. This one needs rows
 * older than the column, so it owns a scratch database on the same server,
 * migrated to the step before, and drops it afterwards.
 */

type Client = {
  connect(): Promise<void>
  end(): Promise<void>
  query(text: string): Promise<{ rows: Record<string, unknown>[] }>
}
const { Client: PgClient } = createRequire(
  createRequire(import.meta.url).resolve('@payloadcms/db-postgres'),
)('pg') as { Client: new (options: { connectionString: string }) => Client }

const NAME = '20261128_224439_issue_489_user_roles'
const connectionString = process.env.DATABASE_URI
const scratch = `bp_489_migration_${process.pid}`

describe('agent role migration requires a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'the #489 migration over existing rows (scratch Postgres database)',
  () => {
    let admin: Client
    let client: Client
    let args: MigrateUpArgs
    const step = migrations.find(({ name }) => name === NAME)!
    const rows = async (text: string) => (await client.query(text)).rows

    beforeAll(async () => {
      admin = new PgClient({ connectionString: connectionString! })
      await admin.connect()
      await admin.query(`DROP DATABASE IF EXISTS ${scratch}`)
      await admin.query(`CREATE DATABASE ${scratch}`)
      const url = new URL(connectionString!)
      url.pathname = `/${scratch}`
      client = new PgClient({ connectionString: url.href })
      await client.connect()
      // Two old data migrations go through the Local API, to make and to
      // attach the site's author. Neither touches what is asserted here.
      const payload = {
        create: async () => ({ id: 1 }),
        find: async () => ({ docs: [{ id: 1, avatar: 1 }], totalDocs: 1 }),
        findGlobal: async () => ({ image: null }),
        update: async () => ({ id: 1 }),
        logger: { error: () => {}, info: () => {}, warn: () => {} },
      }
      args = {
        db: drizzle(client as never),
        payload,
        req: { payload },
      } as unknown as MigrateUpArgs

      for (const { name, up } of migrations) {
        if (name === NAME) break
        await up(args)
      }
      // Written by the code that predates the role column.
      await client.query(`
        INSERT INTO users (id, email, name) VALUES
          (1, 'first@example.test', 'First'), (2, 'second@example.test', 'Second');
        INSERT INTO posts (id, title, slug, _status, published_at) VALUES
          (1, 'never published', 'a', 'draft', NULL),
          (2, 'published', 'b', 'published', now()),
          (3, 'unpublished, version pruned', 'c', 'draft', now()),
          (4, 'unpublished, version kept', 'd', 'draft', NULL);
        INSERT INTO _posts_v (parent_id, version_title, version__status, latest) VALUES
          (1, 'never published', 'draft', true),
          (2, 'published', 'published', true),
          (3, 'unpublished, version pruned', 'draft', true),
          (4, 'unpublished, version kept', 'published', false),
          (4, 'unpublished, version kept', 'draft', true);
        INSERT INTO media (id, alt) VALUES (1, 'before');
      `)
      await step.up(args)
    }, 120_000)

    afterAll(async () => {
      await client?.end()
      await admin?.query(`DROP DATABASE IF EXISTS ${scratch}`)
      await admin?.end()
    })

    it('makes every account an owner, and changes nothing else on it', async () => {
      expect(
        await rows('SELECT id, email, name, role FROM users ORDER BY id'),
      ).toEqual([
        { id: 1, email: 'first@example.test', name: 'First', role: 'owner' },
        { id: 2, email: 'second@example.test', name: 'Second', role: 'owner' },
      ])
    })

    it('marks every post that was ever published, on the post and on its versions', async () => {
      expect(
        await rows('SELECT id, ever_published FROM posts ORDER BY id'),
      ).toEqual([
        { id: 1, ever_published: false },
        { id: 2, ever_published: true },
        { id: 3, ever_published: true },
        { id: 4, ever_published: true },
      ])
      expect(
        await rows(
          'SELECT parent_id, bool_and(version_ever_published) AS every, bool_or(version_ever_published) AS some FROM _posts_v GROUP BY parent_id ORDER BY parent_id',
        ),
      ).toEqual([
        { parent_id: 1, every: false, some: false },
        { parent_id: 2, every: true, some: true },
        { parent_id: 3, every: true, some: true },
        { parent_id: 4, every: true, some: true },
      ])
    })

    it('gives an existing upload no uploader', async () => {
      expect(await rows('SELECT uploaded_by FROM media')).toEqual([
        { uploaded_by: null },
      ])
    })

    it('accepts what the previous release still writes, and grants it nothing', async () => {
      await client.query(
        "INSERT INTO users (id, email) VALUES (3, 'old-code@example.test')",
      )
      expect(await rows('SELECT role FROM users WHERE id = 3')).toEqual([
        { role: null },
      ])
    })

    it('refuses to go down while an account is not an owner, and goes down when all are', async () => {
      await expect(step.down(args)).rejects.toThrow()
      expect(await rows('SELECT count(role)::int AS n FROM users')).toEqual([
        { n: 2 },
      ])
      await client.query('DELETE FROM users WHERE id = 3')
      await step.down(args)
      expect(
        await rows(
          "SELECT table_name, column_name FROM information_schema.columns WHERE column_name IN ('role', 'ever_published', 'version_ever_published', 'uploaded_by') AND table_name IN ('users', 'posts', '_posts_v', 'media')",
        ),
      ).toEqual([])
      expect(await rows('SELECT id, email FROM users ORDER BY id')).toEqual([
        { id: 1, email: 'first@example.test' },
        { id: 2, email: 'second@example.test' },
      ])
    })
  },
)
