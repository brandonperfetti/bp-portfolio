import type { Code, Parent, Root, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { defaultRemarkPlugins, type StreamdownProps } from 'streamdown'
import { unified, type Plugin } from 'unified'

import type { BuildPresentation } from '@/components/corvus/buildPresentation'
import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/** The weekly rows behind a native Build activity figure. */
export type ShippingRows = ReturnType<typeof projectWeeklyShipping>['rows']

/**
 * The native Build figure a reply is shown beside: its weekly rows, and how
 * it shows them, as a line chart, a bar chart or a table with no chart.
 */
export type BuildFigure = {
  rows: ShippingRows
  presentation: BuildPresentation
}

// A carriage return not followed by a line feed. Mermaid rejects one inside a
// statement, such as `bar [2,\r4]`, so a chart with one is never a copy.
const LONE_CR = /\r(?!\n)/

type Metric = 'mergedPullRequests' | 'publishedReleases'

// The labels a copy of the figure may carry. Each is compared after
// `normalizeLabel`, as a whole label: a label with any other word, or naming
// a metric its series does not show, keeps the chart.
const METRIC_NAMES: Record<Metric, readonly string[]> = {
  mergedPullRequests: ['merged pull requests', 'merged prs'],
  publishedReleases: ['published releases'],
}
const METRICS = Object.keys(METRIC_NAMES) as Metric[]
const ACTIVITY_NAMES = ['build activity', 'shipping activity']
const WEEK_LABELS = ['week', 'weeks', 'week start', 'week starting', 'week of']
const COUNT_LABELS = ['count', 'counts']

/** Lower case, with each run of whitespace one space and none at the ends. */
function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * The metrics a whole label names: one metric, both joined by `and`, or
 * `'activity'` for Build or Shipping activity in general. `weekly` before it
 * and `by week` or `per week` after it are allowed; any other word makes the
 * label unknown.
 */
function namedMetrics(label: string): Metric[] | 'activity' | undefined {
  const subject = normalizeLabel(label)
    .replace(/^weekly /, '')
    .replace(/ (?:by|per) week$/, '')
  if (ACTIVITY_NAMES.includes(subject)) return 'activity'
  const metricOf = (name: string) =>
    METRICS.find((metric) => METRIC_NAMES[metric].includes(name))
  const parts = subject.split(' and ').map(metricOf)
  if (parts.some((metric) => !metric)) return undefined
  const named = parts as Metric[]
  if (named.length === 1) return named
  if (named.length === 2 && named[0] !== named[1]) return named
  return undefined
}

type Statement =
  | { kind: 'chart' }
  | { kind: 'title'; label: string }
  | { kind: 'x-axis'; label?: string; categories: string[] }
  | { kind: 'y-axis'; label: string }
  | { kind: 'series'; plot: 'bar' | 'line'; values: number[] }

const LABEL = String.raw`(?:"([^"]*)"|([^\s"\[\d-][^\s"\[]*))`

// The only statements a copy is made of, each matched as a whole line. A line
// outside this set (prose an unclosed fence swallowed, such as "Line charts
// show weekly trends.", a named series, a point label, an accessibility title,
// an explicit y-axis range or `horizontal`, which swaps the axes) is not
// recognized, and keeps the chart. `vertical` is Mermaid's default, so it
// draws the same chart.
//
// The diagram keyword is compared case-sensitively. Mermaid's detector
// (`/^\s*xychart(-beta)?/`, 11.17.0 and 12.4.1) is, so `XYCHART-BETA` is no chart at all:
// Mermaid throws UnknownDiagramError and shows no figure (#614 re-review 3).
const STATEMENTS: [RegExp, (match: RegExpExecArray) => Statement][] = [
  [/^xychart(?:-beta)?(?:\s+vertical)?$/, () => ({ kind: 'chart' })],
  [
    new RegExp(String.raw`^title\s+${LABEL}$`),
    (match) => ({ kind: 'title', label: match[1] ?? match[2] }),
  ],
  [
    new RegExp(String.raw`^x-axis(?:\s+${LABEL})?\s+\[([^\]]*)\]$`),
    (match) => ({
      kind: 'x-axis',
      label: match[1] ?? match[2],
      categories: match[3]
        .split(',')
        .map((category) => category.trim().replace(/^"([^"]*)"$/, '$1')),
    }),
  ],
  // A title only. An explicit range (`a --> b`) replaces the one Mermaid
  // takes from the data, and a range that holds every count can still erase
  // bars: `y-axis 2 --> 5` draws a bar of 2 at zero height, a bound of 10^20
  // flattens every bar, and a bound of 309 digits is Infinity (#614 re-review
  // 3). Ranges are not compared for an equivalent drawing; any range keeps
  // the chart.
  [
    new RegExp(String.raw`^y-axis\s+${LABEL}$`),
    (match) => ({ kind: 'y-axis', label: match[1] ?? match[2] }),
  ],
  [
    /^(bar|line)\s+\[\s*(\d+(?:\s*,\s*\d+)*)\s*\]$/,
    (match) => ({
      kind: 'series',
      plot: match[1] as 'bar' | 'line',
      values: match[2].split(',').map(Number),
    }),
  ],
]

/**
 * Every statement of a chart body, or `undefined` if any is unrecognized.
 *
 * @remarks `%%{` opens a directive, which Mermaid reads as configuration
 * wherever it appears, even inside a comment or a label. An `init` directive
 * setting the xyChart `showDataLabel` option, for one, prints every value on
 * the chart. A body with one is never a copy (#614 re-review 2).
 *
 * A `%%` line is a comment Mermaid skips, but Corvus shows the fence as source
 * code, where a reader sees it. A comment with any text, such as "The December
 * 14 count is provisional until CI import completes.", says something the
 * figure does not, so it keeps the chart; a bare `%%` is skipped (#614
 * re-review 4).
 *
 * A line ends at `\n`; the `\r` of a CRLF ending is trimmed with the line.
 * A lone `\r` is no line ending to Mermaid, which rejects one inside a
 * statement, such as `bar [2,\r4]`, so a body with one is never a copy.
 * Streamdown's block splitter turns a lone `\r` into `\n` before the remark
 * plugin sees the chart, so `buildReplyView` and `onlyDuplicateBuildChart`
 * also read it from the reply text as written (#614 re-review 11).
 */
function parseStatements(body: string): Statement[] | undefined {
  if (body.includes('%%{') || LONE_CR.test(body)) return undefined
  const statements: Statement[] = []
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('%%')) {
      if (trimmed.slice(2).trim()) return undefined
      continue
    }
    if (!trimmed) continue
    const parsed = STATEMENTS.map(([pattern, read]) => {
      const match = pattern.exec(trimmed)
      return match && read(match)
    }).find(Boolean)
    if (!parsed) return undefined
    statements.push(parsed)
  }
  return statements
}

