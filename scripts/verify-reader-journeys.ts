/**
 * Own one disposable reader lab without borrowing a developer's database,
 * server or build. The recipe and evidence limits live in docs/TESTING.md.
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { Agent, get } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { LOCAL_SERVICES } from './lib/local-ports.mjs'

const ROOT = realpathSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
)
/**
 * The lab serves on the e2e default `playwright.config.ts` drives (#285).
 *
 * @remarks Fixed, not read from `BP_E2E_PORT`: `prepare`, `doctor`, `drive`
 * and `cleanup` run as separate commands and the saved state carries no port,
 * so an override on one of them would point the others at the wrong listener
 * and refuse the lab's own server, cleanup included. The Playwright child is
 * pinned to this port through its environment below.
 */
const PORT: number = LOCAL_SERVICES.e2e.port
const ORIGIN = `http://127.0.0.1:${PORT}`
/** The loopback port the lab's Postgres is published on unless overridden. */
export const DEFAULT_DB_PORT = 55432
/** The variable `prepare` reads a different Postgres port from (#634). */
export const DB_PORT_VARIABLE = 'BP_READER_DB_PORT'

/**
 * The loopback port `prepare` publishes the lab's Postgres on.
 *
 * @remarks Unlike the app port, this one may be overridden: another
 * project's Postgres can hold 55432 for weeks, and the lab refuses to borrow
 * an occupied port rather than share a database (#634). Only `prepare` reads
 * the variable; it records the result in the run's state, and `doctor`,
 * `drive` and `cleanup` read it from there, so an override set (or forgotten)
 * on a later command cannot point it at someone else's listener. The value
 * must be a decimal port from 1024 to 65535 that is not the lab's app port.
 *
 * @param env - The environment to read {@link DB_PORT_VARIABLE} from.
 * @returns The validated port; {@link DEFAULT_DB_PORT} when unset or empty.
 */
export function readerDbPort(
  env: Record<string, string | undefined> = process.env,
): number {
  const value = env[DB_PORT_VARIABLE]
  if (value === undefined || value === '') return DEFAULT_DB_PORT
  const port = Number(value)
  must(
    /^\d+$/.test(value) && isReaderDbPort(port),
    `${DB_PORT_VARIABLE} must be a decimal port from 1024 to 65535 other than ${PORT}`,
  )
  return port
}
/** Whether `port` may carry the lab's Postgres; see {@link readerDbPort}. */
export function isReaderDbPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    port !== PORT
  )
}
/** The run's Postgres port; a state written before #634 used the default. */
function dbPortOf(s: State) {
  return s.dbPort ?? DEFAULT_DB_PORT
}
const IMAGE = 'pgvector/pgvector:pg16'
const LABEL = 'bp.reader-lab'
// pnpm otherwise installs stale dependencies before both run and exec
// (measured on 12.16.1: a bare `pnpm run` in a fresh clone installs first).
const PNPM_NO_INSTALL = [
  '--config.verify-deps-before-run=error',
  '--config.pm-on-fail=error',
  // Validate the existing local install; CI's pnpm defaults describe another
  // virtual-store layout. This option leaves the child's CI=1 unchanged.
  '--config.ci=false',
]
const SPECS = ['article-discovery.spec.ts', 'command-palette-discovery.spec.ts']
const EXPECTED = [
  `${SPECS[0]}:search finds an article, opening it and coming back keeps the search`,
  `${SPECS[1]}:global search reaches an article and copies its link (light)`,
  `${SPECS[1]}:global search reaches an article and copies its link (dark)`,
]
type Identity = { dev: number; ino: number }
type State = {
  version: 1
  root: string
  run: string
  token: string
  created: string
  source: string
  dependencies: string
  browser: string
  browserHash: string
  envHash: string
  dockerHost: string
  daemon: string
  /** Set by `prepare` since #634; absent means {@link DEFAULT_DB_PORT}. */
  dbPort?: number
  container?: string
  pid?: number
  started?: string
  build?: string
  originalBuild?: Identity
  ownedBuild?: Identity
  media?: Identity
  phase: 'preparing' | 'ready' | 'cleaned'
  attempt: number
}
type TestResult = {
  status: string
  retry: number
  attachments?: { name: string; path?: string }[]
}
type ReportTest = {
  projectName: string
  status: string
  expectedStatus: string
  annotations?: unknown[]
  results: TestResult[]
}
type ReportSuite = {
  suites?: ReportSuite[]
  specs?: { file: string; title: string; tests: ReportTest[] }[]
}
type Report = {
  suites: ReportSuite[]
  errors: unknown[]
  stats: Record<string, number>
}

