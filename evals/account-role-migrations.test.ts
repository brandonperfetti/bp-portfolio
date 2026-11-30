// @vitest-environment node
import { createRequire } from 'node:module'

import type { MigrateUpArgs } from '@payloadcms/db-postgres'
import { drizzle } from '@payloadcms/db-postgres/drizzle/node-postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { migrations } from '../src/migrations'

/**
 * The two #489 migrations, over rows the code before each of them wrote: the
 * one that added the account roles, which a shared database has run, and the one
 * that retires them.
 *
 * @remarks Every other suite runs on the final schema, so nothing else would
 * notice a step that promotes an account. Owns a scratch database on the same
 * server, migrated to the step before, and drops it afterwards.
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
const RETIRE = '20261130_173932_issue_489_retire_roles'
const connectionString = process.env.DATABASE_URI
const scratch = `bp_489_migration_${process.pid}`

describe('account role migrations require a database', () => {
  it('has DATABASE_URI set, or this whole tier silently skips', () => {
    expect(connectionString).toBeTruthy()
  })
})

describe.skipIf(!connectionString)(
  'the #489 migrations over existing rows (scratch Postgres database)',
  () => {
    let admin: Client
    let client: Client
    let args: MigrateUpArgs
    const step = migrations.find(({ name }) => name === NAME)!
    const retire = migrations.find(({ name }) => name === RETIRE)!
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

    describe('retiring the roles', () => {
      /** Everything the step must leave alone when it refuses. */
      const state = async () =>
        JSON.stringify([
          await rows('SELECT id, email, name, role FROM users ORDER BY id'),
          await rows(
            "SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'role'",
          ),
          await rows(
            "SELECT conname FROM pg_constraint WHERE conname = 'users_role_owner_only'",
          ),
        ])
      const refusal = async () => {
        const error = await retire.up(args).then(
          () => null,
          (reason: Error) => reason,
        )
        return String((error?.cause as Error | undefined)?.message ?? error)
      }

      it.each([
        ['an agent', "'agent'"],
        ['an account with no role', 'NULL'],
      ])('refuses while there is %s, and changes nothing', async (_, role) => {
        await client.query(
          `UPDATE users SET role = ${role} WHERE id = 3; UPDATE users SET role = 'owner' WHERE id <> 3`,
        )
        const before = await state()
        const message = await refusal()
        expect(message).toContain(
          'retire_roles refused: 1 account(s) are not owners',
        )
        // It runs in the build log of a public repository.
        expect(message).not.toMatch(/example\.test|@/)
        expect(await state()).toBe(before)
      })

      it('counts an account another transaction is still storing', async () => {
        const other = new PgClient({
          connectionString: Object.assign(new URL(connectionString!), {
            pathname: `/${scratch}`,
          }).href,
        })
        await other.connect()
        try {
          await client.query("UPDATE users SET role = 'owner'")
          await other.query(
            "BEGIN; INSERT INTO users (id, email, role) VALUES (4, 'late@example.test', 'agent')",
          )
          const pending = refusal()
          await new Promise((resolve) => setTimeout(resolve, 300))
          await other.query('COMMIT')
          expect(await pending).toContain('refused: 1 account(s)')
        } finally {
          await other.end()
          await client.query('DELETE FROM users WHERE id = 4')
        }
      })

      it('gives up when it cannot have its lock, so sign-ins do not wait behind it', async () => {
        const other = new PgClient({
          connectionString: Object.assign(new URL(connectionString!), {
            pathname: `/${scratch}`,
          }).href,
        })
        await other.connect()
        try {
          await client.query("UPDATE users SET role = 'owner'")
          const before = await state()
          await other.query('BEGIN; SELECT 1 FROM users')
          expect(await refusal()).toContain('lock timeout')
          expect(await state()).toBe(before)
        } finally {
          await other.end()
        }
      }, 30_000)

      it('goes through when every account is an owner, and drops no column or row', async () => {
        await client.query("UPDATE users SET role = 'owner'")
        const before = await rows('SELECT * FROM users ORDER BY id')
        const timeout = await rows('SHOW lock_timeout')
        await retire.up(args)
        expect(await rows('SELECT * FROM users ORDER BY id')).toEqual(before)
        // The timeout was the migration's own, not its pooled connection's.
        expect(await rows('SHOW lock_timeout')).toEqual(timeout)
        expect(
          await rows(
            "SELECT table_name || '.' || column_name AS name FROM information_schema.columns WHERE table_name || '.' || column_name IN ('users.role', 'posts.ever_published', '_posts_v.version_ever_published', 'media.uploaded_by') ORDER BY 1",
          ),
        ).toEqual([
          { name: '_posts_v.version_ever_published' },
          { name: 'media.uploaded_by' },
          { name: 'posts.ever_published' },
          { name: 'users.role' },
        ])
      })

      it('stores an account of code that does not name the role as an owner', async () => {
        await client.query(
          "INSERT INTO users (id, email) VALUES (5, 'no-role@example.test'), (6, 'drizzle@example.test'); INSERT INTO users (id, email, role) VALUES (7, 'default@example.test', DEFAULT)",
        )
        expect(
          await rows('SELECT DISTINCT role FROM users WHERE id IN (5, 6, 7)'),
        ).toEqual([{ role: 'owner' }])
      })

      it.each([
        [
          'stores no agent',
          "INSERT INTO users (email, role) VALUES ('x@example.test', 'agent')",
        ],
        [
          'stores no account without a role',
          "INSERT INTO users (email, role) VALUES ('x@example.test', NULL)",
        ],
        [
          'makes no account an agent',
          "UPDATE users SET role = 'agent' WHERE id = 5",
        ],
        ['empties no role', 'UPDATE users SET role = NULL WHERE id = 5'],
      ])('%s, also for code that has the roles', async (_, write) => {
        await expect(client.query(write)).rejects.toThrow(
          /users_role_owner_only|not-null/,
        )
      })

      it('lets code that has the roles save an owner as before', async () => {
        await client.query(
          "UPDATE users SET role = 'owner', name = 'Renamed' WHERE id = 5",
        )
        expect(await rows('SELECT name, role FROM users WHERE id = 5')).toEqual(
          [{ name: 'Renamed', role: 'owner' }],
        )
      })

      it('goes down to the column as it was, and up again', async () => {
        await retire.down(args)
        await client.query(
          "INSERT INTO users (id, email) VALUES (8, 'after-down@example.test')",
        )
        expect(await rows('SELECT role FROM users WHERE id = 8')).toEqual([
          { role: null },
        ])
        expect(await refusal()).toContain('refused: 1 account(s)')
        await client.query('DELETE FROM users WHERE id = 8')
        await retire.up(args)
        await retire.down(args)
        await client.query(
          'DELETE FROM users WHERE id > 3; UPDATE users SET role = NULL WHERE id = 3',
        )
      })
    })

    it('every migration runs on an empty database, and leaves no limited account possible', async () => {
      const name = `${scratch}_fresh`
      await admin.query(`DROP DATABASE IF EXISTS ${name}`)
      await admin.query(`CREATE DATABASE ${name}`)
      const url = new URL(connectionString!)
      url.pathname = `/${name}`
      const fresh = new PgClient({ connectionString: url.href })
      await fresh.connect()
      try {
        const freshArgs = { ...args, db: drizzle(fresh as never) }
        for (const { up } of migrations) await up(freshArgs as MigrateUpArgs)
        await fresh.query("INSERT INTO users (email) VALUES ('a@example.test')")
        expect((await fresh.query('SELECT role FROM users')).rows).toEqual([
          { role: 'owner' },
        ])
        await expect(
          fresh.query("UPDATE users SET role = 'agent'"),
        ).rejects.toThrow('users_role_owner_only')
      } finally {
        await fresh.end()
        await admin.query(`DROP DATABASE IF EXISTS ${name}`)
      }
    }, 120_000)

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