/**
 * The ways a chart's series may be read as metrics, one metric per series in
 * order, that both its title and its y-axis label allow.
 */
function allowedSeriesMetrics(
  title: string,
  yLabel: string | undefined,
): Metric[][] {
  const titled = namedMetrics(title)
  if (!titled) return []
  const bothOrders = [METRICS, [...METRICS].reverse()]
  // A title naming one metric allows one series of it; naming both, one
  // series each; Build activity, one series of either metric or one each.
  const candidates =
    titled === 'activity'
      ? [...METRICS.map((metric) => [metric]), ...bothOrders]
      : titled.length === 1
        ? [titled]
        : bothOrders
  if (yLabel === undefined || COUNT_LABELS.includes(normalizeLabel(yLabel)))
    return candidates
  const named = namedMetrics(yLabel)
  if (!named) return []
  if (named === 'activity') return candidates
  // A y-axis naming metrics must name exactly the series' metrics.
  return candidates.filter(
    (metrics) =>
      metrics.length === named.length &&
      metrics.every((metric) => named.includes(metric)),
  )
}

/**
 * Whether a fenced code node is a Mermaid copy of the native Build figure.
 *
 * @remarks A strict allowlist (#614 review): hiding a chart that says
 * something the figure does not hides content, while a kept copy is only a
 * repeat. A chart is a copy only when every statement is recognized and every
 * label agrees with the snapshot:
 *
 * - the fence's language is `mermaid`, compared case-insensitively, with
 *   nothing after it;
 * - the first statement is `xychart` or `xychart-beta`, in lower case as
 *   Mermaid detects it, optionally `vertical`, and the rest are one `title`,
 *   one `x-axis`, at most one `y-axis` and either one `bar` series or one or
 *   two `line` series of plain counts, never both kinds, besides blank lines
 *   and bare `%%` lines; a `%%` comment with any text, a `%%{` directive or
 *   a lone carriage return anywhere keeps the chart;
 * - the x-axis comes before the first series: Mermaid binds a series written
 *   before it to the points 1, 2, … instead of the weeks;
 * - the title names merged pull requests, published releases, both, or Build
 *   or Shipping activity, and nothing else;
 * - the x-axis label, if any, names the week, and its categories are the
 *   snapshot's week starts in order;
 * - the y-axis, if any, has a title and no range, and that title is a count
 *   or names exactly the series' metrics;
 * - each series equals the counts of the metric the title binds it to, and
 *   two series are not the same counts;
 * - the least count, across every series, is 0 and the greatest is above it,
 *   for bars and lines alike, and there are at least two weeks;
 * - the figure is a chart, not a table, and every series has its kind: `line`
 *   beside a line chart, `bar` beside a bar chart.
 *
 * Labels are compared after folding case and runs of whitespace. Anything
 * unrecognized, extra or conflicting keeps the chart visible: the rule is to
 * hide only what Mermaid would draw as the same chart as the figure.
 */
