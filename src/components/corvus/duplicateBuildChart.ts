import type { Code, Parent, Root } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { defaultRemarkPlugins, type StreamdownProps } from 'streamdown'
import { unified, type Plugin } from 'unified'

import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/** The weekly rows behind a native Build activity figure. */
export type ShippingRows = ReturnType<typeof projectWeeklyShipping>['rows']

const BUILD_CHART_TITLE =
  /\b(?:merged (?:pull requests|prs)|published releases|(?:build|shipping) activity)\b/i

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

function matchesBuildSnapshot(block: string[], rows: ShippingRows): boolean {
  const axes = block.filter((line) => /^\s*x-axis\b/.test(line))
  const labels = /^\s*x-axis(?:\s+"[^"]*")?\s+\[([^\]]+)\]\s*$/
    .exec(axes[0] ?? '')?.[1]
    ?.split(',')
  if (axes.length !== 1 || !labels || labels.length !== rows.length)
    return false

  const dates = labels.map((label) => label.trim().replace(/^"([^"]*)"$/, '$1'))
  if (!rows.every((row, index) => row.start === dates[index])) return false

  const plots = block.filter((line) => /^\s*(?:bar|line)\b/.test(line))
  const metrics = ['mergedPullRequests', 'publishedReleases'] as const
  return (
    plots.length > 0 &&
    plots.length <= metrics.length &&
    plots.every((plot) => {
      const values = /^\s*(?:bar|line)\s+\[(\s*\d+(?:\s*,\s*\d+)*\s*)\]\s*$/
        .exec(plot)?.[1]
        ?.split(',')
        .map(Number)
      return (
        values?.length === rows.length &&
        metrics.some((metric) =>
          rows.every((row, index) => row[metric] === values[index]),
        )
      )
    })
  )
}

/**
 * Whether a fenced code node is a Mermaid copy of the native Build figure:
 * an XY chart with a Build title whose week starts and counts match `rows`.
 *
 * @remarks The match rules are the ones the raw-text removal used in the
 * v2026.12.14 release cut (#585), read from the parsed node instead of from
 * lines. The parser has already stripped quote markers and list indentation,
 * so a chart matches the same way wherever it sits.
 */
export function isDuplicateBuildChart(node: Code, rows: ShippingRows): boolean {
  if (node.lang?.toLowerCase() !== 'mermaid' || node.meta) return false
  const block = node.value.split('\n')
  const statements = block.filter((line) => {
    const trimmed = line.trim()
    return trimmed && !trimmed.startsWith('%%')
  })
  return (
    /^\s*xychart(?:-beta)?(?:\s|$)/i.test(statements[0] ?? '') &&
    statements.every((line) =>
      XYCHART_STATEMENTS.some((statement) => statement.test(line)),
    ) &&
    statements.some(
      (line) => /^\s*title\s+/.test(line) && BUILD_CHART_TITLE.test(line),
    ) &&
    matchesBuildSnapshot(block, rows)
  )
}

/**
 * Drop every Mermaid copy of the native Build figure from a parsed reply, in
 * place. Every other node stays exactly as parsed.
 *
 * @remarks This works on the tree, never on the source text (#610). Cutting
 * lines out of the text re-parses the blocks around them: a paragraph above
 * and a `---` below become a heading, and list items gain or lose lines.
 * Removing a node from the tree cannot change how its neighbours parsed.
 */
export function hideDuplicateBuildChart(tree: Root, rows: ShippingRows): void {
  const visit = (parent: Parent) => {
    for (let index = parent.children.length - 1; index >= 0; index--) {
      const child = parent.children[index]
      if (child.type === 'code' && isDuplicateBuildChart(child, rows))
        parent.children.splice(index, 1)
      else if ('children' in child) visit(child)
    }
  }
  visit(tree)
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

// Containers that show nothing once they hold nothing. Any other node, a
// leaf included, counts as content.
const CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem'])

function hasContent(node: Root | Root['children'][number]): boolean {
  return (
    !CONTAINERS.has(node.type) ||
    ('children' in node && node.children.some(hasContent))
  )
}

/**
 * Whether a reply holds nothing but Mermaid copies of the native Build
 * figure, so it needs no message bubble of its own.
 *
 * @remarks Parses with the same remark and GFM parser Streamdown renders with,
 * so it agrees with what the reader would see. A quote or list left holding
 * nothing counts as nothing; one that holds any other node keeps the bubble.
 */
export function onlyDuplicateBuildChart(
  text: string,
  rows: ShippingRows,
): boolean {
  const tree = replyParser.parse(text)
  hideDuplicateBuildChart(tree, rows)
  return !hasContent(tree)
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
