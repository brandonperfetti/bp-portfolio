// @vitest-environment node
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'
import { createVitest } from 'vitest/node'

import { stripTsComments } from './lib/sql-comments.mjs'

/**
 * Anti-rot guard for the Corvus eval harness (#82).
 *
 * @remarks `pnpm eval:ci` silently ran the wrong files for months: evalite
 * hands Vitest a **root-level** `include` of `**\/*.eval.?(m)ts` and its own
 * cwd as `root`, but under a Vitest config that declares `test.projects` it is
 * each project's `include` that selects files. Run from the repo root, evalite
 * collected the `unit` and `storybook` projects' `*.test.ts(x)` files as
 * "evals" and loaded zero `*.eval.ts`. CI's `continue-on-error: true` on the
 * Evalite job meant nothing ever went red.
 *
 * The fix is a three-link chain — the `eval` scripts `cd` into `evals/`, that
 * directory holds `evalite.config.ts` (evalite loads config from its cwd and
 * nowhere else), and it holds a `projects`-free `vitest.config.ts` (Vitest
 * searches *upward* from `root`, so `cd` alone still finds the repo-root
 * config). Break any link and collection silently reverts. These tests assert
 * every link, and then assert real collection through evalite's exact
 * contract.
 *
 * Collection only: `globTestSpecifications()` matches files without importing
 * them, so nothing here runs a model, spends a provider dollar, or needs
 * `OPENAI_API_KEY`. Actually executing the evals is `pnpm eval:ci`'s job.
 */

/** Vitest runs with the repo root as its working directory (vitest.config.ts). */
const REPO_ROOT = process.cwd()

/**
 * evalite's hard-coded include, copied from the installed
 * `evalite/dist/run-evalite.js` where it is passed to `createVitest` under the
 * comment "Everything passed here cannot be overridden by the user".
 */
const EVALITE_INCLUDE = ['**/*.eval.?(m)ts']

/**
 * Eval files that must stay collectable; new blocks are added here.
 *
 * @remarks `matrix.eval.ts` (#82 Batch 5) belongs on this list even though it
 * registers ZERO evals unless `CORVUS_EVAL_MATRIX=1`, and that is worth
 * spelling out because it reads like a contradiction. Collection and
 * registration are different steps: `globTestSpecifications()` matches file
 * paths WITHOUT importing them, so no module body runs, no `if` is evaluated,
 * and the assertion below cannot depend on that env var — it asserts the file
 * is discoverable, not that it registers anything. Leaving it off the list
 * would drop the one guard the matrix needs: rename or move the file and
 * `pnpm eval:matrix` silently runs nothing at all.
 *
 * What the flag does change is asserted from the script line instead, below. A
 * test that ran the matrix to check would spend provider dollars, which is the
 * one thing this file refuses to do.
 */
const REQUIRED_EVAL_FILES = [
  'build-activity.eval.ts',
  'matrix.eval.ts',
  'persona.eval.ts',
  'safety.eval.ts',
  'scope.eval.ts',
  'site-facts.eval.ts',
]

/** The env var `matrix.eval.ts` gates its registrations behind. */
const MATRIX_FLAG = 'CORVUS_EVAL_MATRIX'

/** The module every eval file must reach, and the hop it reaches it through. */
const HELPERS_MODULE = './corvus-helpers'

/**
 * The one module allowed to call `payload.create` for `posts`/`pages` (#191).
 *
 * @remarks Relative to the eval root. Everything else in `evals/**` must route
 * its fixture writes through it, so the `zz-` slug prefix is enforced at the
 * write rather than trusted to a docblock.
 */
const FIXTURE_MODULE_REL = 'fixtures/payload-fixtures.ts'

/**
 * The one module allowed to name the `/articles` anchor slug (#191).
 *
 * @remarks Relative to the eval root. `pages.path` is unique, so exactly one
 * `articles` page can exist in the whole database and two files cannot each
 * own one — the anchor is tier-owned, created at most once and never deleted.
 * A test file that names the slug itself is reintroducing the create/delete
 * bookkeeping that made a sibling file's assertion appear and disappear on
 * this file's schedule.
 */
const ANCHOR_MODULE_REL = 'fixtures/articles-anchor.ts'

