// @vitest-environment node
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Guards for the workflow that runs due schedules on production (#510).
 *
 * @remarks No test run executes a workflow, so its step is taken out of the
 * file and run here against a server on loopback. The text is matched for the
 * properties whose loss is silent.
 */

const workflow = readFileSync(
  path.resolve(__dirname, '../.github/workflows/scheduled-publishes.yml'),
  'utf8',
)
const script = workflow
  .slice(workflow.indexOf('        run: |\n') + '        run: |\n'.length)
  .replace(/^ {10}/gm, '')

const SECRET = 'workflow-test-secret'
const NOTHING = {
  ok: true,
  busy: false,
  failed: 0,
  interrupted: 0,
  invalid: 0,
  missed: 0,
  more: false,
  succeeded: 0,
}

describe('the scheduled-publishes step', () => {
  let server: Server
  let dir: string
  type Answer = {
    body: string
    headers?: Record<string, string>
    status: number
  }
  let reply: Answer
  /** Given first, one per call. */
  let replies: Answer[]
  let seen: { authorization?: string; method?: string; url?: string }[]

  beforeAll(async () => {
    // GitHub's runners have it. Without it the step answers as it does to a bad
    // reply, so the cases for those would pass without it.
    if (spawnSync('jq', ['--version']).status !== 0) {
      throw new Error('these tests need jq on PATH (brew install jq)')
    }
    dir = mkdtempSync(path.join(os.tmpdir(), 'scheduled-publishes-'))
    server = createServer((req, res) => {
      seen.push({
        authorization: req.headers.authorization,
        method: req.method,
        url: req.url,
      })
      const { body, headers, status } = replies.shift() ?? reply
      res.writeHead(status, headers).end(body)
    })
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    )
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { force: true, recursive: true })
  })

  beforeEach(() => {
    seen = []
    replies = []
    reply = { body: JSON.stringify(NOTHING), status: 200 }
  })

  const step = async (env: Record<string, string> = {}) => {
    const { port } = server.address() as AddressInfo
    const child = spawn('bash', ['-c', script], {
      env: {
        NODE_ENV: 'test',
        PATH: process.env.PATH,
        ENDPOINT: `http://127.0.0.1:${port}/api/scheduled-publishes`,
        GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
        SCHEDULE_RUNNER_SECRET: SECRET,
        ...env,
      },
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const code = await new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    )
    return { code, output }
  }

  it('posts once, with the secret in the header, and prints counts', async () => {
    reply.body = JSON.stringify({ ...NOTHING, succeeded: 2 })

    const { code, output } = await step()

    expect(seen).toEqual([
      {
        authorization: `Bearer ${SECRET}`,
        method: 'POST',
        url: '/api/scheduled-publishes',
      },
    ])
    expect(code).toBe(0)
    expect(output).toBe(
      'succeeded=2 failed=0 missed=0 interrupted=0 invalid=0 busy=false more=false\n',
    )
  })

  it('calls again while more is due, and adds the counts up', async () => {
    const answer = (counts: object) => ({
      body: JSON.stringify({ ...NOTHING, ...counts }),
      status: 200,
    })
    replies = [
      answer({ missed: 1, more: true, succeeded: 1 }),
      answer({ invalid: 1, more: true }),
      answer({ more: true, succeeded: 1 }),
    ]

    const { code, output } = await step()

    expect(seen).toHaveLength(4)
    expect(code).toBe(1)
    expect(output).toContain(
      'succeeded=2 failed=0 missed=1 interrupted=0 invalid=1 busy=false more=false\n',
    )
  })

  it('keeps its counts when a later call fails', async () => {
    replies = [
      {
        body: JSON.stringify({ ...NOTHING, more: true, succeeded: 1 }),
        status: 200,
      },
    ]
    reply = { body: '', status: 504 }

    const { code, output } = await step()

    expect(code).toBe(1)
    expect(output).toContain('succeeded=1')
    expect(output).toContain('The site answered 504.')
  })

  it('does nothing, and stays green, while the secret is unset', async () => {
    const { code, output } = await step({ SCHEDULE_RUNNER_SECRET: '' })

    expect(seen).toEqual([])
    expect(code).toBe(0)
    expect(output).toContain('not set')
  })

  it.each(['failed', 'missed', 'interrupted', 'invalid'])(
    'is red when a schedule was not carried out (%s)',
    async (count) => {
      reply.body = JSON.stringify({ ...NOTHING, [count]: 1, succeeded: 3 })

      const { code, output } = await step()

      expect(code).toBe(1)
      expect(output).toContain(`${count}=1`)
    },
  )

  it('is red when something else holds the queue: runs never overlap', async () => {
    reply.body = JSON.stringify({ ...NOTHING, busy: true })

    const { code, output } = await step()

    expect(code).toBe(1)
    expect(output).toContain('Another run is under way.')
    expect(seen).toHaveLength(1)
  })

  it.each([
    [401, '{"ok":false,"error":"Unauthorized"}'],
    [500, '{"ok":false,"error":"a title"}'],
    [200, '<html>a title</html>'],
    [200, '{"ok":false,"error":"a title"}'],
    [200, JSON.stringify({ ...NOTHING, failed: 'a title' })],
    [200, JSON.stringify({ ...NOTHING, busy: 'a title' })],
    [200, JSON.stringify({ ...NOTHING, more: 'a title' })],
    [200, JSON.stringify({ ...NOTHING, failed: -1, missed: 1 })],
    [200, JSON.stringify({ ...NOTHING, failed: 0.5 })],
    [200, JSON.stringify({ ...NOTHING, failed: 'a[$(echo a title)]' })],
    [200, JSON.stringify(NOTHING).replace('"failed":0', '"failed":1e1000')],
    [200, '{"ok":true}'],
    [200, ''],
  ])(
    'is red, and repeats nothing, on an answer it does not know (%i %s)',
    async (status, body) => {
      reply = { body, status }

      const { code, output } = await step()

      expect(code).toBe(1)
      expect(output).not.toContain('a title')
      expect(output).not.toContain(SECRET)
    },
  )

  it.each([301, 307, 308])(
    'takes the secret through no redirect (%i)',
    async (status) => {
      reply = { body: '', headers: { location: '/elsewhere' }, status }

      expect((await step()).code).toBe(1)
      expect(seen).toHaveLength(1)
    },
  )

  it('is red when the site cannot be reached', async () => {
    const { code, output } = await step({ ENDPOINT: 'http://127.0.0.1:1/' })

    expect(code).toBe(1)
    expect(output).toContain('The site did not answer (curl exit 7)')
    expect(output).not.toContain(SECRET)
  })
})