function must(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function hash(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}
function json(file: string, value: unknown) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}
function identity(file: string): Identity {
  const stat = lstatSync(file)
  must(
    stat.isDirectory() && !stat.isSymbolicLink(),
    `Not a real directory: ${file}`,
  )
  return { dev: stat.dev, ino: stat.ino }
}
function sameDirectory(file: string, expected: Identity) {
  const actual = identity(file)
  must(
    actual.dev === expected.dev && actual.ino === expected.ino,
    `Directory replaced: ${file}`,
  )
}
function assertBuildDestination(build: string, destinationParent: string) {
  must(
    identity(build).dev === identity(destinationParent).dev,
    'Evidence must share the existing build filesystem for atomic backup',
  )
}
/** A failed rename must not create a claim that cleanup has a saved build. */
export function preserveBuild(build: string, destination: string) {
  assertBuildDestination(build, path.dirname(destination))
  must(!existsSync(destination), 'Build backup destination already exists')
  const original = identity(build)
  renameSync(build, destination)
  return original
}
/**
 * Reconcile only the output of the managed build, including a failed command.
 * Substitutions outside that interval, symlinks and a changed owner still refuse.
 */
export async function captureOwnedBuild(
  directory: string,
  expected: Identity,
  run: () => Promise<number>,
  verifyOwner: () => void,
  record: (current: Identity | undefined) => void,
) {
  sameDirectory(directory, expected)
  const parent = path.dirname(directory)
  const parentIdentity = identity(parent)
  verifyOwner()
  try {
    return await run()
  } finally {
    sameDirectory(parent, parentIdentity)
    verifyOwner()
    // lstat also sees dangling symlinks, which identity deliberately rejects.
    record(
      lstatSync(directory, { throwIfNoEntry: false })
        ? identity(directory)
        : undefined,
    )
  }
}
function command(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  const result = spawnSync(bin, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  must(
    !result.error && result.status === 0,
    `Command failed: ${bin} ${args[0] ?? ''} (exit ${result.status}); ${result.error?.message ?? ''}`,
  )
  return result.stdout.trim()
}
/** Fixed loopback ports require a local Unix-socket Docker endpoint. */
export function assertLocalDockerHost(host: string) {
  must(
    host.startsWith('unix://') &&
      path.isAbsolute(host.slice(7)) &&
      !/[?#\n\r]/.test(host),
    'Docker must use a local Unix socket, not a remote or ambiguous endpoint',
  )
}
function pinDockerHost() {
  must(
    !(process.env.DOCKER_HOST && process.env.DOCKER_CONTEXT),
    'Ambiguous Docker selection: both DOCKER_HOST and DOCKER_CONTEXT are set',
  )
  const selected =
    process.env.DOCKER_HOST ||
    command('docker', [
      'context',
      'inspect',
      '--format',
      '{{.Endpoints.docker.Host}}',
    ])
  assertLocalDockerHost(selected)
  const socket = realpathSync(selected.slice(7))
  must(lstatSync(socket).isSocket(), 'Docker endpoint is not a socket')
  return `unix://${socket}`
}
function dockerEnvironment() {
  // Do not let later context/TLS environment drift override the saved endpoint.
  return {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    NODE_ENV: 'production' as const,
  }
}
function docker(s: Pick<State, 'dockerHost'>, args: string[]) {
  assertLocalDockerHost(s.dockerHost)
  return command(
    'docker',
    ['--host', s.dockerHost, ...args],
    dockerEnvironment(),
  )
}
function verifyDaemon(s: State) {
  must(
    s.daemon && docker(s, ['info', '--format', '{{.ID}}']) === s.daemon,
    'Docker daemon changed; no cleanup or runtime mutation is authorized',
  )
}
function git(...args: string[]) {
  return command('git', args)
}
function lockPath() {
  return path.join(git('rev-parse', '--absolute-git-dir'), 'bp-reader-lab.json')
}
function save(s: State) {
  json(path.join(s.run, 'state.json'), s)
}
function lockMatches(s: State) {
  const lock = JSON.parse(readFileSync(lockPath(), 'utf8'))
  must(
    lock.token === s.token && lock.run === s.run,
    'Another run owns this checkout',
  )
}

/** Pin documented services off, ignoring ambient credentials and database URLs. */
export function labEnvironment(
  example: string,
  browser: string,
  ambient: Record<string, string | undefined> = process.env,
  dbPort: number = DEFAULT_DB_PORT,
) {
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'production' }
  for (const match of example.matchAll(/^(?:# ?)?([A-Z_][A-Z0-9_]*)=/gm))
    env[match[1]] = ''
  for (const key of [
    'POSTGRES_URL',
    'DATABASE_URL',
    'VERCEL_ENV',
    'NEXT_PUBLIC_VERCEL_ENV',
    'VERCEL_PROJECT_PRODUCTION_URL',
  ])
    env[key] = ''
  return Object.assign(env, {
    HOME: ambient.HOME,
    PATH: ambient.PATH,
    LANG: 'en_US.UTF-8',
    CI: '1',
    NODE_ENV: 'production',
    DATABASE_URI: `postgres://postgres:postgres@127.0.0.1:${dbPort}/bp_journey`,
    PAYLOAD_SECRET: 'ci-not-a-real-secret',
    NEXT_PUBLIC_SITE_URL: ORIGIN,
    // The Playwright child re-reads its port from this; pin it to the one
    // the lab's own server listens on.
    BP_E2E_PORT: String(PORT),
    NEXT_PUBLIC_SITE_NAME: 'BP Portfolio (journey)',
    NEXT_TELEMETRY_DISABLED: '1',
    PLAYWRIGHT_EXECUTABLE_PATH: browser,
    COREPACK_ENABLE_NETWORK: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    // pnpm's environment override is applied after its CLI options.
    pnpm_config_verify_deps_before_run: 'error',
    pnpm_config_pm_on_fail: 'error',
  })
}
function environment(s: State) {
  return labEnvironment(
    readFileSync(path.join(ROOT, '.env.example'), 'utf8'),
    s.browser,
    process.env,
    dbPortOf(s),
  )
}
function envFiles() {
  const files: Record<string, string> = {}
  for (let dir = ROOT; ; dir = path.dirname(dir)) {
    for (const name of [
      '.env',
      '.env.local',
      '.env.production',
      '.env.production.local',
      '.env.development',
      '.env.development.local',
    ]) {
      const file = path.join(dir, name)
      if (existsSync(file)) files[file] = hash(readFileSync(file))
    }
    if (dir === path.dirname(dir)) break
  }
  return files
}
function checkEnvironment(s: State) {
  // Both actual loaders, in both modes (Payload's parent fallback uses dev mode).
  const env = environment(s)
  const script = `
    const { createRequire } = await import('node:module');
    const nextEnv = createRequire(createRequire(process.cwd() + '/').resolve('next/package.json'))('@next/env');
    const { loadEnv } = await import('./node_modules/payload/dist/bin/loadEnv.js');
    loadEnv();
    nextEnv.loadEnvConfig(process.cwd(), process.env.NODE_ENV !== 'production', { info() {}, error() {} }, true);
    const allowed = new Set(${JSON.stringify([...Object.keys(env).filter((k) => env[k]), '__NEXT_PROCESSED_ENV', '__CF_USER_TEXT_ENCODING'])});
    const unexpected = Object.keys(process.env).filter(k => process.env[k] && !allowed.has(k));
    if (unexpected.length) { console.error('Unexpected environment names: ' + unexpected.sort().join(', ')); process.exit(1); }
  `
  for (const mode of ['development', 'production'] as const) {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { cwd: ROOT, env: { ...env, NODE_ENV: mode }, encoding: 'utf8' },
    )
    must(
      result.status === 0,
      `Environment loader check failed (${mode}); no runtime started. ${result.stderr}`,
    )
  }
  must(
    hash(JSON.stringify(envFiles())) === s.envHash,
    'Environment files changed; clean up and prepare again',
  )
}
function sourceSnapshot() {
  const files: Record<string, string> = {}
  const names = git(
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
  )
    .split('\0')
    .filter(Boolean)
  for (const name of [...new Set(names)].sort()) {
    // Owned seed media are recorded separately, not attributed to source.
    if (name.startsWith('media/')) continue
    const file = path.join(ROOT, name)
    files[name] = existsSync(file) ? hash(readFileSync(file)) : '(deleted)'
  }
  return {
    head: git('rev-parse', 'HEAD'),
    status: git('status', '--porcelain'),
    files,
    digest: hash(JSON.stringify(files)),
  }
}

/** Identify the installed dependency graph and direct resolutions across phases. */
export function dependencySnapshot(root = ROOT) {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  )
  const names = [
    'node_modules/.modules.yaml',
    'node_modules/.pnpm/lock.yaml',
    'node_modules/.pnpm-workspace-state-v1.json',
    ...Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
      .sort()
      .map((name) => `node_modules/${name}/package.json`),
  ]
  const files = Object.fromEntries(
    names.map((name) => {
      const file = realpathSync(path.join(root, name))
      return [name, { path: file, sha256: hash(readFileSync(file)) }]
    }),
  )
  const inputs = { node: process.version, executable: process.execPath, files }
  return { ...inputs, digest: hash(JSON.stringify(inputs)) }
}
function inputFiles(dir: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    must(!entry.isSymbolicLink(), `Unexpected input symlink: ${file}`)
    if (entry.isDirectory()) {
      for (const [key, value] of Object.entries(inputFiles(file)))
        result[`${entry.name}/${key}`] = value
    } else result[entry.name] = hash(readFileSync(file))
  }
  return result
}
async function freePort(port: number) {
  await new Promise<void>((resolve, reject) => {
    const server = net.createServer()
    server.once('error', () =>
      reject(
        new Error(
          `Port ${port} is occupied; refusing to borrow another instance`,
        ),
      ),
    )
    server.listen(port, '127.0.0.1', () =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  })
}
type Container = {
  Id: string
  Config: { Labels: Record<string, string> }
  HostConfig: {
    Binds: unknown[] | null
    Tmpfs?: Record<string, string> | null
    PortBindings: Record<string, { HostIp: string; HostPort: string }[]>
  }
  Mounts: { Type?: string; Destination?: string }[]
  State: { Running: boolean }
}

/** Refuse a familiar name that now points at somebody else's database. */
export function assertContainer(
  info: Container,
  id: string,
  token: string,
  dbPort: number = DEFAULT_DB_PORT,
) {
  must(
    info.Id === id && info.Config.Labels[LABEL] === token,
    'Database ownership mismatch',
  )
  must(info.State.Running, 'Owned database is not running')
  must(
    info.HostConfig.Tmpfs?.['/var/lib/postgresql/data'] !== undefined &&
      Object.keys(info.HostConfig.Tmpfs).length === 1 &&
      info.Mounts.every(
        (mount) =>
          mount.Type === 'tmpfs' &&
          mount.Destination === '/var/lib/postgresql/data',
      ) &&
      !info.HostConfig.Binds?.length,
    'Database has unexpected persistent mounts',
  )
  must(
    JSON.stringify(info.HostConfig.PortBindings) ===
      JSON.stringify({
        '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: String(dbPort) }],
      }),
    'Database port binding mismatch',
  )
}
function containerInfo(s: State) {
  must(s.container, 'Missing database prerequisite')
  const [info] = JSON.parse(docker(s, ['inspect', s.container])) as Container[]
  assertContainer(info, s.container, s.token, dbPortOf(s))
  return info
}
function processStart(pid: number) {
  return command('ps', ['-p', String(pid), '-o', 'lstart=']).trim()
}
function assertServer(s: State) {
  must(
    s.pid && s.started && processStart(s.pid) === s.started,
    'Owned server missing or PID reused',
  )
  const listeners = command('lsof', [
    '-nP',
    '-t',
    `-iTCP:${PORT}`,
    '-sTCP:LISTEN',
  ]).split('\n')
  must(
    listeners.length === 1 && Number(listeners[0]) === s.pid,
    'Wrong process owns the application port',
  )
}
async function logged(s: State, name: string, bin: string, args: string[]) {
  const log = openSync(path.join(s.run, `${name}.log`), 'wx', 0o600)
  console.log(name)
  try {
    return await new Promise<number>((resolve, reject) => {
      const child = spawn(bin, args, {
        cwd: ROOT,
        env: environment(s),
        stdio: ['ignore', log, log],
      })
      child.once('error', reject)
      child.once('exit', (code) => resolve(code ?? 1))
    })
  } finally {
    closeSync(log)
  }
}
/** Keep owned-loopback checks independent of the caller's fetch proxy setup. */
export async function readLoopback(
  route: '/articles' | '/api/search',
  timeoutMs: number,
  port = PORT,
) {
  // A fresh Agent receives no proxyEnv; never borrow a proxy-configured global agent.
  const agent = new Agent()
  try {
    return await new Promise<string>((resolve, reject) => {
      const request = get(
        {
          hostname: '127.0.0.1',
          port,
          path: route,
          agent,
          signal: AbortSignal.timeout(timeoutMs),
        },
        (response) => {
          response.once('error', reject)
          if (
            !response.statusCode ||
            response.statusCode < 200 ||
            response.statusCode >= 300
          ) {
            response.resume()
            reject(
              new Error(
                `Owned loopback request failed (${response.statusCode})`,
              ),
            )
            return
          }
          response.setEncoding('utf8')
          let body = ''
          response.on('data', (chunk: string) => {
            body += chunk
          })
          response.once('end', () => resolve(body))
        },
      )
      request.once('error', reject)
    })
  } finally {
    agent.destroy()
  }
}

/** Retain useful failure causes without serializing arbitrary error properties. */
export function failureDetails(error: unknown) {
  const fields = (value: unknown) => {
    if (!value || typeof value !== 'object') return undefined
    const item = value as { code?: unknown; message?: unknown }
    return {
      code:
        typeof item.code === 'string' || typeof item.code === 'number'
          ? item.code
          : undefined,
      message: typeof item.message === 'string' ? item.message : undefined,
    }
  }
  const cause =
    error && typeof error === 'object' && 'cause' in error
      ? error.cause
      : undefined
  return {
    error: String(error),
    code: fields(error)?.code,
    cause: fields(cause),
  }
}

async function waitFor(check: () => Promise<void> | void, seconds: number) {
  let last: unknown
  for (let i = 0; i < seconds; i++) {
    try {
      await check()
      return
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw last
}
async function doctor(s: State) {
  must(s.phase === 'ready', 'Prepare did not reach ready; cleanup is required')
  lockMatches(s)
  verifyDaemon(s)
  must(
    dependencySnapshot().digest === s.dependencies,
    'Installed dependencies changed since prepare; cleanup and a new run are required',
  )
  checkEnvironment(s)
  must(
    sourceSnapshot().digest === s.source,
    'Source changed since prepare; clean up and prepare again',
  )
  must(
    hash(readFileSync(s.browser)) === s.browserHash,
    'Browser changed since prepare',
  )
  must(s.ownedBuild && s.media, 'Missing owned directories')
  sameDirectory(path.join(ROOT, '.next'), s.ownedBuild)
  sameDirectory(path.join(ROOT, 'media'), s.media)
  must(
    readFileSync(path.join(ROOT, '.next/BUILD_ID'), 'utf8').trim() === s.build,
    'Wrong build',
  )
  containerInfo(s)
  assertServer(s)
  const items = JSON.parse(await readLoopback('/api/search', 10_000)) as {
    title: string
    url: string
  }[]
  const slugs = docker(s, [
    'exec',
    s.container!,
    'psql',
    '-U',
    'postgres',
    '-d',
    'bp_journey',
    '-Atc',
    "SELECT slug FROM posts WHERE _status = 'published' ORDER BY slug",
  ]).split('\n')
  assertSeedSlugs(slugs)
  must(
    Array.isArray(items) &&
      [
        'React Server Components in practice',
        'Product-minded engineering',
        'Shipping reliable software with small, focused changes',
      ].every((title) =>
        items.slice(0, 6).some((item) => item.title === title),
      ),
    'Required palette fixtures unavailable',
  )
  return {
    checkedAt: new Date().toISOString(),
    source: s.source,
    dependencies: s.dependencies,
    build: s.build,
    pid: s.pid,
    container: s.container,
    origin: ORIGIN,
    slugs,
  }
}

/** The named articles the reader journeys search for and open. */
const SEED_ARTICLES = [
  'product-minded-engineering',
  'react-server-components-in-practice',
  'shipping-reliable-software',
]
/** The e2e seed's pagination fillers (`scripts/lib/e2e-seed-content.ts`, #446). */
const SEED_FILLER = /^e2e-pagination-\d{2}$/

/**
 * Refuse a database that is not the lab's own e2e seed.
 *
 * @remarks Every named article must be published, and nothing else may be:
 * only the seed's pagination fillers are allowed beside them. Before #634
 * this demanded exactly the three named slugs, which every lab run has
 * failed since #446 (2026-12-02) made the seed write 21 fillers so the
 * pagination specs run. The fillers are matched by pattern, not imported:
 * this script runs under plain `node`, which cannot resolve the seed
 * module's extensionless imports.
 *
 * @param slugs - Published post slugs read from the lab's database.
 */
export function assertSeedSlugs(slugs: string[]) {
  must(
    SEED_ARTICLES.every((slug) => slugs.includes(slug)) &&
      slugs.every(
        (slug) => SEED_ARTICLES.includes(slug) || SEED_FILLER.test(slug),
      ),
    'Owned seed is missing or has unexpected articles',
  )
}

/** Require the exact three executed cases, never just a successful process or total. */
export function assessReport(report: Report, exit: number) {
  const cases: { key: string; test: ReportTest }[] = []
  const walk = (suite: ReportSuite) => {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests)
        cases.push({ key: `${path.basename(spec.file)}:${spec.title}`, test })
    for (const child of suite.suites ?? []) walk(child)
  }
  for (const suite of report.suites) walk(suite)
  const reasons: string[] = []
  if (exit !== 0 || report.errors.length) reasons.push('runner failed')
  if (
    report.stats.expected !== 3 ||
    report.stats.skipped !== 0 ||
    report.stats.unexpected !== 0 ||
    report.stats.flaky !== 0
  )
    reasons.push('required counts not satisfied')
  if (
    JSON.stringify(cases.map((c) => c.key).sort()) !==
    JSON.stringify([...EXPECTED].sort())
  )
    reasons.push('required case identities not satisfied')
  for (const { key, test } of cases) {
    if (
      test.projectName !== 'chromium' ||
      test.status !== 'expected' ||
      test.expectedStatus !== 'passed' ||
      test.results.length !== 1 ||
      test.results[0].status !== 'passed' ||
      test.results[0].retry !== 0
    )
      reasons.push(`not executed once: ${key}`)
  }
  return { proven: reasons.length === 0, reasons, stats: report.stats, cases }
}
type TraceEvent = {
  type: string
  callId?: string
  method?: string
  error?: unknown
  [key: string]: unknown
}

/** Pair trace starts and ends so an absent assertion trace cannot be called proof. */
export function assertionEvidence(events: TraceEvent[]) {
  const starts = events.filter(
    (event) => event.type === 'before' && event.method === 'expect',
  )
  const assertions = starts.map((start) => ({
    start,
    end: events.find(
      (event) => event.type === 'after' && event.callId === start.callId,
    ),
  }))
  must(
    assertions.length && assertions.every((assertion) => assertion.end),
    'Missing or incomplete assertion trace',
  )
  must(
    assertions.some((assertion) => !assertion.end?.error),
    'No successful assertion in trace',
  )
  return assertions
}
function traceEvidence(
  assessment: ReturnType<typeof assessReport>,
  folder: string,
) {
  return assessment.cases.map(({ key, test }) => {
    const traces =
      test.results[0]?.attachments?.filter(
        (attachment) => attachment.name === 'trace',
      ) ?? []
    must(traces.length === 1 && traces[0].path, `Missing trace: ${key}`)
    const file = realpathSync(traces[0].path)
    must(
      file.startsWith(`${realpathSync(folder)}/results/`),
      'Trace outside this drive',
    )
    const events = command('unzip', ['-p', file, 'test.trace'])
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TraceEvent)
    return {
      key,
      trace: file,
      sha256: hash(readFileSync(file)),
      assertions: assertionEvidence(events),
    }
  })
}
async function drive(s: State) {
  const before = await doctor(s)
  const attempt = ++s.attempt
  save(s)
  const folder = path.join(s.run, `drive-${attempt}`)
  mkdirSync(folder)
  json(path.join(folder, 'doctor.json'), before)
  json(path.join(folder, 'source.json'), sourceSnapshot())
  const dump = docker(s, [
    'exec',
    s.container!,
    'pg_dump',
    '-U',
    'postgres',
    '-d',
    'bp_journey',
    '--data-only',
    '--no-owner',
    '--no-privileges',
  ])
  writeFileSync(path.join(folder, 'seed.sql'), dump, { mode: 0o600 })
  json(path.join(folder, 'inputs.json'), {
    database: hash(dump),
    dependencies: dependencySnapshot(),
    media: inputFiles(path.join(ROOT, 'media')),
    envFiles: envFiles(),
    browser: { path: s.browser, sha256: s.browserHash },
    node: process.version,
    seed: hash(readFileSync(path.join(ROOT, 'scripts/seed-e2e.ts'))),
  })
  const config = path.join(folder, 'playwright.config.ts')
  // Import the real config; only redirect outputs and replace its server lifecycle
  // with our already-doctored server. Product expectations/specs stay untouched.
  writeFileSync(
    config,
    `import base from ${JSON.stringify(path.join(ROOT, 'playwright.config.ts'))}\nexport default { ...base, testDir: ${JSON.stringify(path.join(ROOT, 'e2e'))}, testMatch: ${JSON.stringify(SPECS)}, retries: 0, workers: 1, webServer: undefined, outputDir: ${JSON.stringify(path.join(folder, 'results'))}, reporter: [['list'], ['json', {outputFile: ${JSON.stringify(path.join(folder, 'report.json'))}}]], use: {...base.use, trace: 'on', screenshot: 'only-on-failure'} }\n`,
  )
  const started = new Date().toISOString()
  const exit = await logged(s, `drive-${attempt}`, 'pnpm', [
    ...PNPM_NO_INSTALL,
    'exec',
    'playwright',
    'test',
    '--config',
    config,
  ])
  json(path.join(folder, 'execution.json'), {
    started,
    ended: new Date().toISOString(),
    exit,
    ci: true,
    retries: 0,
  })
  let assessment: ReturnType<typeof assessReport>
  try {
    assessment = assessReport(
      JSON.parse(readFileSync(path.join(folder, 'report.json'), 'utf8')),
      exit,
    )
    json(
      path.join(folder, 'assertions.json'),
      traceEvidence(assessment, folder),
    )
    await doctor(s)
  } catch (error) {
    json(path.join(folder, 'verdict.json'), {
      proven: false,
      error: String(error),
    })
    throw error
  }
  json(path.join(folder, 'verdict.json'), assessment)
  must(
    assessment.proven,
    `Journey not proven: ${assessment.reasons.join('; ')}. Retain evidence, cleanup, then investigate.`,
  )
  console.log(`Proven: three cases / two journeys. Evidence: ${folder}`)
}

/** Remove a directory only while its recorded filesystem identity still matches. */
export function removeOwnedDirectory(file: string, expected: Identity) {
  sameDirectory(file, expected)
  rmSync(file, { recursive: true })
}
/** Docker versions vary the case of missing-object diagnostics; other failures stay unknown. */
export function isMissingDockerObject(stderr: string) {
  return /no such (?:object|container):/i.test(stderr)
}
async function cleanup(s: State) {
  if (s.phase === 'cleaned') return
  lockMatches(s)
  verifyDaemon(s)
  // Refuse mismatches before removing anything; an ambiguous resource needs
  // inspection, not a force option. Evidence and the original build survive.
  if (s.ownedBuild) sameDirectory(path.join(ROOT, '.next'), s.ownedBuild)
  if (s.media) sameDirectory(path.join(ROOT, 'media'), s.media)
  if (s.originalBuild)
    sameDirectory(path.join(s.run, 'original.next'), s.originalBuild)
  if (s.pid) {
    try {
      process.kill(s.pid, 0)
    } catch {
      s.pid = undefined
    }
    if (s.pid) {
      must(
        s.started && processStart(s.pid) === s.started,
        'Server PID was reused; refusing to signal it',
      )
      process.kill(s.pid, 'SIGTERM')
      await waitFor(() => {
        try {
          process.kill(s.pid!, 0)
        } catch {
          return
        }
        throw new Error('Server has not stopped')
      }, 20)
      s.pid = undefined
      save(s)
    }
  }
  if (s.container) {
    const probe = spawnSync(
      'docker',
      ['--host', s.dockerHost, 'inspect', s.container],
      {
        env: dockerEnvironment(),
        encoding: 'utf8',
      },
    )
    if (probe.status === 0) {
      const [info] = JSON.parse(probe.stdout) as Container[]
      must(
        info.Id === s.container && info.Config.Labels[LABEL] === s.token,
        'Database ownership mismatch; refusing cleanup',
      )
      docker(s, ['rm', '-f', s.container])
    } else {
      // Distinguish a deleted container from an unavailable Docker daemon.
      verifyDaemon(s)
      must(
        isMissingDockerObject(probe.stderr),
        'Cannot verify database cleanup',
      )
    }
    s.container = undefined
    save(s)
  }
  if (s.media) {
    removeOwnedDirectory(path.join(ROOT, 'media'), s.media)
    s.media = undefined
    save(s)
  }
  if (s.ownedBuild) {
    removeOwnedDirectory(path.join(ROOT, '.next'), s.ownedBuild)
    s.ownedBuild = undefined
    save(s)
  }
  if (s.originalBuild) {
    must(
      !existsSync(path.join(ROOT, '.next')),
      'Cannot overwrite an unexpected build during restoration',
    )
    renameSync(path.join(s.run, 'original.next'), path.join(ROOT, '.next'))
    sameDirectory(path.join(ROOT, '.next'), s.originalBuild)
    s.originalBuild = undefined
  }
  s.phase = 'cleaned'
  save(s)
  rmSync(lockPath())
  json(path.join(s.run, 'cleanup.json'), {
    cleanedAt: new Date().toISOString(),
    evidenceRetained: true,
    source: sourceSnapshot(),
  })
  console.log(`Cleaned owned resources; retained ${s.run}`)
}
/** Keep every mutating operation exclusive, including preparation and its cleanup. */
export async function withOperationLock<T>(
  run: string,
  operation: () => Promise<T>,
) {
  const busy = path.join(run, 'operation.lock')
  const fd = openSync(busy, 'wx', 0o600)
  closeSync(fd)
  try {
    return await operation()
  } finally {
    rmSync(busy)
  }
}
async function prepare(run: string, browser: string) {
  // Refuse a bad override before anything is created or checked.
  const dbPort = readerDbPort()
  must(
    !existsSync(run),
    'Evidence directory must be new; never reuse an earlier receipt',
  )
  must(
    !existsSync(lockPath()),
    'Checkout already has a reader lab; inspect its lock and clean up that run first',
  )
  must(
    !existsSync(path.join(ROOT, 'media')),
    'Pre-existing media must be preserved; use an empty owned checkout',
  )
  const next = path.join(ROOT, '.next')
  if (existsSync(next)) assertBuildDestination(next, path.dirname(run))
  must(
    browser && path.isAbsolute(browser),
    'Pass --browser with an existing Chromium executable; nothing is installed',
  )
  command(browser, ['--version'])
  // Exercise the real dependency admission before creating any owned resources.
  // Corepack must use the existing cached manager, never fetch or pin one.
  command(
    'pnpm',
    [...PNPM_NO_INSTALL, 'exec', 'node', '--version'],
    labEnvironment(
      readFileSync(path.join(ROOT, '.env.example'), 'utf8'),
      browser,
      process.env,
      dbPort,
    ),
  )
  command('lsof', ['-v'])
  command('unzip', ['-v'])
  const dockerHost = pinDockerHost()
  const daemon = docker({ dockerHost }, ['info', '--format', '{{.ID}}'])
  must(daemon, 'Docker daemon identity unavailable')
  docker({ dockerHost }, ['image', 'inspect', IMAGE])
  must(
    existsSync(path.join(ROOT, 'node_modules/next/package.json')),
    'Missing installed dependencies',
  )
  await freePort(PORT)
  await freePort(dbPort)
  const s: State = {
    version: 1,
    root: ROOT,
    run,
    token: randomUUID(),
    created: new Date().toISOString(),
    source: sourceSnapshot().digest,
    dependencies: dependencySnapshot().digest,
    browser,
    dockerHost,
    daemon,
    dbPort,
    browserHash: hash(readFileSync(browser)),
    envHash: hash(JSON.stringify(envFiles())),
    phase: 'preparing',
    attempt: 0,
  }
  checkEnvironment(s)
  mkdirSync(run, { recursive: false, mode: 0o700 })
  await withOperationLock(run, async () => {
    save(s)
    writeFileSync(lockPath(), JSON.stringify({ token: s.token, run }), {
      flag: 'wx',
      mode: 0o600,
    })
    try {
      json(path.join(run, 'source.json'), sourceSnapshot())
      json(path.join(run, 'dependencies.json'), dependencySnapshot())
      json(path.join(run, 'environment.json'), {
        dockerHost: s.dockerHost,
        daemon: s.daemon,
        envFiles: envFiles(),
        nonemptyNames: Object.keys(environment(s))
          .filter((k) => environment(s)[k])
          .sort(),
        node: process.version,
        image: docker(s, ['image', 'inspect', IMAGE, '--format', '{{.Id}}']),
      })
      if (existsSync(next)) {
        s.originalBuild = preserveBuild(next, path.join(run, 'original.next'))
        save(s)
      }
      mkdirSync(next)
      s.ownedBuild = identity(next)
      save(s)
      mkdirSync(path.join(ROOT, 'media'))
      s.media = identity(path.join(ROOT, 'media'))
      save(s)
      s.container = docker(s, [
        'create',
        '--pull=never',
        '--rm',
        '--name',
        `bp-reader-${s.token}`,
        '--label',
        `${LABEL}=${s.token}`,
        '--tmpfs',
        '/var/lib/postgresql/data',
        '-p',
        `127.0.0.1:${dbPort}:5432`,
        '-e',
        'POSTGRES_USER=postgres',
        '-e',
        'POSTGRES_PASSWORD=postgres',
        '-e',
        'POSTGRES_DB=bp_journey',
        IMAGE,
      ])
      save(s)
      docker(s, ['start', s.container])
      await waitFor(() => {
        docker(s, [
          'exec',
          s.container!,
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-p',
          '5432',
          '-q',
          '-U',
          'postgres',
          '-d',
          'bp_journey',
        ])
      }, 30)
      containerInfo(s)
      for (const step of ['migrate', 'seed:e2e'])
        must(
          (await logged(s, step.replace(':', '-'), 'pnpm', [
            ...PNPM_NO_INSTALL,
            step,
          ])) === 0,
          `${step} failed; inspect retained log`,
        )
      must(
        (await captureOwnedBuild(
          next,
          s.ownedBuild,
          () => logged(s, 'build', 'pnpm', [...PNPM_NO_INSTALL, 'build']),
          () => {
            lockMatches(s)
            if (s.media) sameDirectory(path.join(ROOT, 'media'), s.media)
            if (s.originalBuild)
              sameDirectory(path.join(run, 'original.next'), s.originalBuild)
          },
          (current) => {
            s.ownedBuild = current
            save(s)
          },
        )) === 0,
        'build failed; inspect retained log',
      )
      must(s.ownedBuild, 'Build left no output directory')
      s.build = readFileSync(path.join(next, 'BUILD_ID'), 'utf8').trim()
      save(s)
      const log = openSync(path.join(run, 'server.log'), 'wx', 0o600)
      const server = spawn(
        process.execPath,
        [
          path.join(ROOT, 'node_modules/next/dist/bin/next'),
          'start',
          '-H',
          '127.0.0.1',
          '-p',
          String(PORT),
        ],
        {
          cwd: ROOT,
          env: environment(s),
          detached: true,
          stdio: ['ignore', log, log],
        },
      )
      closeSync(log)
      must(server.pid, 'Server failed to spawn')
      s.pid = server.pid
      s.started = processStart(s.pid)
      save(s)
      server.unref()
      await waitFor(async () => {
        assertServer(s)
        await readLoopback('/articles', 2000)
      }, 60)
      s.phase = 'ready'
      save(s)
      json(path.join(run, 'doctor.json'), await doctor(s))
      console.log(`Ready: ${ORIGIN}\nRun: ${run}`)
    } catch (error) {
      json(path.join(run, 'failure.json'), {
        at: new Date().toISOString(),
        ...failureDetails(error),
      })
      await cleanup(s)
      throw error
    }
  })
}
async function main() {
  const [action, ...args] = process.argv.slice(2)
  must(
    ['prepare', 'doctor', 'drive', 'evidence', 'cleanup'].includes(action),
    'Use the no-install invocation in docs/TESTING.md: verify:readers <prepare|doctor|drive|evidence|cleanup> --run /absolute/new/evidence-dir [--browser /existing/chromium]',
  )
  const options: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 2) {
    must(
      ['--run', '--browser'].includes(args[i]) &&
        args[i + 1] &&
        !options[args[i]],
      'Unknown, missing or repeated argument',
    )
    options[args[i]] = args[i + 1]
  }
  const run = options['--run']
  must(
    run && path.isAbsolute(run) && path.resolve(run) === run,
    '--run must be an absolute normalized path',
  )
  const parent = realpathSync(path.dirname(run))
  must(
    parent === path.dirname(run) &&
      run !== ROOT &&
      !run.startsWith(`${ROOT}/`) &&
      !ROOT.startsWith(`${run}/`),
    'Evidence must be outside the checkout, without symlinked parents',
  )
  must(
    realpathSync(process.cwd()) === ROOT,
    'Run from the owning checkout root',
  )
  if (action === 'prepare') {
    await prepare(run, options['--browser'])
    return
  }
  identity(run)
  const readState = () => {
    const state = JSON.parse(
      readFileSync(path.join(run, 'state.json'), 'utf8'),
    ) as State
    must(
      state.version === 1 &&
        state.root === ROOT &&
        state.run === run &&
        (state.dbPort === undefined || isReaderDbPort(state.dbPort)),
      'Run belongs to a different checkout or unsupported schema',
    )
    return state
  }
  // Admit ownership before creating a lock in the supplied directory.
  const admitted = readState()
  if (action === 'evidence') {
    const files = readdirSync(run)
      .filter((name) => /^drive-\d+$/.test(name))
      .sort()
    console.log(
      JSON.stringify(
        {
          state: admitted.phase,
          runs: files.map((name) => {
            const f = path.join(run, name, 'verdict.json')
            return {
              path: path.dirname(f),
              verdict: existsSync(f)
                ? JSON.parse(readFileSync(f, 'utf8'))
                : { proven: false, reason: 'incomplete drive' },
            }
          }),
        },
        null,
        2,
      ),
    )
    return
  }
  await withOperationLock(run, async () => {
    // A prior operation may have finished between admission and acquisition.
    const s = readState()
    if (action === 'doctor')
      console.log(JSON.stringify(await doctor(s), null, 2))
    if (action === 'drive') await drive(s)
    if (action === 'cleanup') await cleanup(s)
  })
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(String(error))
    process.exitCode = 1
  })
}