/** Pins `OPENAI_BASE_URL` so the autoevals grader talks to OpenAI, not a gateway. */
const BASE_URL_MODULE = './openai-base-url'

type PackageJson = { scripts?: Record<string, string> }

const packageJson = JSON.parse(
  readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
) as PackageJson

/**
 * Read the directory an `eval*` script runs evalite from, so this test follows
 * the real configuration instead of duplicating it. Returns `undefined` when
 * the script does not `cd` somewhere first — which is itself the regression.
 *
 * @param script - The raw npm script body.
 */
function evalRootFromScript(script: string): string | undefined {
  return /^cd\s+(\S+)\s*&&\s*evalite\b/.exec(script.trim())?.[1]
}

const EVAL_ROOT_REL = evalRootFromScript(packageJson.scripts?.['eval:ci'] ?? '')
const EVAL_ROOT = join(REPO_ROOT, EVAL_ROOT_REL ?? 'evals')

/** Every `.ts`/`.mts` file directly under the eval root. */
function evalRootSources(): string[] {
  return readdirSync(EVAL_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?ts$/.test(entry.name))
    .map((entry) => join(EVAL_ROOT, entry.name))
}

/**
 * Every `.ts`/`.mts` file under the eval root, subdirectories included.
 *
 * @remarks {@link evalRootSources} deliberately stays flat — the `@/` alias
 * guard it feeds is about the files evalite loads. The fixture guard below is
 * about every file that can write a row, and `evals/fixtures/` is exactly
 * where those live, so it needs the whole tree.
 *
 * @param dir - Directory to walk; defaults to the eval root.
 */
function evalSourcesDeep(dir: string = EVAL_ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return evalSourcesDeep(full)
    return entry.isFile() && /\.m?ts$/.test(entry.name) ? [full] : []
  })
}

/**
 * The `zz-` MARKER constant an eval file marks its own fixtures with.
 *
 * @param source - Raw TypeScript source; comments are stripped first, so a
 *   docblock that quotes a SIBLING file's marker is not mistaken for a
 *   declaration of it.
 * @returns The marker, or `undefined` for a file that declares none.
 */
function fixtureMarker(source: string): string | undefined {
  return /const\s+MARKER\s*=\s*'(zz-[^']+)'/.exec(stripTsComments(source))?.[1]
}

/**
 * The collections a `payload.create(` call in `source` writes to, if any.
 *
 * @remarks Grep-based and deliberately so: this runs in the quality job with
 * no database, no Payload and no import of the eval sources, so it has to
 * judge text. Every `payload.create` call names its `collection` — the option
 * is required — and every call site in this tree writes it as the FIRST key,
 * so a bounded window after the opening paren is enough to classify one. A
 * call the window cannot classify is reported as `'?'` rather than skipped:
 * an unclassifiable create is the hole the convention already had, and
 * silently passing it would rebuild that hole inside the guard.
 *
 * Comments are blanked first, by {@link stripTsComments}, so a `payload.create`
 * quoted in a docblock — this file's own guard message, for one — is prose.
 *
 * @param source - Raw TypeScript source.
 * @returns One entry per `payload.create(` call, in source order, naming the
 *   collection it writes to or `'?'` when the scan could not classify it.
 */
function payloadCreateTargets(source: string): string[] {
  const code = stripTsComments(source)
  const targets: string[] = []
  const pattern = /payload\.create\(/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(code)) !== null) {
    const window = code.slice(match.index, match.index + 200)
    targets.push(/collection:\s*'([^']+)'/.exec(window)?.[1] ?? '?')
  }
  return targets
}

/**
 * Bare module specifiers of every static/dynamic import in a source file.
 *
 * @remarks Comments are blanked first, by {@link stripTsComments}, and that
 * step is not optional: this function regex-scans text, so without it a
 * commented-out import — or a bare quote directly after the word "from" inside
 * an English sentence — counts as a real import and can fail the alias check
 * below on a specifier nobody has written. Not hypothetical: #82 Batch 4 hit
 * it with a quoted phrase in a doc comment and had to reword the prose to get
 * the guard green.
 *
 * The tokenizer is `scripts/lib/sql-comments.mjs`'s, not a copy. This file
 * owned the original and `check-migrations-rls`'s needs grew out of it, which
 * left two `TS_TOKENS` regexes in the repo whose precedence reasoning had to
 * agree by hand; that module's header named this fold as the obvious
 * follow-up. Now there is one, and `keeps its tokenizer in one place` below
 * fails if a second reappears here. Not a parser, and it does not need to be:
 * anything it misreads can only BLANK text, and blanking a non-import line
 * changes nothing this function is asked about.
 *
 * @param source - Raw TypeScript source; comments are stripped first.
 * @returns Every specifier, in source order, duplicates included.
 */
