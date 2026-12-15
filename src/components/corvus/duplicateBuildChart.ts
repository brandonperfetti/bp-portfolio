import type { Code, Parent, Root, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { defaultRemarkPlugins, type StreamdownProps } from 'streamdown'
import { unified, type Plugin } from 'unified'

import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/** The weekly rows behind a native Build activity figure. */
export type ShippingRows = ReturnType<typeof projectWeeklyShipping>['rows']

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
// (`/^\s*xychart(-beta)?/`, 11.17.0) is, so `XYCHART-BETA` is no chart at all:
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
 */
function parseStatements(body: string): Statement[] | undefined {
  if (body.includes('%%{') || /\r(?!\n)/.test(body)) return undefined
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
 *   Mermaid detects it, optionally `vertical`, and the rest are one `title`, one `x-axis`, at most one
 *   `y-axis` and one or two `bar` or `line` series of plain counts, besides
 *   blank lines and bare `%%` lines; a `%%` comment with any text, a `%%{`
 *   directive or a lone carriage return anywhere keeps the chart;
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
 *   for bars and lines alike, and there are at least two weeks.
 *
 * Labels are compared after folding case and runs of whitespace. Anything
 * unrecognized, extra or conflicting keeps the chart visible: the rule is to
 * hide only what Mermaid would draw as the same chart as the figure.
 */
export function isDuplicateBuildChart(node: Code, rows: ShippingRows): boolean {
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

  // With no range set, Mermaid's y-axis runs from the least to the greatest
  // count across every series, lines and bars alike (`setYAxisRangeFromPlotData`,
  // 11.17.0). The native figure's runs from 0 (Recharts' default domain,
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
// button (#614 re-review 2). It carries no mark: what the plugin hid is
// recorded in the reply's {@link HiddenBuildCharts}, which model HTML cannot
// reach (#614 re-review 6).
const HIDDEN_COPY = 'hiddenBuildChartCopy'

function hiddenCopy(): RootContent {
  return {
    type: HIDDEN_COPY,
    data: { hName: 'pre', hChildren: [] },
  } as unknown as RootContent
}

/** A code block's text with every whitespace character removed. */
function squash(text: string) {
  return text.replace(/\s+/g, '')
}

/**
 * What the plugin hid in one reply: the text of each copy it removed, with
 * whitespace removed (#614 re-review 6).
 *
 * @remarks Owned by the reply and written only by
 * {@link remarkHideDuplicateBuildChart}, never read from the rendered
 * Markdown, so a reply cannot claim a copy was hidden. Whitespace is removed
 * because a rendered code block's text has no line breaks.
 *
 * `id` is unique per record. Streamdown 2.5.0 caches one unified processor
 * per plugin list, keyed by each plugin's name and its first option as JSON;
 * a `Set` serializes as `{}`, so without the id two replies on the same
 * snapshot would share one processor, and one record.
 */
export type HiddenBuildCharts = {
  readonly id: string
  readonly texts: Set<string>
}

let hiddenBuildChartsCount = 0

/** A new, empty record of what the plugin hid in one reply. */
export function hiddenBuildCharts(): HiddenBuildCharts {
  hiddenBuildChartsCount += 1
  return { id: `build-reply-${hiddenBuildChartsCount}`, texts: new Set() }
}

/** A code block as the reader saw it: its language and its text. */
export type RenderedCodeBlock = { language?: string; text: string }

/**
 * Whether a code block that left the page with focus inside it was a copy
 * the plugin hid, so focus should go to the native figure (#614 re-review 6).
 *
 * @remarks Each check is conservative: a block that cannot be shown to be a
 * hidden copy keeps focus where it fell, as on `develop`.
 *
 * - The block was Mermaid.
 * - Its text, which may be a copy still streaming, begins a text the plugin
 *   hid in this reply.
 * - No Mermaid block still on the page has a text that begins with it. A
 *   block that stayed visible and only remounted, which Streamdown does to
 *   every code block when a footnote regroups the reply, renders again with
 *   the same or a longer text, so it always fails this check. That includes
 *   a block of identical text, in model HTML or under another info string,
 *   which the plugin kept.
 */
export function wasHiddenBuildChartCopy(
  lost: RenderedCodeBlock,
  hidden: HiddenBuildCharts,
  onPage: readonly RenderedCodeBlock[],
): boolean {
  const isMermaid = (block: RenderedCodeBlock) =>
    block.language?.toLowerCase() === 'mermaid'
  if (!isMermaid(lost)) return false
  const text = squash(lost.text)
  if (
    onPage.some(
      (block) => isMermaid(block) && squash(block.text).startsWith(text),
    )
  )
    return false
  return [...hidden.texts].some((hiddenText) => hiddenText.startsWith(text))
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
  rows: ShippingRows,
  onHide?: (node: Code) => void,
): Set<Parent> {
  const touched = new Set<Parent>()
  const visit = (parent: Parent): boolean => {
    let removed = false
    for (let index = parent.children.length - 1; index >= 0; index--) {
      const child = parent.children[index]
      if (child.type === 'code' && isDuplicateBuildChart(child, rows)) {
        parent.children.splice(index, 1, hiddenCopy())
        onHide?.(child)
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
 *
 * Given a reply's {@link HiddenBuildCharts} as `hidden`, it records the text
 * of each copy it hides there, for the focus handoff.
 */
export const remarkHideDuplicateBuildChart: Plugin<
  [{ rows: ShippingRows; hidden?: HiddenBuildCharts }],
  Root
> =
  ({ rows, hidden }) =>
  (tree) => {
    const touched = hideDuplicateBuildChart(tree, rows, (node) =>
      hidden?.texts.add(squash(node.value)),
    )
    for (const container of touched) delete container.position
  }

// One plugin list per Build snapshot, and per reply record when one is given:
// `Streamdown` re-renders every block when the list's identity changes, so a
// fresh array per render would rebuild the reply on every streamed token.
type RemarkPlugins = NonNullable<StreamdownProps['remarkPlugins']>
const pluginsByRows = new WeakMap<ShippingRows, RemarkPlugins>()
const pluginsByRecord = new WeakMap<
  HiddenBuildCharts,
  WeakMap<ShippingRows, RemarkPlugins>
>()

/**
 * The `remarkPlugins` for a reply shown beside a native Build figure (#610).
 *
 * @remarks Passing `remarkPlugins` replaces Streamdown's defaults, so they
 * lead the list; the last plugin drops a Mermaid copy of the same chart and,
 * given the reply's `hidden` record, notes what it dropped there.
 */
export function remarkPluginsForBuildReply(
  rows: ShippingRows,
  hidden?: HiddenBuildCharts,
) {
  let byRows = pluginsByRows
  if (hidden) {
    let forRecord = pluginsByRecord.get(hidden)
    if (!forRecord) pluginsByRecord.set(hidden, (forRecord = new WeakMap()))
    byRows = forRecord
  }
  let plugins = byRows.get(rows)
  if (!plugins) {
    plugins = [
      ...Object.values(defaultRemarkPlugins),
      // One option object: Streamdown keys its processor cache on the first.
      [remarkHideDuplicateBuildChart, { rows, hidden }],
    ]
    byRows.set(rows, plugins)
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
 */
export function onlyDuplicateBuildChart(
  text: string,
  rows: ShippingRows,
): boolean {
  const tree = replyParser.parse(text)
  const touched = hideDuplicateBuildChart(tree, rows)
  const hasContent = (node: Root | RootContent): boolean =>
    !RENDERS_NOTHING.has(node.type) &&
    (!CONTAINERS.has(node.type) ||
      !touched.has(node as Parent) ||
      (node as Parent).children.some(hasContent))
  return touched.size > 0 && !hasContent(tree)
}

// Whether each finished reply holds only copies, per Build snapshot. A reply
// in the history is re-rendered with every streamed token of a later one;
// its text and snapshot have not changed, so neither has the answer, and it
// is parsed once (#614 re-review 2).
const onlyCopiesByRows = new WeakMap<ShippingRows, Map<string, boolean>>()

function settledReplyIsOnlyCopies(text: string, rows: ShippingRows) {
  let byText = onlyCopiesByRows.get(rows)
  if (!byText) onlyCopiesByRows.set(rows, (byText = new Map()))
  let only = byText.get(text)
  if (only === undefined) {
    only = onlyDuplicateBuildChart(text, rows)
    byText.set(text, only)
  }
  return only
}

// Passed as the reply's `Streamdown` `className` once the plugins apply. It
// styles nothing; it exists because Streamdown's top-level `memo` compares
// `className` but not `remarkPlugins`.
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
 * is hidden once, when it ends. `rows` is undefined when the message has no
 * native figure, and the reply then renders as written.
 *
 * Pass `className` to the `Streamdown` as well as `remarkPlugins`.
 * Streamdown's `memo` (2.5.0) compares its text, `className` and other
 * display props, but not its plugins, so when a reply ends with its text
 * unchanged only the changed `className` lets the new plugins reach its
 * blocks. Unlike a changed React `key`, it re-renders the reply in place: a
 * focused citation keeps focus and an open link confirmation stays open
 * (#614 review).
 *
 * Pass the reply's own {@link HiddenBuildCharts} as `hidden`, so the plugin
 * records what it hides there for the focus handoff. Streamdown's default
 * rehype plugins, and so its default sanitize schema, stand.
 */
export function buildReplyView(
  rawText: string,
  rows: ShippingRows | undefined,
  streaming: boolean,
  hidden?: HiddenBuildCharts,
): {
  text: string
  className?: string
  remarkPlugins?: StreamdownProps['remarkPlugins']
} {
  if (!rows) return { text: rawText }
  // A Build answer with no text yet shows only its figure.
  if (!rawText.trim()) return { text: '' }
  if (streaming) return { text: rawText }
  return {
    text: settledReplyIsOnlyCopies(rawText, rows) ? '' : rawText,
    className: SETTLED_BUILD_REPLY,
    remarkPlugins: remarkPluginsForBuildReply(rows, hidden),
  }
}
