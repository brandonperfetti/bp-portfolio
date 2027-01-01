// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * Guards for the daily media backup Action (#328).
 *
 * @remarks A scheduled workflow runs where nobody watches, so what is pinned
 * here is what would fail silently: a Blob credential creeping in (the job is
 * meant to hold none), a write that is no longer create-only, a database read
 * outside an asserted read-only transaction, a secret scoped to the whole job, or the
 * check step dropped. String matching, as `corvus-backfill-workflow.test.ts`
 * does, because `yaml` is not a dependency.
 */

const repoRoot = path.resolve(__dirname, '..')
const workflow = readFileSync(
  path.join(repoRoot, '.github/workflows/media-backup.yml'),
  'utf8',
)
const script = readFileSync(
  path.join(repoRoot, 'scripts/media-backup.ts'),
  'utf8',
)

/** The workflow without its comment lines, so prose cannot satisfy a check. */
const code = workflow
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n')

describe('media-backup.yml (#328)', () => {
  it("keeps psql's messages, which can quote a connection string, off the public log", () => {
    const reads = code.match(/psql "\$DB_URL"[^]*?fi\n/g) ?? []
    expect(reads).toHaveLength(2)
    for (const read of reads) {
      expect(read).toMatch(/2> "\$RUNNER_TEMP\/psql-[a-z]+\.err"/)
      expect(read).not.toContain('2>&1')
      expect(read).toContain('exit 2')
    }
    expect(code).not.toMatch(/cat "?\$RUNNER_TEMP\/psql/)
    expect(code).not.toContain('upload-artifact')
  })

  it('runs on the Node patch version CI validates against', () => {
    const ci = readFileSync(
      path.join(repoRoot, '.github/workflows/ci.yml'),
      'utf8',
    )
    const ciNode = /NODE_VERSION:\s*'([^']+)'/.exec(ci)?.[1]
    const ownNode = /NODE_VERSION:\s*'([^']+)'/.exec(code)?.[1]
    expect(ciNode, 'ci.yml must still pin a full patch version').toMatch(
      /^\d+\.\d+\.\d+$/,
    )
    expect(ownNode).toBe(ciNode)
    expect(code).toContain('node-version: ${{ env.NODE_VERSION }}')
  })

  it('holds no Blob credential: it reads public URLs only', () => {
    expect(code).not.toMatch(
      /BLOB_READ_WRITE_TOKEN|VERCEL_OIDC_TOKEN|VERCEL_TOKEN/,
    )
  })

  it('runs daily on a schedule and by hand', () => {
    expect(code).toMatch(/schedule:\n\s+- cron: '\d+ \d+ \* \* \*'/)
    expect(code).toContain('workflow_dispatch:')
  })

  it('reads both databases quietly, so command tags stay out of the JSONL', () => {
    expect(
      code.match(
        /psql "\$DB_URL" -v ON_ERROR_STOP=1 -q -At \\\n\s+-f scripts\/media-backup-references\.sql/g,
      ),
    ).toHaveLength(2)
    expect(code).toContain('${{ secrets.SUPABASE_DB_URL }}')
    expect(code).toContain('${{ secrets.SUPABASE_DB_URL_PROD }}')
  })

  it('does not rely on PGOPTIONS, which the Supabase pooler drops', () => {
    expect(code).not.toContain('PGOPTIONS')
  })

  it('keeps the repository token out of the checkout', () => {
    expect(code).toMatch(
      /actions\/checkout@v4\n\s+with:\n\s+persist-credentials: false/,
    )
  })

  it('declares no secret at job scope', () => {
    const jobScope = code.split(/\n {4}steps:\n/)[0]
    expect(jobScope).not.toContain('secrets.')
  })

  it('uses its own R2 token and the existing endpoint secret', () => {
    expect(code).toContain('${{ secrets.R2_MEDIA_BACKUP_ACCESS_KEY_ID }}')
    expect(code).toContain('${{ secrets.R2_MEDIA_BACKUP_SECRET_ACCESS_KEY }}')
    expect(code).toContain('${{ secrets.R2_BACKUP_ENDPOINT }}')
    expect(code).not.toContain('secrets.R2_BACKUP_ACCESS_KEY_ID')
  })

  it('refuses to run on an AWS CLI that cannot make create-only writes', () => {
    expect(code).toContain("grep -q -- '--if-none-match'")
  })

  it("reads each database's files from its own store, production's first (#548)", () => {
    expect(code).not.toMatch(/MEDIA_BLOB_ORIGIN:/)
    const origin = (name: string) =>
      new RegExp(`${name}: (\\S+)`).exec(code)?.[1]
    const production = origin('MEDIA_BLOB_ORIGIN_PRODUCTION')
    const staging = origin('MEDIA_BLOB_ORIGIN_STAGING')
    for (const value of [production, staging]) {
      expect(value).toMatch(
        /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com$/,
      )
    }
    expect(production).not.toBe(staging)
    const pairs =
      '--refs "$RUNNER_TEMP/refs-prod.jsonl" --origin "$MEDIA_BLOB_ORIGIN_PRODUCTION" \\\n' +
      '            --refs "$RUNNER_TEMP/refs-staging.jsonl" --origin "$MEDIA_BLOB_ORIGIN_STAGING"'
    expect(code.split(pairs)).toHaveLength(3)
  })

  it('runs the manifest check after the copy', () => {
    expect(code.indexOf('media-backup.ts backup')).toBeGreaterThan(0)
    expect(code.indexOf('media-backup.ts check')).toBeGreaterThan(
      code.indexOf('media-backup.ts backup'),
    )
  })

  it('grants issue write only to the alert job, on scheduled failures', () => {
    expect(code).toMatch(/^permissions:\n {2}contents: read$/m)
    expect(code.match(/issues: write/g)).toHaveLength(1)
    expect(code).toContain("if: failure() && github.event_name == 'schedule'")
  })
})

