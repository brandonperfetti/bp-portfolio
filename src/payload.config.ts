import path from 'path'
import { fileURLToPath } from 'url'

import { postgresAdapter, type PostgresAdapter } from '@payloadcms/db-postgres'
import { resendAdapter } from '@payloadcms/email-resend'
import { buildConfig } from 'payload'
import sharp from 'sharp'

import { isStaff } from './access/authenticated'
import { installGuards } from './access/guards'
import {
  Authors,
  Categories,
  Certifications,
  Media,
  Pages,
  Posts,
  Projects,
  Tags,
  TechStack,
  Users,
  Uses,
  WorkHistory,
} from './collections'
import { defaultLexical } from './fields/defaultLexical'
import { installCorvusAfterCommit } from './hooks/corvusAfterCommit'
import {
  CookieConsent,
  Footer,
  Identity,
  Navigation,
  SiteSettings,
} from './globals'
import { afterConnect } from './lib/db/afterConnect'
import { reportFailedCommits } from './lib/db/failedCommit'
import {
  DB_CONNECTION_TIMEOUT_MS,
  releaseOnFailedBegin,
  stopOnLostConnection,
} from './lib/db/poolWaits'
import { bposDeployTask } from './lib/jobs/bposDeploy'
import { mediaBlobStorage } from './lib/storage/mediaBlobStorage'
import { plugins } from './plugins'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

/**
 * Payload CMS configuration — the single source of truth for site content.
 *
 * @remarks
 * - Postgres via `@payloadcms/db-postgres` (Drizzle over node-postgres;
 *   Supabase in staging/prod, local Postgres in dev). Migrations run in
 *   the staging and production deploys (`scripts/vercel-build-migrate.mjs`,
 *   #588), not in PR previews and not by dev push.
 * - Media lives in Vercel Blob; the storage plugin is only enabled when
 *   `BLOB_READ_WRITE_TOKEN` is present so local dev can boot with only a
 *   database.
 * - Admin auth is Payload's own (Users collection). Clerk (end users) is
 *   wired separately in later phases and never guards `/admin`.
 */
export default buildConfig({
  admin: {
    user: Users.slug,
    // Use Payload's built-in avatar, not Gravatar: avoids an external image
    // host and stops leaking each admin's email hash to gravatar.com.
    avatar: 'default',
    meta: {
      titleSuffix: '- BP Portfolio Admin',
      description: 'Content management for brandonperfetti.com',
    },
    importMap: {
      baseDir: path.resolve(dirname),
    },
  },
  collections: [
    Pages,
    Posts,
    Projects,
    TechStack,
    Uses,
    Categories,
    Tags,
    Media,
    Users,
    Authors,
    WorkHistory,
    Certifications,
  ],
  editor: defaultLexical,
  graphQL: {
    // Payload's default in production — asserted here so it can't regress.
    disablePlaygroundInProduction: true,
  },
  // Resend transactional email (migrated from SendGrid SMTP 2026-08-10 —
  // first-party adapter, HTTP API instead of an SMTP relay). Only active
  // when the API key is present; otherwise Payload logs emails to console,
  // so local dev and CI boot without Resend. Covers forgot-password etc.
  ...(process.env.RESEND_API_KEY
    ? {
        email: resendAdapter({
          apiKey: process.env.RESEND_API_KEY,
          defaultFromAddress:
            process.env.CONTACT_FROM_EMAIL || 'info@brandonperfetti.com',
          defaultFromName: process.env.NEXT_PUBLIC_SITE_NAME || 'BP Portfolio',
        }),
      }
    : {}),
  secret: process.env.PAYLOAD_SECRET || '',
  // #331: no usage telemetry. Payload posts an event to
  // telemetry.payloadcms.com on every server start and build unless this is
  // `false`; the 2026-11-14 restore drill saw that call while it was keeping
  // all traffic on the local machine. Nobody chose it, so it is off in every
  // environment.
  telemetry: false,
  typescript: {
    outputFile: path.resolve(dirname, 'payload-types.ts'),
  },
  // The jobs endpoints run with access overridden, so who reaches them is
  // spelled out and not left to Payload's default.
  jobs: {
    access: {
      cancel: ({ req }) => isStaff(req.user),
      queue: ({ req }) => isStaff(req.user),
      run: ({ req }) => isStaff(req.user),
    },
    // Queued by a published change, run by the scheduled-publishes clock
    // (#569).
    tasks: [bposDeployTask],
  },
  // Plain node-postgres adapter (migrated from @payloadcms/db-vercel-postgres
  // 2026-08-10 with the Neon → Supabase move): the Vercel adapter rides
  // Neon's proprietary serverless driver and cannot speak to any other
  // Postgres. Both adapters are Drizzle-Postgres underneath — schema and
  // committed migrations are interchangeable by design.
  db: afterConnect(
    postgresAdapter({
      pool: {
        // DATABASE_URI is our canonical name (POSTGRES_URL / DATABASE_URL
        // accepted as fallbacks). On Supabase this must be the SUPAVISOR
        // TRANSACTION-MODE pooler string (port 6543) — serverless functions
        // need many transient connections. Transaction mode rejects prepared
        // statements, which is fine: node-postgres does not use named
        // prepared statements by default. pg_dump/restore against the same
        // database use the session-mode string (port 5432) instead.
        connectionString:
          process.env.DATABASE_URI ||
          process.env.POSTGRES_URL ||
          process.env.DATABASE_URL ||
          '',
        connectionTimeoutMillis: DB_CONNECTION_TIMEOUT_MS,
      },
      // Disable dev schema push unless explicitly enabled — migrations are the
      // source of truth so staging/prod schema stays reproducible.
      push: process.env.PAYLOAD_DB_PUSH === 'true',
    }),
    (payload) => {
      // First: the wrappers below must see a failed commit as a failure.
      reportFailedCommits(payload.db as unknown as PostgresAdapter)
      installCorvusAfterCommit(payload)
      // A migration has to stop when its connection is lost, and the guard
      // would keep it running.
      if (process.env.PAYLOAD_MIGRATING === 'true') {
        stopOnLostConnection(payload.db.pool)
      } else {
        releaseOnFailedBegin(payload.db.pool)
      }
      installGuards(payload)
    },
  ),
  sharp,
  globals: [SiteSettings, Navigation, Footer, Identity, CookieConsent],
  plugins: [
    ...plugins,
    // Media in Vercel Blob; new uploads never overwrite an existing object
    // (#452). The options and why: `src/lib/storage/mediaBlobStorage.ts`.
    mediaBlobStorage({ token: process.env.BLOB_READ_WRITE_TOKEN }),
  ],
})
