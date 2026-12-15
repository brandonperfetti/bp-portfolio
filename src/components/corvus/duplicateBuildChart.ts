import type { Code, Parent, Root } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { defaultRemarkPlugins, type StreamdownProps } from 'streamdown'
import { unified, type Plugin } from 'unified'

import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/** The weekly rows behind a native Build activity figure. */
export type ShippingRows = ReturnType<typeof projectWeeklyShipping>['rows']

// What a Build chart title names. A title that names one metric binds the
// chart's one series to it; a title naming both, or Build activity in general,
// binds each series to a metric of its own.
const METRIC_TITLES = {
  mergedPullRequests: /\bmerged (?:pull requests|prs)\b/i,
  publishedReleases: /\bpublished releases\b/i,
} as const
const BUILD_ACTIVITY_TITLE = /\b(?:build|shipping) activity\b/i

type Metric = keyof typeof METRIC_TITLES
const METRICS = Object.keys(METRIC_TITLES) as Metric[]

// The complete statements a Build chart copy is made of, each matched as a
// whole line. A body line outside this set (prose an unclosed fence swallowed,
// such as "Line charts show weekly trends.", or a series we do not draw) keeps
// the chart: a kept duplicate is harmless, hidden content is not.
const XYCHART_STATEMENTS = [
  /^\s*xychart(?:-beta)?(?:\s+(?:horizontal|vertical))?\s*$/i,
  /^\s*title\s+(?:"[^"]*"|[^\s"]+)\s*$/,
  /^\s*x-axis(?:\s+"[^"]*")?\s+\[[^\]]+\]\s*$/,
  /^\s*y-axis(?:\s+"[^"]*")?(?:\s+-?\d+(?:\.\d+)?\s*-->\s*-?\d+(?:\.\d+)?)?\s*$/,
  /^\s*(?:bar|line)\s+\[\s*\d+(?:\s*,\s*\d+)*\s*\]\s*$/,
]

/**
 * The metrics a chart's series must show, one series each, read from its
 * only title; `undefined` when the title is missing, repeated or not Build's.
 */
function titledMetrics(statements: string[]): Metric[][] | undefined {
  const titles = statements.filter((line) => /^\s*title\s+/.test(line))
  if (titles.length !== 1) return undefined
  const title = titles[0].replace(/^\s*title\s+/, '')
  const named = METRICS.filter((metric) => METRIC_TITLES[metric].test(title))
  // One named metric: exactly one series, and it is that metric.
  if (named.length === 1) return [named]
  // Both named: one series each, in either order.
  if (named.length === 2) return [METRICS, [...METRICS].reverse()]
  // "Build activity": one series of either metric, or one series each.
  if (BUILD_ACTIVITY_TITLE.test(title))
    return [
      ...METRICS.map((metric) => [metric]),
      METRICS,
      [...METRICS].reverse(),
    ]
  return undefined
}

function matchesBuildSnapshot(
  block: string[],
  rows: ShippingRows,
  allowed: Metric[][],
): boolean {
  const axes = block.filter((line) => /^\s*x-axis\b/.test(line))
  const labels = /^\s*x-axis(?:\s+"[^"]*")?\s+\[([^\]]+)\]\s*$/
    .exec(axes[0] ?? '')?.[1]
    ?.split(',')
  if (axes.length !== 1 || !labels || labels.length !== rows.length)
    return false

  const dates = labels.map((label) => label.trim().replace(/^"([^"]*)"$/, '$1'))
  if (!rows.every((row, index) => row.start === dates[index])) return false

  const series = block
    .filter((line) => /^\s*(?:bar|line)\b/.test(line))
    .map((plot) =>
      /^\s*(?:bar|line)\s+\[(\s*\d+(?:\s*,\s*\d+)*\s*)\]\s*$/
        .exec(plot)?.[1]
        ?.split(',')
        .map(Number),
    )
  // Each series is bound to the metric its title gave it, by position; one
  // assignment must fit every series.
  return allowed.some(
    (metrics) =>
      metrics.length === series.length &&
      metrics.every((metric, index) => {
        const values = series[index]
        return (
          values?.length === rows.length &&
          rows.every((row, week) => row[metric] === values[week])
        )
      }),
  )
}

/**
 * Whether a fenced code node is a Mermaid copy of the native Build figure:
 * an XY chart with one Build title whose week starts match `rows` and whose
 * series each match the metric that title names.
 *
 * @remarks Built on the match rules the raw-text removal used in the
 * v2026.12.14 release cut (#585), read from the parsed node instead of from
 * lines; the parser has already stripped quote markers and list indentation,
 * so a chart matches the same way wherever it sits. They are narrower: a
 * title naming merged pull requests or published releases binds the chart's
 * one series to that metric, a title naming both or "Build activity" binds
 * each series to a metric of its own, and a second title keeps the chart. An
 * ambiguous chart stays visible, because hiding a chart that says something
 * the figure does not would hide content (#614 review).
 */
export function isDuplicateBuildChart(node: Code, rows: ShippingRows): boolean {
  if (node.lang?.toLowerCase() !== 'mermaid' || node.meta) return false
  const block = node.value.split('\n')
  const statements = block.filter((line) => {
    const trimmed = line.trim()
    return trimmed && !trimmed.startsWith('%%')
  })
  if (
    !/^\s*xychart(?:-beta)?(?:\s|$)/i.test(statements[0] ?? '') ||
    !statements.every((line) =>
      XYCHART_STATEMENTS.some((statement) => statement.test(line)),
    )
  )
    return false
  const allowed = titledMetrics(statements)
  return !!allowed && matchesBuildSnapshot(block, rows, allowed)
}