export function isDuplicateBuildChart(
  node: Code,
  { rows, presentation }: BuildFigure,
): boolean {
  // A table draws no chart, so a Mermaid chart beside it is the only drawing
  // of the data (#614 re-review 11).
  if (presentation === 'table') return false
  if (node.lang?.toLowerCase() !== 'mermaid' || node.meta) return false
  const statements = parseStatements(node.value)
  if (!statements || statements[0]?.kind !== 'chart') return false
  const of = <Kind extends Statement['kind']>(kind: Kind) =>
    statements.filter(
      (statement): statement is Extract<Statement, { kind: Kind }> =>
        statement.kind === kind,
    )
  const charts = of('chart')
  const titles = of('title')
  const xAxes = of('x-axis')
  const yAxes = of('y-axis')
  const series = of('series')
  if (
    charts.length !== 1 ||
    titles.length !== 1 ||
    xAxes.length !== 1 ||
    yAxes.length > 1 ||
    series.length < 1 ||
    series.length > 2
  )
    return false
  if (statements.indexOf(xAxes[0]) > statements.indexOf(series[0])) return false
  // Mermaid draws every bar series at the same place and width in each week,
  // one over the other (11.17.0 and 12.4.1), so a taller bar covers a shorter one: bars
  // of 2 under bars of 4 are not seen. The native figure sets each metric's
  // bar beside the other's (#614 re-review 7).
  if (series.filter((plot) => plot.plot === 'bar').length > 1) return false
  // The native figure draws one mark type at a time, every series as bars or
  // every series as lines (`BuildShippingPlot`), so a chart of bars and a
  // line, in either order, is never a copy of it (#614 re-review 9).
  if (new Set(series.map((plot) => plot.plot)).size > 1) return false
  // Bars beside the native line chart, or a line beside its bar chart, draw
  // the data another way: only the figure's own kind is a copy (#614
  // re-review 11).
  if (series[0].plot !== presentation) return false

  // With no range set, Mermaid's y-axis runs from the least to the greatest
  // count across every series, lines and bars alike (`setYAxisRangeFromPlotData`,
  // 11.17.0 and 12.4.1). The native figure's runs from 0 (Recharts' default domain,
  // `[0, 'auto']`), up to the greatest count rounded to a tick. The two draw
  // each count at the same share of the greatest only when Mermaid's range
  // also starts at 0 and ends above it. A least count above 0 sits on the
  // plot's bottom: bars of counts 2, 3 and 4 draw every week of 2 with no
  // height (#614 re-review 4), and a line of them draws every 2 at the
  // bottom, where the native figure draws it halfway up (#614 re-review 5).
  // When every count is equal, Mermaid places them all at half height, a
  // count of 0 included. One rule, for bars and lines alike.
  const counts = series.flatMap((plot) => plot.values)
  if (Math.min(...counts) !== 0 || Math.max(...counts) === 0) return false
  // A line of one week is a path of no length, which Mermaid draws with no
  // point marker, where the native figure draws a dot; the rule covers bars
  // too.
  if (rows.length < 2) return false

  // The same counts twice is not a copy of the figure, even when both
  // metrics happen to agree week for week: it shows one series as two.
  if (
    series.length === 2 &&
    series[0].values.join() === series[1].values.join()
  )
    return false

  const [xAxis] = xAxes
  if (
    (xAxis.label !== undefined &&
      !WEEK_LABELS.includes(normalizeLabel(xAxis.label))) ||
    xAxis.categories.length !== rows.length ||
    !rows.every((row, index) => row.start === xAxis.categories[index])
  )
    return false

  return allowedSeriesMetrics(titles[0].label, yAxes[0]?.label).some(
    (metrics) =>
      metrics.length === series.length &&
      metrics.every(
        (metric, index) =>
          series[index].values.length === rows.length &&
          rows.every((row, week) => row[metric] === series[index].values[week]),
      ),
  )
}