const sql = readFileSync(
  path.join(repoRoot, 'scripts/media-backup-references.sql'),
  'utf8',
)

describe('scripts/media-backup-references.sql (#328 security review F1)', () => {
  /** The SQL without comment lines, so prose cannot satisfy a check. */
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')

  it('reads inside a READ ONLY transaction it asserts before the query', () => {
    const begin = statements.indexOf('begin transaction read only;')
    const assertion = statements.indexOf(
      "current_setting('transaction_read_only') <> 'on'",
    )
    const query = statements.indexOf('with refs as (')
    expect(begin).toBeGreaterThanOrEqual(0)
    expect(assertion).toBeGreaterThan(begin)
    expect(query).toBeGreaterThan(assertion)
    expect(statements.trimEnd().endsWith('commit;')).toBe(true)
  })

  it('bounds its cost on production with local timeouts', () => {
    expect(statements).toContain("set local statement_timeout = '120s';")
    expect(statements).toContain("set local lock_timeout = '5s';")
  })
  it("reads the media table's filenames only, never text or JSON columns (#328 scope)", () => {
    expect(statements).toContain('from public.media m')
    expect(statements).toContain(
      "(f.key = 'filename' or f.key ~ '^sizes_.+_filename$')",
    )
    expect(statements).not.toMatch(/query_to_xml|information_schema|like/i)
    expect(statements).not.toMatch(/'text'|'json'/)
  })
})

describe('scripts/media-backup-references.sql storage coordinates (#339)', () => {
  const statements = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')

  it('emits a coordinates row for any media row with a prefix or object key', () => {
    expect(statements).toContain("f.key in ('prefix', '_objectkey')")
    expect(statements).toContain("'kind', 'coordinates'")
  })

  it('never projects a coordinate value into the output', () => {
    const start = statements.indexOf('coords as (')
    expect(start).toBeGreaterThanOrEqual(0)
    const coordinates = statements.slice(
      start,
      statements.indexOf('select line'),
    )
    expect(coordinates).not.toMatch(/'value', value/)
  })
})