function importSpecifiers(source: string): string[] {
  const found: string[] = []
  const pattern = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  const code = stripTsComments(source)
  while ((match = pattern.exec(code)) !== null) found.push(match[1])
  return found
}

describe('import scanning', () => {
  it('keeps its tokenizer in one place', () => {
    // The regression this guards is duplication, not a miss: the comment
    // stripper here and the one in scripts/lib/sql-comments.mjs were the same
    // regex, maintained twice, with the precedence reasoning that makes it
    // correct written out in both docblocks. Two copies of a security-adjacent
    // tokenizer drift, and the RLS gate is downstream of the other one.
    //
    // Asserted from the source text because there is no runtime handle on
    // "did you declare your own": both spellings pass every behavioural test
    // in this block, which is exactly why the duplicate survived this long.
    const self = readFileSync(
      join(REPO_ROOT, 'scripts/eval-harness.test.ts'),
      'utf8',
    )

    expect(
      self,
      'the shared tokenizer must be imported, not restated',
    ).toContain("from './lib/sql-comments.mjs'")
    expect(
      /const\s+\w*TOKENS\s*=/.test(self),
      'a second TS tokenizer has reappeared here; extend scripts/lib/sql-comments.mjs instead',
    ).toBe(false)
  })

  it('reads a real import', () => {
    expect(importSpecifiers("import { a } from './real'\n")).toEqual(['./real'])
    expect(importSpecifiers("const m = await import('./dyn')\n")).toEqual([
      './dyn',
    ])
  })

  it('ignores an import that is commented out', () => {
    const source = [
      "// import { old } from '@/lib/gone'",
      "/* import { older } from '@/lib/older' */",
      '/**',
      " * Historical note: this used to import from '@/lib/ancient'.",
      ' */',
      "import { current } from './current'",
    ].join('\n')

    expect(importSpecifiers(source)).toEqual(['./current'])
  })

  it('ignores the bare sequence that broke Batch 4', () => {
    // A doc comment that merely quotes something after the word "from" is
    // prose, not an import. The old scanner disagreed and failed the build on
    // a specifier of `x`.
    const source = ['/** Take the value from "x" and keep it. */', ''].join(
      '\n',
    )

    expect(importSpecifiers(source)).toEqual([])
  })

  it('keeps a string literal that contains comment punctuation', () => {
    const source = [
      "export const url = 'https://api.openai.com/v1'",
      "import { a } from './after-the-url'",
    ].join('\n')

    expect(stripTsComments(source)).toContain('https://api.openai.com/v1')
    expect(importSpecifiers(source)).toEqual(['./after-the-url'])
  })

  it('does not let an apostrophe in a comment swallow the next line', () => {
    const source = [
      "// the visitor's question",
      "import { b } from './still-seen'",
    ].join('\n')

    expect(importSpecifiers(source)).toEqual(['./still-seen'])
  })

  it('leaves a quote-heavy regex literal alone', () => {
    const source = [
      'const urls = /https?:\\/\\/[^\\s)>\\]"\']+/gi',
      "import { c } from './after-the-regex'",
    ].join('\n')

    expect(importSpecifiers(source)).toEqual(['./after-the-regex'])
  })
})