// The node a removed copy leaves in its slot. It becomes an empty `pre`,
// which Streamdown's `pre` renders as nothing. A `pre` keeps the slot because
// the renderer keys sibling elements by tag and count: deleting the copy's
// `pre` would rekey a later code block in the same quote or item from `pre-1`
// to `pre-0`, and React would remount it, dropping focus from its Copy Code
// button (#614 re-review 2). It carries no mark that model HTML could copy.
const HIDDEN_COPY = 'hiddenBuildChartCopy'

function hiddenCopy(): RootContent {
  return {
    type: HIDDEN_COPY,
    data: { hName: 'pre', hChildren: [] },
  } as unknown as RootContent
}

/**
 * Replace every Mermaid copy of the native Build figure in a parsed reply, in
 * place, with a node that renders nothing. Every other node stays exactly as
 * parsed.
 *
 * @remarks This works on the tree, never on the source text (#610). Cutting
 * lines out of the text re-parses the blocks around them: a paragraph above
 * and a `---` below become a heading, and list items gain or lose lines.
 * Replacing a node in the tree cannot change how its neighbours parsed.
 *
 * @returns The containers that held a removed copy, the root included; empty
 * when nothing was removed.
 */
export function hideDuplicateBuildChart(
  tree: Root,
  figure: BuildFigure,
): Set<Parent> {
  const touched = new Set<Parent>()
  const visit = (parent: Parent): boolean => {
    let removed = false
    for (let index = parent.children.length - 1; index >= 0; index--) {
      const child = parent.children[index]
      if (child.type === 'code' && isDuplicateBuildChart(child, figure)) {
        parent.children.splice(index, 1, hiddenCopy())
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
 *
 * The plugin also drops the source `position` of every container that held a
 * removed copy. Streamdown 2.5.0 memoizes a list, list item, quote and most
 * other elements on their `className` and source position, the only place it
 * reads a position. A list item whose copy was removed keeps both, so without
 * this it would never re-render and the copy would stay on screen when a
 * finished reply re-renders in place (#614 re-review). A position that goes
 * missing compares unequal once; later renders, also without one, compare
 * equal, so the container re-renders exactly once.
 */
export const remarkHideDuplicateBuildChart: Plugin<[BuildFigure], Root> =
  ({ rows, presentation }) =>
  (tree) => {
    const touched = hideDuplicateBuildChart(tree, { rows, presentation })
    for (const container of touched) delete container.position
  }

// One plugin list per Build snapshot and presentation: `Streamdown`
// re-renders every block when the list's identity changes, so a fresh array
// per render would rebuild the reply on every streamed token. A format
// follow-up shares its original's rows but not its presentation, so the
// presentation is part of the key.
type RemarkPlugins = NonNullable<StreamdownProps['remarkPlugins']>
const pluginsByFigure = new WeakMap<
  ShippingRows,
  Map<BuildPresentation, RemarkPlugins>
>()

/**
 * The `remarkPlugins` for a reply shown beside a native Build figure (#610).
 *
 * @remarks Passing `remarkPlugins` replaces Streamdown's defaults, so they
 * lead the list; the last plugin drops a Mermaid copy of the same chart.
 */
export function remarkPluginsForBuildReply({
  rows,
  presentation,
}: BuildFigure) {
  let byPresentation = pluginsByFigure.get(rows)
  if (!byPresentation) pluginsByFigure.set(rows, (byPresentation = new Map()))
  let plugins = byPresentation.get(presentation)
  if (!plugins) {
    plugins = [
      ...Object.values(defaultRemarkPlugins),
      [remarkHideDuplicateBuildChart, { rows, presentation }],
    ]
    byPresentation.set(presentation, plugins)
  }
  return plugins
}

const replyParser = unified().use(remarkParse).use(remarkGfm)

// Containers that show nothing once they hold nothing.
const CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem'])
// Nodes that render nothing on their own: a hidden copy, and a link or
// footnote definition. A paragraph that uses a definition is content itself.
const RENDERS_NOTHING = new Set([
  HIDDEN_COPY,
  'definition',
  'footnoteDefinition',
])

/**
 * Whether a reply holds nothing but Mermaid copies of the native Build
 * figure, so it needs no message bubble of its own.
 *
 * @remarks Parses with the same remark and GFM parser Streamdown renders with,
 * so it agrees with what the reader would see. At least one copy must have
 * been removed, and only a quote or list that the removal left empty counts
 * as nothing: a reply of `1.`, or an empty item beside the copy, was empty
 * before any removal and keeps its bubble (#614 review).
 *
 * A lone `\r` anywhere in the text keeps every chart, as `buildReplyView`
 * does for the rendered reply.
 */
export function onlyDuplicateBuildChart(
  text: string,
  figure: BuildFigure,
): boolean {
  if (LONE_CR.test(text)) return false
  const tree = replyParser.parse(text)
  const touched = hideDuplicateBuildChart(tree, figure)
  const hasContent = (node: Root | RootContent): boolean =>
    !RENDERS_NOTHING.has(node.type) &&
    (!CONTAINERS.has(node.type) ||
      !touched.has(node as Parent) ||
      (node as Parent).children.some(hasContent))
  return touched.size > 0 && !hasContent(tree)
}

// Whether each finished reply holds only copies, per Build snapshot and
// presentation. A reply in the history is re-rendered with every streamed
// token of a later one; its text, snapshot and presentation have not
// changed, so neither has the answer, and it is parsed once (#614 re-review
// 2). A format follow-up shares its original's rows, so the same text beside
// a different presentation is decided again (#614 re-review 11).
const onlyCopiesByFigure = new WeakMap<ShippingRows, Map<string, boolean>>()

function settledReplyIsOnlyCopies(text: string, figure: BuildFigure) {
  let byText = onlyCopiesByFigure.get(figure.rows)
  if (!byText) onlyCopiesByFigure.set(figure.rows, (byText = new Map()))
  const key = figure.presentation + '\n' + text
  let only = byText.get(key)
  if (only === undefined) {
    only = onlyDuplicateBuildChart(text, figure)
    byText.set(key, only)
  }
  return only
}

// Passed as the reply's `Streamdown` `className` once the plugins apply,
// with the presentation after it. It styles nothing; it exists because
// Streamdown's top-level `memo` compares `className` but not
// `remarkPlugins`, and the plugins differ per presentation.
const SETTLED_BUILD_REPLY = 'corvus-build-reply-settled'

/**
 * How a reply renders beside a native Build figure (#610): the text for its
 * bubble, and the `remarkPlugins` and `className` for its `Streamdown`.
 *
 * @remarks Both removal paths wait until the reply has finished streaming.
 * While it streams, a fence may still be open, and Streamdown closes an open
 * fence before parsing, so a growing chart matched, failed on a half-written
 * `line [` and matched again: the chart, and a chart-only bubble, flickered in
 * and out (#614 review). A copy therefore shows while the reply streams and
 * is hidden once, when it ends. `figure` is undefined when the message has
 * no native figure, and the reply then renders as written.
 *
 * Two cases render as written beside a figure too. A table draws no chart,
 * so nothing beside it is a copy. A reply with a lone `\r` anywhere keeps
 * every chart: Mermaid rejects one inside a statement, and Streamdown's block
 * splitter turns it into `\n` before the remark plugin sees the chart, so the
 * rule is read here, from the text as written (#614 re-review 11).
 *
 * Pass `className` to the `Streamdown` as well as `remarkPlugins`.
 * Streamdown's `memo` (2.5.0) compares its text, `className` and other
 * display props, but not its plugins, so when a reply ends with its text
 * unchanged only the changed `className` lets the new plugins reach its
 * blocks. Unlike a changed React `key`, it re-renders the reply in place: a
 * focused citation keeps focus and an open link confirmation stays open
 * (#614 review).
 *
 * The rehype plugins are not this view's: `CorvusChat` passes every reply
 * the same module-scope `CORVUS_REHYPE_PLUGINS` (Streamdown's defaults
 * without harden, #626), so Streamdown's default sanitize schema stands here
 * too.
 *
 * Nothing here moves focus. When a copy is hidden while one of its controls,
 * such as its Copy Code button, has focus, `useReplyFocusRescue` in
 * `CorvusChat` moves focus to the figure (#617).
 */
export function buildReplyView(
  rawText: string,
  figure: BuildFigure | undefined,
  streaming: boolean,
): {
  text: string
  className?: string
  remarkPlugins?: StreamdownProps['remarkPlugins']
} {
  if (!figure) return { text: rawText }
  // A Build answer with no text yet shows only its figure.
  if (!rawText.trim()) return { text: '' }
  if (streaming) return { text: rawText }
  if (figure.presentation === 'table' || LONE_CR.test(rawText))
    return { text: rawText }
  return {
    text: settledReplyIsOnlyCopies(rawText, figure) ? '' : rawText,
    className: `${SETTLED_BUILD_REPLY} ${SETTLED_BUILD_REPLY}-${figure.presentation}`,
    remarkPlugins: remarkPluginsForBuildReply(figure),
  }
}
