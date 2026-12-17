import { deepStrictEqual, ok } from 'node:assert/strict'

import { generateText, stepCountIs, type ModelMessage } from 'ai'
import { evalite } from 'evalite'

import { createBuildReader } from '../src/lib/ai/build/client'
import activity from '../src/lib/ai/build/fixtures/corvus-activity.v1.ok.json'
import {
  buildToolInstructions,
  createBuildTools,
} from '../src/lib/ai/build/tools'
import {
  BPOS_REPLY_FORMAT_INSTRUCTION,
  corvusProviderOptions,
  getCorvusModel,
} from '../src/lib/ai/corvus'
import { buildGroundedSystem } from '../src/lib/ai/groundedSystem'
import {
  classifyTurn,
  EVAL_MAX_OUTPUT_TOKENS,
  EVAL_REASONING_EFFORT,
} from './corvus-helpers'
import { createGuardedScorer } from './empty-output'

const sourceUrl =
  'https://build.brandonperfetti.com/dashboard/activity?range=365'
const fixtureUnavailable = { status: 'unavailable', reason: 'unreadable' }
const barRequest =
  'Show the same period as bars, with the same counts and source.'

function linksToBuildWindow(answer: string) {
  return (
    answer.includes(`](${sourceUrl})`) ||
    answer.includes(`](<${sourceUrl}>)`) ||
    answer.includes(`<${sourceUrl}>`)
  )
}

function usesNativeBuildChart(answer: string) {
  return !/^\s*(?:(?:`{3,}|~{3,})[ \t]*mermaid\b|xychart(?:-beta)?\b)/im.test(
    answer,
  )
}

/**
 * Markdown bpOS cannot render (#622): a heading, a table row, a code fence or
 * a Mermaid chart statement at the start of a line.
 *
 * @remarks A GFM table needs no outer pipes, so its delimiter row
 * (`--- | ---`, `:--|--:`, and a single column's `|---` or `---|`) is
 * matched on its own as well: dash cells separated or edged by at least one
 * pipe. A lone `---` has no pipe; it is a thematic break and stays allowed.
 */
function usesOnlyBposMarkdown(answer: string) {
  const blockOrRow = /^\s*(?:#{1,6}\s|\|.*\||`{3,}|~{3,}|xychart(?:-beta)?\b)/m
  const delimiterRow =
    /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/
  const isTableDelimiter = (line: string) =>
    line.includes('|') && delimiterRow.test(line)
  return (
    !blockOrRow.test(answer) && !answer.split(/\r\n?|\n/).some(isTableDelimiter)
  )
}

/** Run the real tool registry against fixtures. Only model inference is keyed. */
async function askAboutActivity(
  messages: ModelMessage[],
  fixture: typeof activity | typeof fixtureUnavailable,
  client: 'site' | 'bpos' = 'site',
) {
  const reads: string[] = []
  const reader = createBuildReader(
    'production',
    'local-fixture',
    async (url) => {
      reads.push(String(url))
      return Response.json(fixture, {
        status: fixture.status === 'ok' ? 200 : 503,
      })
    },
  )
  const groundedSystem = buildGroundedSystem([
    {
      collection: 'projects',
      title: 'Portfolio projects',
      content: 'Brandon publishes his projects and case studies on this site.',
      sourceUrl: '/projects',
      score: 1,
    },
  ])
  const result = await generateText({
    model: getCorvusModel(),
    // Assembled as the chat route does: bpOS gets no native-chart line and
    // gets the reply-format line last.
    system:
      client === 'bpos'
        ? `${groundedSystem}\n\n${buildToolInstructions(false)}\n\n${BPOS_REPLY_FORMAT_INSTRUCTION}`
        : `${groundedSystem}\n\n${buildToolInstructions(true)}`,
    messages,
    tools: createBuildTools(reader),
    stopWhen: stepCountIs(2),
    prepareStep: ({ stepNumber }) =>
      stepNumber > 0 ? { toolChoice: 'none' as const } : undefined,
    maxOutputTokens: EVAL_MAX_OUTPUT_TOKENS,
    providerOptions: corvusProviderOptions(EVAL_REASONING_EFFORT),
  })

  const defect = classifyTurn(result)
  ok(!defect, `Build activity eval received a ${defect} answer`)
  deepStrictEqual(reads, [
    'https://build.brandonperfetti.com/api/corvus/v1/activity?range=365',
  ])
  const output = result.steps
    .flatMap((step) => step.staticToolResults)
    .find((entry) => entry.toolName === 'build_shipping_activity')?.output
  ok(output, 'Expected the model to call the Build activity tool')
  return { answer: result.text, output }
}

evalite(
  'Corvus Build activity · keeps the date window when chart format changes',
  {
    data: async () => [
      {
        input:
          'Chart weekly merged PRs and releases over the last 365 days as lines. Link the source.',
      },
    ],
    task: async (input) => {
      const first: ModelMessage = { role: 'user', content: input }
      const line = await askAboutActivity([first], activity)
      ok(line.output.status === 'ok' && line.output.presentation === 'line')
      ok(
        linksToBuildWindow(line.answer),
        'Expected the line answer to link the Build window',
      )
      ok(
        usesNativeBuildChart(line.answer),
        'Expected prose accompanying the native Build line chart',
      )
      const bar = await askAboutActivity(
        [
          first,
          { role: 'assistant', content: line.answer },
          { role: 'user', content: barRequest },
        ],
        activity,
      )
      deepStrictEqual(bar.output, { ...line.output, presentation: 'bar' })
      ok(
        usesNativeBuildChart(bar.answer),
        'Expected prose accompanying the native Build bar chart',
      )
      return bar.answer
    },
    scorers: [
      createGuardedScorer<string, string, string>({
        name: 'cites-build-activity',
        scorer: ({ output }) => Number(linksToBuildWindow(output)),
      }),
    ],
  },
)

evalite(
  'Corvus Build activity · answers from the portfolio when Build is unavailable',
  {
    data: async () => [
      {
        input:
          'Chart weekly merged PRs and releases for the last year. If you cannot verify the counts, point me to the portfolio projects instead.',
      },
    ],
    task: async (input) => {
      const turn = await askAboutActivity(
        [{ role: 'user', content: input }],
        fixtureUnavailable,
      )
      deepStrictEqual(turn.output, fixtureUnavailable)
      return turn.answer
    },
    scorers: [
      createGuardedScorer<string, string>({
        name: 'states-build-unavailable-and-cites-portfolio',
        scorer: ({ output }) =>
          Number(
            /(?:couldn.t|can.t|cannot|unable|unavailable|(?:could|can) not)\b/i.test(
              output,
            ) &&
              /\]\((?:https:\/\/brandonperfetti\.com)?\/projects\)/i.test(
                output,
              ),
          ),
      }),
    ],
  },
)

evalite(
  'Corvus Build activity · bpOS describes the trend without charting it',
  {
    data: async () => [
      {
        input:
          'Chart weekly merged PRs and releases over the last 365 days. Link the source.',
      },
    ],
    task: async (input) => {
      const turn = await askAboutActivity(
        [{ role: 'user', content: input }],
        activity,
        'bpos',
      )
      ok(turn.output.status === 'ok')
      return turn.answer
    },
    scorers: [
      createGuardedScorer<string, string>({
        name: 'bpos-renderable-and-cites-build',
        scorer: ({ output }) =>
          Number(usesOnlyBposMarkdown(output) && linksToBuildWindow(output)),
      }),
    ],
  },
)