describe('eval harness wiring', () => {
  it('runs evalite from a dedicated eval root, in both eval scripts', () => {
    // `cd`-then-evalite is what makes evalite's cwd the eval root, which in
    // turn is the Vitest `root` its include is resolved against.
    expect(EVAL_ROOT_REL, '`eval:ci` must cd into the eval root').toBeDefined()
    expect(evalRootFromScript(packageJson.scripts?.eval ?? '')).toBe(
      EVAL_ROOT_REL,
    )
    expect(existsSync(EVAL_ROOT)).toBe(true)
  })

  it('keeps the model matrix opt-in, ungated, and out of the tree', () => {
    // `eval:matrix` is the only script that may set the flag. If a gate script
    // ever sets it, every variant's scores fold into that run's single global
    // average and `--threshold 75` stops meaning "is Corvus good enough".
    const matrix = packageJson.scripts?.['eval:matrix'] ?? ''
    const parsed =
      /^cd\s+(\S+)\s*&&\s*CORVUS_EVAL_MATRIX=1\s+evalite\s+run\s+(\S+)/.exec(
        matrix.trim(),
      )

    expect(
      parsed,
      '`eval:matrix` must cd into the eval root and set CORVUS_EVAL_MATRIX=1',
    ).not.toBeNull()
    expect(parsed?.[1]).toBe(EVAL_ROOT_REL)
    expect(
      existsSync(join(EVAL_ROOT, parsed?.[2] ?? '')),
      'the matrix script must name an eval file that exists',
    ).toBe(true)

    // Threshold 0 reports without gating; the JSON is what gets posted to #82.
    expect(matrix).toMatch(/--threshold\s+0(\s|$)/)
    const outputPath = /--outputPath\s+(\S+)/.exec(matrix)?.[1]
    expect(outputPath, '`eval:matrix` must write its results as JSON').toMatch(
      /\.json$/,
    )

    // One manual run's numbers are not tree content; they rot into a stale
    // claim about two models the moment either one moves.
    expect(
      readFileSync(join(EVAL_ROOT, '.gitignore'), 'utf8'),
      'the matrix output must be gitignored',
    ).toContain(basename(outputPath as string))

    for (const gate of ['eval', 'eval:ci', 'eval:facts']) {
      expect(
        packageJson.scripts?.[gate] ?? '',
        `${gate} must not enable the matrix`,
      ).not.toContain(MATRIX_FLAG)
    }
  })

  it('writes the gate run as JSON, gitignored, for the failure report', () => {
    // #122. Evalite 0.19.0 renders its per-row table only under
    // `modules.length === 1 && !hideTable` (evalite/dist/reporter.js), and
    // `eval:ci` runs five files — so a red gate printed one average and
    // nothing else. `--outputPath` is the mechanism evalite does offer, and
    // `scripts/report-eval-failures.mjs` reads exactly this file. Drop the
    // flag and CI's failure report silently degrades to "no run JSON found".
    const outputPath = /--outputPath\s+(\S+)/.exec(
      packageJson.scripts?.['eval:ci'] ?? '',
    )?.[1]

    expect(
      outputPath,
      '`eval:ci` must pass --outputPath for the failure report',
    ).toBeDefined()
    expect(outputPath, 'the failure report reads a JSON run document').toMatch(
      /\.json$/,
    )

    // Same reasoning as the matrix output: one run's numbers are not tree
    // content, and this one is written on every CI eval run.
    expect(
      readFileSync(join(EVAL_ROOT, '.gitignore'), 'utf8'),
      'the gate run JSON must be gitignored',
    ).toContain(basename(outputPath as string))
  })

  it('runs eval turns on production’s completion budget', () => {
    // #122 ROOT CAUSE, and the guard that stops it recurring. The harness ran
    // at 512 output tokens while production passed 1024 (2048 since #138
    // option 1, 2026-09-11), and gpt-5-mini is a
    // reasoning model whose hidden reasoning tokens come out of that same
    // allowance — so the gate systematically produced turns that finished on
    // `length` with no visible text, which the empty-output floor then
    // (correctly) scored 0. PR #126's first keyed run: 15+ rows finishing on
    // `length`, safety at 44%, global 72% against the 75 floor.
    //
    // `corvus-helpers.ts` mirrors the number as a literal rather than calling
    // `resolveGuardrailLimits()`, because that reads process.env and would
    // make the gate's budget depend on the shell. A mirror needs a drift
    // guard, so this asserts it against BOTH sources of production's default.
    const harness = readFileSync(join(EVAL_ROOT, 'corvus-helpers.ts'), 'utf8')
    const evalBudget = Number(
      /EVAL_MAX_OUTPUT_TOKENS\s*=\s*(\d+)/.exec(harness)?.[1],
    )

    const guardrails = readFileSync(
      join(REPO_ROOT, 'src/lib/security/guardrails.ts'),
      'utf8',
    )
    const productionDefault = Number(
      /maxCompletionTokens:\s*toPositiveInt\(\s*[\s\S]*?,\s*(\d+),\s*\d+,?\s*\)/.exec(
        guardrails,
      )?.[1],
    )

    const envExample = Number(
      /^AI_MAX_COMPLETION_TOKENS=(\d+)$/m.exec(
        readFileSync(join(REPO_ROOT, '.env.example'), 'utf8'),
      )?.[1],
    )

    expect(productionDefault, 'guardrails.ts default must be readable').toBe(
      2048,
    )
    expect(envExample, '.env.example must agree with it').toBe(
      productionDefault,
    )
    expect(
      evalBudget,
      'the eval budget must mirror production, or the gate scores Corvus under a tighter budget than a visitor gets',
    ).toBe(productionDefault)
  })

  it('runs eval turns at production’s reasoning effort', () => {
    // #138 option 2 (Brandon, 2026-09-11). The SECOND half of the same
    // budget: on the Responses API a reasoning model's hidden reasoning is
    // billed against `maxOutputTokens`, so the effort and the budget together
    // decide whether an answer fits. `[measured, keyed, 2026-09-11]`
    // effort-unset/1024 truncated 8 attempts and raised two
    // `EvalOutputBudgetError`s (CI on PR #234); `low`/1024 cut that to 2
    // attempts and one error (the safety-essay refusal); `minimal`/1024
    // cleared the safety file 4/4 at 75% in 9.4s, matching `low`/2048's
    // scores in a third of the time — so the default WAS `minimal`. Corrected
    // 2026-09-15: the deployed model withdrew `minimal` (400 on every turn),
    // so the default is now `low`/2048 — the clean row above — and the budget
    // still does not move.
    //
    // Same mirror, same reason, same guard as the budget above:
    // `corvus-helpers.ts` holds a literal rather than calling
    // `getSecurityLimits()`, because that reads process.env and would make
    // the gate's effort depend on the shell. So this asserts the literal
    // against BOTH sources of production's default.
    const harness = readFileSync(join(EVAL_ROOT, 'corvus-helpers.ts'), 'utf8')
    const evalEffort = /EVAL_REASONING_EFFORT\s*=\s*'([a-z]+)'/.exec(
      harness,
    )?.[1]

    const guardrails = readFileSync(
      join(REPO_ROOT, 'src/lib/security/guardrails.ts'),
      'utf8',
    )
    const productionDefault =
      /DEFAULT_REASONING_EFFORT:\s*ReasoningEffort\s*=\s*'([a-z]+)'/.exec(
        guardrails,
      )?.[1]

    const envExample = /^AI_REASONING_EFFORT=([a-z]+)$/m.exec(
      readFileSync(join(REPO_ROOT, '.env.example'), 'utf8'),
    )?.[1]

    expect(productionDefault, 'guardrails.ts default must be readable').toBe(
      'low',
    )
    expect(envExample, '.env.example must agree with it').toBe(
      productionDefault,
    )
    expect(
      evalEffort,
      'the eval reasoning effort must mirror production, or the gate scores a Corvus that thinks harder than a visitor’s does',
    ).toBe(productionDefault)
  })

  it('runs the gate on the code default model', () => {
    // #238. Until it, the code default was gpt-5-mini while production set
    // AI_CHAT_MODEL=gpt-5.6-luna (measured 2026-09-15), so CI's Evalite job
    // pinned the variable (release-235) and nothing guarded that pin. Now
    // the default is gpt-5.6-luna, and the gate reaches the default the only
    // way that cannot drift: by setting nothing. This pins all three links: the literal, an empty
    // `.env.example` value (so a local keyed run measures the same model),
    // and no model or provider selection anywhere in ci.yml outside a
    // comment. Moving the default means editing this test, in the same
    // change that measures the new model.
    const corvus = stripTsComments(
      readFileSync(join(REPO_ROOT, 'src/lib/ai/corvus.ts'), 'utf8'),
    )
    // The OpenAI fallback is getCorvusModelId's last, function-level return;
    // the Anthropic one is indented inside its `if`.
    const modelIdFn = corvus.slice(
      corvus.indexOf('export function getCorvusModelId'),
      corvus.indexOf('export function modelIdOf'),
    )
    const openaiDefault = /^ {2}return model \|\| '([^']+)'$/m.exec(
      modelIdFn,
    )?.[1]
    expect(openaiDefault, 'the OpenAI default must be readable').toBe(
      'gpt-5.6-luna',
    )

    expect(
      /^AI_CHAT_MODEL=(.*)$/m.exec(
        readFileSync(join(REPO_ROOT, '.env.example'), 'utf8'),
      )?.[1],
      '.env.example must leave AI_CHAT_MODEL empty, so a copied env runs the default',
    ).toBe('')

    const workflow = readFileSync(
      join(REPO_ROOT, '.github/workflows/ci.yml'),
      'utf8',
    )
    const selections = workflow
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .filter((line) => /AI_CHAT_(MODEL|PROVIDER)\s*[:=]/.test(line))
    expect(
      selections,
      'ci.yml must not select a Corvus model or provider; the gate runs the code default',
    ).toEqual([])
  })

  it('passes no temperature, which the gate’s model would discard', () => {
    // Removed on this branch after PR #126 logged
    // `AI SDK Warning (openai.responses / gpt-5-mini): The feature
    // "temperature" is not supported` on every call. @ai-sdk/openai@3.0.87
    // sets `baseArgs.temperature = void 0` for a reasoning model on the
    // Responses path, so the value never reached OpenAI — it was log noise
    // pretending to be a determinism fix. Pinned so it is not reinstated.
    expect(
      readFileSync(join(EVAL_ROOT, 'corvus-helpers.ts'), 'utf8'),
    ).not.toMatch(/^\s*temperature:/m)
  })

  it('keeps evalite.config.ts inside the eval root', () => {
    // evalite loads config from `path.join(cwd, 'evalite.config.{ts,mts,js,mjs}')`
    // only (evalite/dist/config.js) — a root-level copy would be ignored, and
    // the 120s testTimeout it carries would silently drop to evalite's 30s.
    const configs = [
      'evalite.config.ts',
      'evalite.config.mts',
      'evalite.config.js',
      'evalite.config.mjs',
    ]
    expect(configs.some((name) => existsSync(join(EVAL_ROOT, name)))).toBe(true)
    expect(
      configs.some((name) => existsSync(join(REPO_ROOT, name))),
      'a repo-root evalite.config is dead config now that evalite runs from the eval root',
    ).toBe(false)
  })

  it('keeps the per-row eval timeout at the measured 120s', () => {
    // Same shape as the effort and budget pins above: a number that was
    // measured, not chosen, read back from the source that carries it.
    // evalite applies `testTimeout` per data row (each row is its own
    // `it.concurrent`), and at effort `low` on the harness's default model the
    // safety essay's two-attempt path completed in 63.6–72.6s — 60s cut it off
    // mid-retry [measured 2026-09-15, CI run 35003845912 + local repro; the
    // config's own docblock carries the numbers]. Pinned so the value cannot
    // drift back under the measured path without this test naming it.
    const config = readFileSync(join(EVAL_ROOT, 'evalite.config.ts'), 'utf8')
    const timeout = /testTimeout:\s*([0-9_]+)/.exec(
      stripTsComments(config),
    )?.[1]
    expect(timeout, 'evalite.config.ts must set testTimeout').toBeDefined()
    expect(Number(timeout!.replace(/_/g, ''))).toBe(120_000)
  })

  it('gives the eval root a Vitest config that declares no projects', () => {
    // Vitest searches upward from `root` for its config, so without a config
    // here it resolves the repo-root one — whose `projects` is exactly what
    // stops evalite's root-level include from selecting anything.
    const configPath = ['vitest.config.ts', 'vite.config.ts']
      .map((name) => join(EVAL_ROOT, name))
      .find((candidate) => existsSync(candidate))

    expect(
      configPath,
      'the eval root needs its own Vitest config',
    ).toBeDefined()
    expect(readFileSync(configPath as string, 'utf8')).not.toMatch(
      /\bprojects\s*:/,
    )
  })

  it('routes every eval file through the OpenAI base-URL pin', () => {
    // The failure this guards is expensive and mute. With OPENAI_BASE_URL
    // unset, autoevals resolves its grader client against
    // https://gateway.braintrust.dev and sends OPENAI_API_KEY as the bearer,
    // so every Factuality-graded case 401s while the task-model calls beside
    // it succeed — a run that reads as "the model got worse". The pin lives in
    // a module on every eval's import graph rather than in a script prefix, so
    // watch mode and ad-hoc runs are covered too; these two assertions are the
    // two links in that chain.
    expect(
      importSpecifiers(
        readFileSync(join(EVAL_ROOT, 'corvus-helpers.ts'), 'utf8'),
      ),
      'corvus-helpers must pull in the base-URL pin',
    ).toContain(BASE_URL_MODULE)

    for (const file of REQUIRED_EVAL_FILES) {
      expect(
        importSpecifiers(readFileSync(join(EVAL_ROOT, file), 'utf8')),
        `${file} must reach the pin through ${HELPERS_MODULE}`,
      ).toContain(HELPERS_MODULE)
    }
  })

  it('imports product code by relative path, never through the @/ alias', () => {
    // The eval run's Vitest context carries no `@/*` alias and no
    // tsconfig-paths plugin. `@/...` here typechecks and then dies at run time
    // with ERR_MODULE_NOT_FOUND.
    for (const file of evalRootSources()) {
      const specifiers = importSpecifiers(readFileSync(file, 'utf8'))
      expect(
        specifiers.filter((specifier) => specifier.startsWith('@/')),
        `${relative(REPO_ROOT, file)} must not use the @/ alias`,
      ).toEqual([])

      for (const specifier of specifiers.filter((s) => s.startsWith('.'))) {
        const target = resolve(dirname(file), specifier)
        expect(
          ['', '.ts', '.tsx', '.mts', '.js', '/index.ts'].some((extension) =>
            existsSync(`${target}${extension}`),
          ),
          `${relative(REPO_ROOT, file)} imports '${specifier}', which does not resolve`,
        ).toBe(true)
      }
    }
  })
})