describe('the scheduled-publishes workflow', () => {
  it('calls production, over https', () => {
    expect(workflow.match(/ENDPOINT: .*/g)).toEqual([
      'ENDPOINT: https://brandonperfetti.com/api/scheduled-publishes',
    ])
  })

  it('runs on a schedule or by hand, never for a push or a pull request', () => {
    const on = /^on:\n((?: .*\n|\n)+)/m.exec(workflow)?.[1] ?? ''
    expect(on.match(/^ {2}\w+/gm)).toEqual([
      '  schedule',
      '  workflow_dispatch',
    ])
    expect(on).toContain("cron: '7,22,37,52 * * * *'")
  })

  it('does not run by hand from a branch by mistake', () => {
    expect(workflow).toMatch(/^ {4}if: github\.ref == 'refs\/heads\/master'$/m)
  })

  it('holds no token, runs no action, and prints no secret', () => {
    expect(workflow).toMatch(/^permissions: \{\}$/m)
    expect(workflow).not.toContain('uses:')
    expect(script).not.toMatch(/set -[a-z]*x|--verbose|--location| -L /)
  })

  it('gives the secret to the one step, and to no argument list', () => {
    expect(workflow.match(/\$\{\{.*?\}\}/g)).toEqual([
      '${{ secrets.SCHEDULE_RUNNER_SECRET }}',
    ])
    expect(script.match(/\$\{?SCHEDULE_RUNNER_SECRET\}?/g)).toHaveLength(2)
    expect(script).toMatch(
      /printf .*"\$SCHEDULE_RUNNER_SECRET" \|\n\s*curl --config -/,
    )
  })

  it('never runs twice at once, and never cancels a run', () => {
    expect(workflow).toMatch(
      /^concurrency:\n {2}group: scheduled-publishes\n {2}cancel-in-progress: false$/m,
    )
  })
})