/**
 * Drop every Mermaid copy of the native Build figure from a parsed reply, in
 * place. Every other node stays exactly as parsed.
 *
 * @remarks This works on the tree, never on the source text (#610). Cutting
 * lines out of the text re-parses the blocks around them: a paragraph above
 * and a `---` below become a heading, and list items gain or lose lines.
 * Removing a node from the tree cannot change how its neighbours parsed.
 *
 * @returns The containers that held a removed copy, the root included; empty
 * when nothing was removed.
 */
export function hideDuplicateBuildChart(
  tree: Root,
  rows: ShippingRows,
): Set<Parent> {
  const touched = new Set<Parent>()
  const visit = (parent: Parent): boolean => {
    let removed = false
    for (let index = parent.children.length - 1; index >= 0; index--) {
      const child = parent.children[index]
      if (child.type === 'code' && isDuplicateBuildChart(child, rows)) {
        parent.children.splice(index, 1)
        removed = true
      } else if ('children' in child && visit(child)) removed = true
    }
    if (removed) touched.add(parent)
    return removed
  }
  visit(tree)
  return touched
}

/**
 * Remark plugin for Streamdown: hides a Mermaid copy of the native Build
 * figure rendered beside the reply.
 *
 * @remarks Streamdown parses each top-level block on its own; the plugin runs
 * on each block's tree, so a chart inside a quote or list item is found there.
 */
export const remarkHideDuplicateBuildChart: Plugin<[ShippingRows], Root> =
  (rows) => (tree) => {
    hideDuplicateBuildChart(tree, rows)
  }

// One plugin list per Build snapshot: `Streamdown` re-renders every block when
// the list's identity changes, so a fresh array per render would rebuild the
// reply on every streamed token.
const pluginsByRows = new WeakMap<
  ShippingRows,
  NonNullable<StreamdownProps['remarkPlugins']>
>()

/**
 * The `remarkPlugins` for a reply shown beside a native Build figure (#610).
 *
 * @remarks Passing `remarkPlugins` replaces Streamdown's defaults, so they
 * lead the list; the last plugin drops a Mermaid copy of the same chart.
 */
export function remarkPluginsForBuildReply(rows: ShippingRows) {
  let plugins = pluginsByRows.get(rows)
  if (!plugins) {
    plugins = [
      ...Object.values(defaultRemarkPlugins),
      [remarkHideDuplicateBuildChart, rows],
    ]
    pluginsByRows.set(rows, plugins)
  }
  return plugins
}

const replyParser = unified().use(remarkParse).use(remarkGfm)

// Containers that show nothing once they hold nothing.
const CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem'])

/**
 * Whether a reply holds nothing but Mermaid copies of the native Build
 * figure, so it needs no message bubble of its own.
 *
 * @remarks Parses with the same remark and GFM parser Streamdown renders with,
 * so it agrees with what the reader would see. At least one copy must have
 * been removed, and only a quote or list that the removal left empty counts
 * as nothing: a reply of `1.`, or an empty item beside the copy, was empty
 * before any removal and keeps its bubble (#614 review).
 */
export function onlyDuplicateBuildChart(
  text: string,
  rows: ShippingRows,
): boolean {
  const tree = replyParser.parse(text)
  const touched = hideDuplicateBuildChart(tree, rows)
  // A link reference definition renders nothing: beside a removed copy it
  // leaves nothing to show. A paragraph that uses it is content of its own.
  const hasContent = (node: Root | Root['children'][number]): boolean =>
    node.type !== 'definition' &&
    (!CONTAINERS.has(node.type) ||
      !touched.has(node as Parent) ||
      (node as Parent).children.some(hasContent))
  return touched.size > 0 && !hasContent(tree)
}

/**
 * How a reply renders beside a native Build figure (#610): the text for its
 * bubble, and the `remarkPlugins` for its `Streamdown`.
 *
 * @remarks Both removal paths wait until the reply has finished streaming.
 * While it streams, a fence may still be open, and Streamdown closes an open
 * fence before parsing, so a growing chart matched, failed on a half-written
 * `line [` and matched again: the chart, and a chart-only bubble, flickered in
 * and out (#614 review). A copy therefore shows while the reply streams and
 * is hidden once, when it ends. `rows` is undefined when the message has no
 * native figure, and the reply then renders as written.
 *
 * Pass `key` to the `Streamdown` as well as `remarkPlugins`: Streamdown's
 * memo compares its text but not its plugins, so when the reply ends with
 * its text unchanged, only a new key makes the plugins apply.
 */
export function buildReplyView(
  rawText: string,
  rows: ShippingRows | undefined,
  streaming: boolean,
): {
  text: string
  key: 'reply' | 'build-reply'
  remarkPlugins?: StreamdownProps['remarkPlugins']
} {
  if (!rows) return { text: rawText, key: 'reply' }
  // A Build answer with no text yet shows only its figure.
  if (!rawText.trim()) return { text: '', key: 'reply' }
  if (streaming) return { text: rawText, key: 'reply' }
  return {
    text: onlyDuplicateBuildChart(rawText, rows) ? '' : rawText,
    key: 'build-reply',
    remarkPlugins: remarkPluginsForBuildReply(rows),
  }
}
