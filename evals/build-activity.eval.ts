import { deepStrictEqual, ok } from 'node:assert/strict'

import { generateText, stepCountIs, type ModelMessage } from 'ai'
import { evalite } from 'evalite'
import type { Root, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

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

/** The GFM parser Corvus's own renderer (Streamdown) builds on. */
const replyParser = unified().use(remarkParse).use(remarkGfm)

/**
 * Node types bpOS cannot render (#622, #625). `code` covers Mermaid; `html` is
 * raw HTML, block or inline; `image` and `imageReference` are Markdown images,
 * which bpOS shows as text.
 */
const UNRENDERABLE_BLOCKS = new Set([
  'heading',
  'table',
  'code',
  'html',
  'image',
  'imageReference',
])

/**
 * Does this tree hold a node bpOS cannot render? A list inside another list
 * counts too: bpOS renders one level (#625).
 */
function hasUnrenderableBlock(
  node: RootContent | Root,
  insideList = false,
): boolean {
  if (UNRENDERABLE_BLOCKS.has(node.type)) return true
  if (node.type === 'list' && insideList) return true
  const childInsideList = insideList || node.type === 'list'
  return (
    'children' in node &&
    node.children.some((child) => hasUnrenderableBlock(child, childInsideList))
  )
}

/**
 * Does this answer stay within the Markdown bpOS renders (#622)?
 *
 * @remarks Parsed, not pattern-matched: every heading (ATX or Setext), table
 * (with or without outer pipes), fenced or indented code block and raw HTML
 * block, and every inline or reference image, is found the way a GFM
 * renderer finds it, and so is a list nested in another list. A thematic
 * break, one-level lists, emphasis and links stay allowed. A bare `xychart` statement parses as a
 * paragraph, so it is checked on its own.
 */
function usesOnlyBposMarkdown(answer: string) {
  return (
    !hasUnrenderableBlock(replyParser.parse(answer)) &&
    !/^\s*xychart(?:-beta)?\b/m.test(answer)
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