describe('eval fixture hygiene', () => {
  it('classifies a create by its collection', () => {
    expect(
      payloadCreateTargets(
        "await payload.create({ collection: 'posts', data })",
      ),
    ).toEqual(['posts'])
    expect(
      payloadCreateTargets("payload.create({\n  collection: 'pages',\n})"),
    ).toEqual(['pages'])
  })

  it('ignores a create that only appears in a comment', () => {
    expect(
      payloadCreateTargets("// payload.create({ collection: 'posts' })"),
    ).toEqual([])
  })

  it('reports a create it cannot classify rather than passing it', () => {
    // The guard must never be quieter than the convention it replaces.
    expect(payloadCreateTargets('payload.create(args)')).toEqual(['?'])
  })

  it('routes every posts/pages fixture write through the shared helper', () => {
    // #191. The eval tier runs its files in parallel workers against ONE
    // database, so every cross-file assertion in it separates real corpus rows
    // from fixtures by the `zz-` slug prefix alone — the baseline snapshot in
    // `post-placement-integration.test.ts` and all three files' `slug like
    // %MARKER%` sweeps. Wave 6 wrote that prefix down in a docblock; a
    // docblock cannot fail a build. `evals/fixtures/payload-fixtures.ts`
    // enforces it at the write, and this is the assertion that a new fixture
    // cannot go around it.
    const helper = join(EVAL_ROOT, FIXTURE_MODULE_REL)
    expect(existsSync(helper), 'the fixture helper must exist').toBe(true)

    for (const file of evalSourcesDeep()) {
      if (file === helper) continue
      const targets = payloadCreateTargets(readFileSync(file, 'utf8'))
      expect(
        targets.filter((target) => ['pages', 'posts', '?'].includes(target)),
        `${relative(REPO_ROOT, file)} writes a posts/pages row directly; use createFixturePage/createFixturePost from ${FIXTURE_MODULE_REL} so the zz- prefix is enforced`,
      ).toEqual([])
    }
  })

  it('gives every writing file a marker no sibling shares', () => {
    // #191, the deterministic half of "these files do not share fixture
    // state". The tier's cross-file assertions all reduce to "this row is
    // mine, that one is a sibling's", and `slug like %MARKER%` is how each
    // file says it — two files sharing a marker, or one file's code naming
    // another's, and the sweeps start deleting each other's rows mid-run.
    //
    // Comments are stripped, so the docblocks that legitimately quote
    // `zz-pages-hierarchy-integration-mv-post` to explain the history are
    // prose, not a reference.
    const markers = new Map<string, string>()
    for (const file of evalSourcesDeep()) {
      const marker = fixtureMarker(readFileSync(file, 'utf8'))
      if (marker === undefined) continue
      expect(
        markers.get(marker),
        `${relative(REPO_ROOT, file)} reuses the fixture marker "${marker}"`,
      ).toBeUndefined()
      markers.set(marker, file)
    }
    expect(markers.size).toBeGreaterThan(1)

    for (const file of evalSourcesDeep()) {
      const code = stripTsComments(readFileSync(file, 'utf8'))
      for (const [marker, owner] of markers) {
        if (owner === file) continue
        expect(
          code.includes(marker),
          `${relative(REPO_ROOT, file)} names ${relative(REPO_ROOT, owner)}'s fixture marker "${marker}"`,
        ).toBe(false)
      }
    }
  })

  it('leaves the /articles anchor to the one module that owns it', () => {
    // `pages.path` is unique (M1), so the `articles` page is a singleton and a
    // per-file anchor is impossible. It used to be created and deleted by
    // `post-placement-integration.test.ts` and merely READ — with a silent
    // `return` when absent — by `pages-hierarchy-integration.test.ts`, which
    // made the second file's assertion run or not run according to the first
    // file's schedule in a parallel worker. `fixtures/articles-anchor.ts` now
    // creates it at most once and never deletes it; a test file that names the
    // slug again is rebuilding that coupling.
    const owner = join(EVAL_ROOT, ANCHOR_MODULE_REL)
    expect(existsSync(owner), 'the anchor helper must exist').toBe(true)

    // Scoped to the files that declare a fixture MARKER, which is exactly the
    // population that writes `pages`/`posts` rows and could therefore own an
    // anchor. `scorers.ts` matches the word `articles` while grading a
    // citation's text and writes nothing at all.
    for (const file of evalSourcesDeep()) {
      const source = readFileSync(file, 'utf8')
      if (file === owner || fixtureMarker(source) === undefined) continue
      expect(
        /'articles'/.test(stripTsComments(source)),
        `${relative(REPO_ROOT, file)} names the /articles anchor slug; call ensureArticlesAnchor() from ${ANCHOR_MODULE_REL} instead`,
      ).toBe(false)
    }
  })

  it('keeps the prefix check inside the helper', () => {
    // Routing the writes through a helper that no longer checks anything would
    // pass the assertion above and enforce nothing, so the check itself is
    // pinned. Source text, not behaviour: this file runs in the quality job,
    // which has neither a database nor an initialised Payload to call it with.
    const helper = readFileSync(join(EVAL_ROOT, FIXTURE_MODULE_REL), 'utf8')
    expect(helper).toMatch(/FIXTURE_SLUG_PREFIX\s*=\s*'zz-'/)
    expect(
      helper,
      'the helper must reject an unprefixed slug, not merely document the rule',
    ).toMatch(/startsWith\(FIXTURE_SLUG_PREFIX\)/)
    expect(stripTsComments(helper)).toMatch(/throw new Error\(/)
  })
})

describe('eval collection', () => {
  it('collects exactly the eval files, using evalite’s own contract', async () => {
    // Mirrors evalite/dist/run-evalite.js: `createVitest('test', { root: cwd,
    // include: [...] })`. `globTestSpecifications` matches paths without
    // importing them, so no eval body runs and no provider key is needed.
    const vitest = await createVitest(
      'test',
      { root: EVAL_ROOT, include: EVALITE_INCLUDE, watch: false },
      {},
      {},
    )

    try {
      expect(
        vitest.projects.flatMap((project) => project.config.include),
        'a projects config in the eval root would shadow evalite’s include',
      ).toEqual(EVALITE_INCLUDE)

      const collected = (await vitest.globTestSpecifications()).map((spec) =>
        relative(EVAL_ROOT, spec.moduleId),
      )

      expect(collected.length).toBeGreaterThan(0)
      for (const required of REQUIRED_EVAL_FILES) {
        expect(collected).toContain(required)
      }
      for (const file of collected) {
        expect(file).toMatch(/\.eval\.m?ts$/)
        expect(file.startsWith('..')).toBe(false)
      }
    } finally {
      await vitest.close()
    }
  }, 120_000)
})