describe('media-backup.yml never prunes (#642)', () => {
  it('runs backup and check only, and holds no prune credential', () => {
    const commands = code.match(/node scripts\/media-backup\.ts (\S+)/g) ?? []
    expect(commands).toEqual([
      'node scripts/media-backup.ts backup',
      'node scripts/media-backup.ts check',
    ])
    expect(code).not.toMatch(/\bprune\b|--apply|MEDIA_PRUNE_/)
  })

  it('is the only workflow that runs the media backup script', () => {
    const dir = path.join(repoRoot, '.github/workflows')
    const others = readdirSync(dir).filter(
      (name) => name !== 'media-backup.yml',
    )
    expect(others.length).toBeGreaterThan(0)
    for (const name of others) {
      const text = readFileSync(path.join(dir, name), 'utf8')
      expect(text, name).not.toMatch(/media-backup[\w-]*\.ts|MEDIA_PRUNE_/)
    }
  })

  it('has no package script that could run it for a workflow', () => {
    const { scripts } = JSON.parse(
      readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> }
    expect(
      Object.entries(scripts).filter(([name, command]) =>
        /media-backup|prune/.test(`${name} ${command}`),
      ),
    ).toEqual([])
  })
})

describe('scripts/media-backup.ts writes (#328)', () => {
  it('makes every R2 write create-only and never deletes', () => {
    expect(script).toContain("'--if-none-match',\n        '*',")
    expect(script.match(/'put-object'/g)).toHaveLength(1)
    expect(script).not.toMatch(/delete-object|'rm'|s3 rm|copy-object/)
  })

  it("deletes only from the prune's own file, which only an applied prune loads (#642)", () => {
    const removal = readFileSync(
      path.join(repoRoot, 'scripts/media-backup-prune-delete.ts'),
      'utf8',
    )
    expect(removal.match(/'delete-object'/g)).toHaveLength(1)
    expect(removal).not.toMatch(/put-object|copy-object|'rm'|s3 rm/)

    // One place builds the module's URL and imports it: `loadPruneDelete`,
    // which `main` hands the prune command as its `loadDelete`. Any other
    // mention, static or dynamic, on one line or several, changes these
    // counts. What the command does before it calls `loadDelete`, and which
    // environment the loader gives the delete, are proven by running them
    // (`media-backup-prune.test.ts`).
    const inCode = script
      .split('\n')
      .filter((line) => !/^\s*(\/\*\*|\*|\/\/)/.test(line))
      .join('\n')
    expect(inCode.split('media-backup-prune-delete')).toHaveLength(2)
    expect(script.split('media-backup-prune-delete')).toHaveLength(3)
    const start = inCode.indexOf('export function loadPruneDelete(')
    expect(start).toBeGreaterThan(-1)
    const loader = inCode.slice(start, inCode.indexOf('\n}\n', start))
    expect(loader).toContain("'./media-backup-prune-delete.ts'")
    expect(loader).toContain('await import(removal.href)')
    expect(loader).toContain('return r2Delete(bucket, env)')
    expect(loader).not.toContain('process.env')
    expect(inCode.match(/\bimport\(/g)).toHaveLength(2)
    expect(inCode.match(/\.loadDelete\(/g)).toHaveLength(1)
    // Its definition, and the one use in `main`.
    expect(inCode.match(/\bloadPruneDelete\(/g)).toHaveLength(2)
    expect(inCode).toContain('loadDelete: loadPruneDelete(bucket),')
  })

  it('never prints a bucket URI or a manifest key (re-review of 4a68be9, finding 5)', () => {
    expect(script).not.toContain('r2://')
    expect(script).not.toMatch(/\$\{(prior\.)?key\}/)
  })
})
