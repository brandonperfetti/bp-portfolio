import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { render } from '@testing-library/react'
import type { Code } from 'mdast'
import {
  cloneElement,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react'
import { Bar, ComposedChart, Line, XAxis, YAxis } from 'recharts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import BuildShippingPlot from '@/components/corvus/BuildShippingPlot'
import {
  isDuplicateBuildChart,
  type ShippingRows,
} from '@/components/corvus/duplicateBuildChart'
import { activityResponse } from '@/lib/ai/build/contract'
import okActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.ok.json'
import { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/**
 * #614 re-review 2 — a chart is hidden only when Mermaid would draw it as the
 * figure's data.
 *
 * @remarks This suite checks Mermaid's reading of the chart, not the page:
 * `duplicateBuildChart.test.tsx` renders replies through Streamdown, where a
 * chart is a code block and Mermaid never runs. Here each case is read twice:
 * by the matcher, and by the Mermaid that Streamdown renders with (its own
 * dependency, 11.17.0 when written), through Mermaid's own detector,
 * preprocessing, parser and chart database. A case the matcher hides must
 * parse, in Mermaid, to no configuration, a vertical chart, the snapshot's
 * weeks as the x-axis, the y-axis range Mermaid takes from the data, and
 * series that each plot one metric's counts against those weeks. Each case
 * kept for a drawing reason must fail that check in Mermaid too, so the
 * reason is measured, not assumed. A few cases are kept although Mermaid
 * would draw the same chart: the matcher is an allowlist, and keeping a copy
 * is harmless. The y-axis range tests render the SVG, and the last compares
 * each mark's place in it with the real native figure's (#614 re-review 5).
 */

// jsdom lays nothing out, so Recharts' `ResponsiveContainer` measures 0 and
// draws nothing. The native plot is drawn here at a fixed size instead.
vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactNode }) =>
    isValidElement(children)
      ? cloneElement(
          children as ReactElement<{ width: number; height: number }>,
          {
            width: 700,
            height: 220,
          },
        )
      : null,
}))

type Mermaid = {
  initialize(config: object): void
  parse(text: string): Promise<{ config?: object } | false>
  render(id: string, text: string): Promise<{ svg: string }>
  mermaidAPI: {
    reset(): void
    getDiagramFromText(text: string): Promise<{ type: string; db: ChartDb }>
  }
}
type ChartDb = {
  getChartConfig(): { chartOrientation: string }
  getXYChartData(): {
    xAxis: { type: string; categories?: string[] }
    yAxis: { type: string; min: number; max: number }
    plots: {
      type: string
      title: string
      data: [string, number][]
      pointLabels?: string[]
    }[]
  }
}

let mermaid: Mermaid

beforeAll(async () => {
  // The Mermaid Streamdown itself resolves, not a second copy.
  const streamdown = realpathSync(path.resolve('node_modules/streamdown'))
  const entry = createRequire(path.join(streamdown, 'package.json')).resolve(
    'mermaid',
  )
  mermaid = (await import(pathToFileURL(entry).href)).default
  mermaid.initialize({ startOnLoad: false })
})

/**
 * What Mermaid draws from a chart body, read from its own chart database, or
 * `undefined` when Mermaid rejects it and draws nothing.
 */
async function drawn(body: string) {
  // A directive or front matter changes the global config; start clean.
  mermaid.mermaidAPI.reset()
  const parsed = await mermaid.parse(body).catch(() => undefined)
  if (parsed === undefined) return undefined
  const config = parsed ? (parsed.config ?? {}) : {}
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(body)
  const result = {
    type: diagram.type,
    config,
    orientation: diagram.db.getChartConfig().chartOrientation,
    data: structuredClone(diagram.db.getXYChartData()),
  }
  mermaid.mermaidAPI.reset()
  return result
}

/** Whether Mermaid's reading of a chart plots the figure's data, unchanged. */
function drawsTheFigure(
  chart: Awaited<ReturnType<typeof drawn>>,
  chartRows: ShippingRows,
) {
  if (!chart) return false
  const { xAxis, yAxis, plots } = chart.data
  const weeks = chartRows.map((row) => row.start)
  const metricCounts = (['mergedPullRequests', 'publishedReleases'] as const)
    .map((metric) => chartRows.map((row) => row[metric]))
    .map((counts) => JSON.stringify(counts))
  const values = plots.flatMap((plot) => plot.data.map(([, value]) => value))
  return (
    chart.type === 'xychart' &&
    Object.keys(chart.config).length === 0 &&
    chart.orientation === 'vertical' &&
    xAxis.type === 'band' &&
    JSON.stringify(xAxis.categories) === JSON.stringify(weeks) &&
    // The range Mermaid takes from the data. Any other scale, even one that
    // holds every count, changes the bars' heights.
    yAxis.min === Math.min(...values) &&
    yAxis.max === Math.max(...values) &&
    // The native figure's y-axis starts at 0. Mermaid's starts at the least
    // count, and places every count at half height when all are equal, so
    // bars and lines alike draw their counts only on a range from 0 to above
    // it (#614 re-review 5).
    yAxis.min === 0 &&
    yAxis.max > 0 &&
    // One week draws a line as a path of no length, with no mark.
    weeks.length >= 2 &&
    plots.length >= 1 &&
    plots.length <= 2 &&
    // Mermaid draws every bar series in the same place in each week, one over
    // the other, where the native figure sets them side by side (#614
    // re-review 7).
    plots.filter((plot) => plot.type === 'bar').length <= 1 &&
    // Mermaid paints its plots in statement order, so a bar after a line
    // covers it; the native figure's Recharts paints every line over every
    // bar (#614 re-review 8).
    plots.every(
      (plot, index) =>
        plot.type !== 'bar' ||
        plots.slice(0, index).every((earlier) => earlier.type === 'bar'),
    ) &&
    plots.every(
      (plot) =>
        plot.title === '' &&
        plot.pointLabels === undefined &&
        JSON.stringify(plot.data.map(([week]) => week)) ===
          JSON.stringify(weeks) &&
        metricCounts.includes(
          JSON.stringify(plot.data.map(([, value]) => value)),
        ),
    )
  )
}

const input = activityResponse.parse(okActivity)
if (input.status !== 'ok') throw new Error('Expected parsed activity')
// Both series, which differ in most weeks.
const okChart = projectWeeklyShipping(input)
const rows = okChart.rows

const merged = rows.map((row) => row.mergedPullRequests ?? 0)
const releases = rows.map((row) => row.publishedReleases ?? 0)
const top = Math.max(...merged, ...releases)
const weeks =
  'x-axis "Week" [' + rows.map((r) => `"${r.start}"`).join(', ') + ']'
const line = (counts: number[], kind = 'line') =>
  `${kind} [${counts.join(', ')}]`

/** A canonical copy with `edit` applied to its statements. */
function chart(edit: (lines: string[]) => string[] = (lines) => lines) {
  return edit([
    'xychart-beta',
    'title "Build activity by week"',
    weeks,
    'y-axis "Count"',
    line(merged),
    line(releases),
  ]).join('\n')
}

const DIRECTIVE = '%%{init: {"xyChart": {"showDataLabel": true}}}%%'

type Case = {
  body: string
  /** Whether the matcher hides it. */
  hidden: boolean
  /** Whether Mermaid draws the figure's data from it. */
  drawsTheFigure: boolean
}

// Every statement and ordering rule in Mermaid 11.17.0's xychart grammar
// (`xychart.jison`) and chart database (`xychartDb.ts`) that changes what is
// drawn, beside the forms that do not.
const CASES: Record<string, Case> = {
  'the canonical copy': { body: chart(), hidden: true, drawsTheFigure: true },
  '`xychart` with an explicit `vertical`': {
    body: chart(([, ...rest]) => ['xychart vertical', ...rest]),
    hidden: true,
    drawsTheFigure: true,
  },
  'a bare `%%` line': {
    body: chart((lines) => [lines[0], '%%', ...lines.slice(1)]),
    hidden: true,
    drawsTheFigure: true,
  },
  // Mermaid skips the comment, but Corvus shows the fence as source code,
  // where the reader sees it (#614 re-review 4).
  'a `%%` comment, which the code block shows': {
    body: chart((lines) => [
      lines[0],
      '%% The December 14 count is provisional until CI import completes.',
      ...lines.slice(1),
    ]),
    hidden: false,
    drawsTheFigure: true,
  },
  'CRLF line endings': {
    body: chart().replaceAll('\n', '\r\n'),
    hidden: true,
    drawsTheFigure: true,
  },
  'a lone carriage return inside the counts (#614 re-review 4)': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      `line [${merged[0]},\r${merged.slice(1).join(', ')}]`,
      line(releases),
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  'bars of one series beside a line of the other': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      line(merged, 'bar'),
      line(releases),
    ]),
    hidden: true,
    drawsTheFigure: true,
  },
  // Codex's case (#614 re-review 8): Mermaid paints the bars after the line,
  // over it.
  'a line of one series before bars of the other': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      line(releases),
      line(merged, 'bar'),
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  'two bar series, which Mermaid draws one over the other': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      line(merged, 'bar'),
      line(releases, 'bar'),
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  'the diagram keyword in capitals, which Mermaid does not detect': {
    body: chart(([, ...rest]) => ['XYCHART-BETA', ...rest]),
    hidden: false,
    drawsTheFigure: false,
  },
  'the title and y-axis after the series': {
    body: chart(([chartLine, title, xAxis, yAxis, ...series]) => [
      chartLine,
      xAxis,
      ...series,
      yAxis,
      title,
    ]),
    hidden: true,
    drawsTheFigure: true,
  },
  'a directive before the chart': {
    body: chart((lines) => [DIRECTIVE, ...lines]),
    hidden: false,
    drawsTheFigure: false,
  },
  'a directive inside the chart': {
    body: chart((lines) => [lines[0], DIRECTIVE, ...lines.slice(1)]),
    hidden: false,
    drawsTheFigure: false,
  },
  'front matter with a config': {
    body: chart((lines) => [
      '---',
      'config:',
      '  xyChart:',
      '    showDataLabel: true',
      '---',
      ...lines,
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  '`horizontal`, which swaps the axes': {
    body: chart(([, ...rest]) => ['xychart-beta horizontal', ...rest]),
    hidden: false,
    drawsTheFigure: false,
  },
  'a series before the x-axis': {
    body: chart(([chartLine, title, xAxis, yAxis, first, second]) => [
      chartLine,
      title,
      first,
      xAxis,
      yAxis,
      second,
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  'a y-axis range that holds every count': {
    body: chart((lines) =>
      lines.map((l) => (l.startsWith('y-axis') ? `${l} 0 --> ${top + 5}` : l)),
    ),
    hidden: false,
    drawsTheFigure: false,
  },
  'a y-axis range below the counts': {
    body: chart((lines) =>
      lines.map((l) => (l.startsWith('y-axis') ? `${l} 0 --> 1` : l)),
    ),
    hidden: false,
    drawsTheFigure: false,
  },
  'a reversed y-axis range': {
    body: chart((lines) =>
      lines.map((l) => (l.startsWith('y-axis') ? `${l} ${top} --> 0` : l)),
    ),
    hidden: false,
    drawsTheFigure: false,
  },
  'a y-axis range after the series that excludes them': {
    body: chart((lines) => [...lines, 'y-axis 0 --> 1']),
    hidden: false,
    drawsTheFigure: false,
  },
  'a named series, which Mermaid draws in a legend': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      `line "Merged" [${merged.join(', ')}]`,
      line(releases),
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  'a labelled point': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      `line [${merged[0]} "peak", ${merged.slice(1).join(', ')}]`,
      line(releases),
    ]),
    hidden: false,
    drawsTheFigure: false,
  },
  'a numeric x-axis instead of the weeks': {
    body: chart((lines) =>
      lines.map((l) => (l === weeks ? `x-axis 1 --> ${rows.length}` : l)),
    ),
    hidden: false,
    drawsTheFigure: false,
  },
  'a series longer than the weeks, which Mermaid truncates': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      line([...merged, 99]),
      line(releases),
    ]),
    hidden: false,
    drawsTheFigure: true,
  },
  '`xychart-BETA`, which Mermaid detects by its lower-case prefix': {
    body: chart(([, ...rest]) => ['xychart-BETA', ...rest]),
    hidden: false,
    drawsTheFigure: true,
  },
  'an accessibility title, which Mermaid does not draw': {
    body: chart((lines) => [...lines, 'accTitle: Weekly Build activity']),
    hidden: false,
    drawsTheFigure: true,
  },
}

describe('a copy only when Mermaid draws the figure (#614 re-review 2)', () => {
  it.each(Object.entries(CASES))('%s', async (_label, testCase) => {
    const code: Code = { type: 'code', lang: 'mermaid', value: testCase.body }
    expect(drawsTheFigure(await drawn(testCase.body), rows)).toBe(
      testCase.drawsTheFigure,
    )
    expect(isDuplicateBuildChart(code, rows)).toBe(testCase.hidden)
  })

  it('never hides a chart Mermaid draws differently', () => {
    for (const testCase of Object.values(CASES))
      if (testCase.hidden) expect(testCase.drawsTheFigure).toBe(true)
  })
})

// jsdom lays out no text; Mermaid sizes its axes from `getBBox`. A fixed size
// per character is enough to place the bars.
function stubGetBBox() {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, 'getBBox', {
      configurable: true,
      value(this: SVGElement) {
        const length = this.textContent?.length ?? 0
        return { x: 0, y: 0, width: length * 7, height: 14 }
      },
    })
  })
  afterAll(() => {
    delete (SVGElement.prototype as { getBBox?: unknown }).getBBox
  })
}

let renders = 0
/** The SVG Mermaid draws for a chart body, in a detached element. */
async function svgOf(body: string) {
  mermaid.mermaidAPI.reset()
  const { svg } = await mermaid.render(`chart-${++renders}`, body)
  mermaid.mermaidAPI.reset()
  const host = document.createElement('div')
  host.innerHTML = svg
  return host
}

/** The height of every bar Mermaid draws for a chart body. */
async function barHeights(body: string) {
  return [
    ...(await svgOf(body)).querySelectorAll('g[class^="bar-plot"] rect'),
  ].map((bar) => Number(bar.getAttribute('height')))
}

describe('an explicit y-axis range, as Mermaid draws it (#614 re-review 3)', () => {
  stubGetBBox()

  // One bar series: two would draw one over the other (#614 re-review 7).
  const bars = (range?: string) =>
    chart((lines) => [
      ...lines.slice(0, 3),
      range ? `y-axis "Count" ${range}` : 'y-axis "Count"',
      line(merged, 'bar'),
      line(releases),
    ])

  it('draws the counts as bars without one', async () => {
    const heights = await barHeights(bars())
    expect(heights).toHaveLength(rows.length)
    expect(
      heights.filter((height) => Number.isFinite(height) && height > 0),
    ).not.toHaveLength(0)
    expect(isDuplicateBuildChart(code(bars()), rows)).toBe(true)
  })

  // Each range holds every count, and each erases the bars: 10^20 flattens
  // them, and a 309-digit bound is Infinity. Both were hidden before.
  it.each([
    ['a bound of 10^20', '0 --> 100000000000000000000'],
    ['a bound of 309 digits', `0 --> 1${'0'.repeat(308)}`],
  ])(
    'keeps the chart for %s, which erases every bar',
    async (_label, range) => {
      const heights = await barHeights(bars(range))
      expect(heights).toHaveLength(rows.length)
      expect(
        heights.every((height) => height === 0 || !Number.isFinite(height)),
      ).toBe(true)
      expect(isDuplicateBuildChart(code(bars(range)), rows)).toBe(false)
    },
  )
})

describe('bars under Mermaid’s automatic y-axis range (#614 re-review 4)', () => {
  stubGetBBox()

  // Weekly merged counts that repeat 2, 3, 4: the least count is above 0.
  const positiveRows: ShippingRows = rows.map((row, index) => ({
    ...row,
    mergedPullRequests: [2, 3, 4][index % 3],
  }))
  const positive = positiveRows.map((row) => row.mergedPullRequests ?? 0)
  const zeroRows: ShippingRows = rows.map((row) => ({
    ...row,
    mergedPullRequests: 0,
  }))
  const mergedChart = (kind: string, counts: number[]) =>
    [
      'xychart-beta',
      'title "Weekly merged pull requests"',
      weeks,
      line(counts, kind),
    ].join('\n')

  it('erases every bar of the least count when it is above 0', async () => {
    const body = mergedChart('bar', positive)
    const heights = await barHeights(body)
    expect(heights).toHaveLength(rows.length)
    // Every week of 2 is drawn at zero height; 3 and 4 are not.
    positive.forEach((count, week) =>
      count === 2
        ? expect(heights[week]).toBe(0)
        : expect(heights[week]).toBeGreaterThan(0),
    )
    expect(drawsTheFigure(await drawn(body), positiveRows)).toBe(false)
    expect(isDuplicateBuildChart(code(body), positiveRows)).toBe(false)
  })

  it('draws every count of 0 at half height', async () => {
    const body = mergedChart(
      'bar',
      zeroRows.map(() => 0),
    )
    const heights = await barHeights(body)
    expect(heights).toHaveLength(rows.length)
    expect(new Set(heights).size).toBe(1)
    expect(heights[0]).toBeGreaterThan(0)
    expect(drawsTheFigure(await drawn(body), zeroRows)).toBe(false)
    expect(isDuplicateBuildChart(code(body), zeroRows)).toBe(false)
  })

  it('draws each bar to its count when the least count is 0', async () => {
    const body = mergedChart(
      'bar',
      rows.map((row) => row.mergedPullRequests ?? 0),
    )
    const heights = await barHeights(body)
    const counts = rows.map((row) => row.mergedPullRequests ?? 0)
    const unit = heights[counts.indexOf(1)]
    expect(unit).toBeGreaterThan(0)
    counts.forEach((count, week) =>
      expect(heights[week]).toBeCloseTo(count * unit, 6),
    )
    expect(isDuplicateBuildChart(code(body), rows)).toBe(true)
  })
})

type Metric = 'mergedPullRequests' | 'publishedReleases'
const METRIC_NAMES: Record<Metric, string> = {
  mergedPullRequests: 'Merged PRs',
  publishedReleases: 'Published releases',
}

/**
 * A drawn series: each week's mark, whether a reader sees any mark, and, for
 * bars, each week's horizontal span (`undefined` for a week with no bar).
 */
type Plotted = {
  shares: number[]
  marked: boolean
  spans?: ([number, number] | undefined)[]
}

/** The horizontal span of an SVG element with `x` and `width`. */
function spanOf(element: Element): [number, number] {
  const x = Number(element.getAttribute('x'))
  return [x, x + Number(element.getAttribute('width'))]
}

/**
 * Whether two bar series share horizontal space in any week, so the one
 * drawn later covers the other wherever it is taller.
 */
function barsOverlap(plotted: Plotted[]) {
  const bars = plotted.flatMap((plot) => (plot.spans ? [plot.spans] : []))
  return bars.some((spans, series) =>
    bars.slice(series + 1).some((other) =>
      spans.some((span, week) => {
        const beside = other[week]
        return (
          span !== undefined &&
          beside !== undefined &&
          span[0] < beside[1] &&
          beside[0] < span[1]
        )
      }),
    ),
  )
}

/** The `x,y` points of an SVG path. */
function pointsOf(path: string | null | undefined) {
  return [...(path ?? '').matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(
    ([, x, y]) => [Number(x), Number(y)],
  )
}

/**
 * Each series Mermaid draws, in order: every week's mark as its height above
 * the plot's bottom, a share of the plot's height.
 *
 * @remarks Mermaid draws a bar from the plot's bottom, and a line as one path
 * with no point markers, so a line of one week is a path of no length.
 */
async function mermaidPlotted(body: string): Promise<Plotted[]> {
  const svg = await svgOf(body)
  // The y-axis line runs from the plot's top to its bottom.
  const [top, bottom] = pointsOf(
    svg.querySelector('g.left-axis path')?.getAttribute('d'),
  ).map(([, y]) => y)
  const height = bottom - top
  return [...svg.querySelectorAll('g.plot > g')].map((plot) => {
    if (plot.matches('[class^="bar-plot"]')) {
      const bars = [...plot.querySelectorAll('rect')]
      return {
        shares: bars.map((bar) => Number(bar.getAttribute('height')) / height),
        marked: true,
        spans: bars.map(spanOf),
      }
    }
    const points = pointsOf(plot.querySelector('path')?.getAttribute('d'))
    return {
      shares: points.map(([, y]) => (bottom - y) / height),
      marked: points.length > 1,
    }
  })
}

/**
 * Each series the native figure draws, by metric, as {@link mermaidPlotted}
 * reads Mermaid's: the real `BuildShippingPlot`, through Recharts.
 *
 * @remarks Recharts leaves out a bar of no height, so each bar is placed in
 * its week by where it starts. A line has a dot per week up to 8 weeks.
 */
function nativePlotted(
  chartRows: ShippingRows,
  presentation: 'line' | 'bar',
): Record<Metric, Plotted> {
  const { container, unmount } = render(
    createElement(BuildShippingPlot, {
      chart: { ...okChart, rows: chartRows },
      presentation,
    }),
  )
  const area = container.querySelector('clipPath rect')
  const [left, top, width, height] = ['x', 'y', 'width', 'height'].map(
    (attribute) => Number(area?.getAttribute(attribute)),
  )
  const bottom = top + height
  const plotted = Object.fromEntries(
    (Object.keys(METRIC_NAMES) as Metric[]).map((metric) => {
      const name = `[name="${METRIC_NAMES[metric]}"]`
      if (presentation === 'bar') {
        const shares = chartRows.map(() => 0)
        const spans: Plotted['spans'] = chartRows.map(() => undefined)
        for (const bar of container.querySelectorAll(
          `path.recharts-rectangle${name}`,
        )) {
          const x = Number(bar.getAttribute('x'))
          const week = Math.floor((x - left) / (width / chartRows.length))
          shares[week] = Number(bar.getAttribute('height')) / height
          spans[week] = spanOf(bar)
        }
        return [metric, { shares, marked: true, spans }]
      }
      const dots = [
        ...container.querySelectorAll(`circle.recharts-line-dot${name}`),
      ].map((dot) => [0, Number(dot.getAttribute('cy'))])
      const curve = pointsOf(
        container
          .querySelector(`path.recharts-line-curve${name}`)
          ?.getAttribute('d'),
      )
      const points = curve.length ? curve : dots
      return [
        metric,
        {
          shares: points.map(([, y]) => (bottom - y) / height),
          marked: points.length > 1 || dots.length > 0,
        },
      ]
    }),
  ) as Record<Metric, Plotted>
  unmount()
  return plotted
}

/**
 * Each mark's effective y-position: its height as a share of the greatest
 * count's, or of the plot when every count is 0. A drawing from 0 puts a
 * count of 2 halfway to a greatest count of 4, whatever the axis's top.
 */
function effective(plotted: Plotted[], counts: number[][]) {
  const shares = plotted.flatMap((plot) => plot.shares)
  const flat = counts.flat()
  const greatest = flat.indexOf(Math.max(...flat))
  return flat[greatest] > 0
    ? shares.map((share) => share / shares[greatest])
    : shares
}

describe('Mermaid’s drawing against the native figure (#614 re-review 5)', () => {
  stubGetBBox()

  const withMerged = (counts: number[]) =>
    counts.map((count, week) => ({ ...rows[week], mergedPullRequests: count }))
  const chartOf = (
    chartRows: ShippingRows,
    kind: 'line' | 'bar',
    metrics: Metric[],
  ) =>
    [
      'xychart-beta',
      'title "Build activity by week"',
      'x-axis "Week" [' + chartRows.map((r) => `"${r.start}"`).join(', ') + ']',
      ...metrics.map((metric) =>
        line(
          chartRows.map((row) => row[metric] ?? 0),
          kind,
        ),
      ),
    ].join('\n')
  const BOTH: Metric[] = ['mergedPullRequests', 'publishedReleases']
  const MERGED: Metric[] = ['mergedPullRequests']

  // [label, weeks, presentation, series, whether Mermaid draws the figure]
  const DRAWINGS: [string, ShippingRows, 'line' | 'bar', Metric[], boolean][] =
    [
      ['the fixture’s weeks as lines', rows, 'line', BOTH, true],
      ['the fixture’s merged weeks as bars', rows, 'bar', MERGED, true],
      // Mermaid draws both bar series in the same place, one over the other
      // (#614 re-review 7).
      ['the fixture’s weeks as two bar series', rows, 'bar', BOTH, false],
      [
        'two weeks of 0 and 3, as a line',
        withMerged([0, 3]),
        'line',
        MERGED,
        true,
      ],
      // The re-review's first case: Mermaid puts every 2 at the bottom, the
      // native figure halfway up.
      [
        'a line of counts 2, 3, 4, 2, 3',
        withMerged([2, 3, 4, 2, 3]),
        'line',
        MERGED,
        false,
      ],
      [
        'bars of counts 2, 3, 4, 2, 3',
        withMerged([2, 3, 4, 2, 3]),
        'bar',
        MERGED,
        false,
      ],
      [
        'a line whose every count is 0',
        withMerged([0, 0, 0, 0]),
        'line',
        MERGED,
        false,
      ],
      // The re-review's second case: a path of no length and no dot, where
      // the native figure draws a dot.
      ['a line of one week', withMerged([3]), 'line', MERGED, false],
    ]

  it.each(DRAWINGS)(
    '%s',
    async (_label, chartRows, presentation, metrics, expected) => {
      const body = chartOf(chartRows, presentation, metrics)
      const mermaidMarks = await mermaidPlotted(body)
      const native = nativePlotted(chartRows, presentation)
      const nativeMarks = metrics.map((metric) => native[metric])
      const counts = metrics.map((metric) =>
        chartRows.map((row) => row[metric] ?? 0),
      )
      // Every expected series is drawn, so an empty drawing cannot pass the
      // comparison below (#614 re-review 7).
      expect(mermaidMarks).toHaveLength(metrics.length)
      for (const plotted of [...mermaidMarks, ...nativeMarks])
        expect(plotted.shares).toHaveLength(chartRows.length)
      expect(barsOverlap(nativeMarks)).toBe(false)
      const mermaidAt = effective(mermaidMarks, counts)
      const nativeAt = effective(nativeMarks, counts)
      const same =
        mermaidAt.every((at, mark) => Math.abs(at - nativeAt[mark]) < 1e-6) &&
        [...mermaidMarks, ...nativeMarks].every((plotted) => plotted.marked) &&
        !barsOverlap(mermaidMarks)

      expect(same).toBe(expected)
      expect(drawsTheFigure(await drawn(body), chartRows)).toBe(expected)
      expect(isDuplicateBuildChart(code(body), chartRows)).toBe(expected)
    },
  )

  it('draws a second bar series over the first, covering a shorter bar', async () => {
    // CodeRabbit's case (#614 re-review 7): merged 0, 2 and releases 1, 4.
    // Mermaid puts week two's bar of 4 exactly over its bar of 2; the native
    // figure sets them side by side.
    const twoWeeks: ShippingRows = [
      { ...rows[0], mergedPullRequests: 0, publishedReleases: 1 },
      { ...rows[1], mergedPullRequests: 2, publishedReleases: 4 },
    ]
    const body = chartOf(twoWeeks, 'bar', BOTH)
    const [first, second] = [
      ...(await svgOf(body)).querySelectorAll('g[class^="bar-plot"]'),
    ].map((plot) => [...plot.querySelectorAll('rect')])
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
    const [under, over] = [first[1], second[1]]
    expect(spanOf(over)).toEqual(spanOf(under))
    expect(Number(over.getAttribute('height'))).toBeGreaterThan(
      Number(under.getAttribute('height')),
    )
    // The later bar is painted over the earlier one in document order.
    expect(
      under.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    const native = nativePlotted(twoWeeks, 'bar')
    expect(
      barsOverlap([native.mergedPullRequests, native.publishedReleases]),
    ).toBe(false)
    expect(drawsTheFigure(await drawn(body), twoWeeks)).toBe(false)
    expect(isDuplicateBuildChart(code(body), twoWeeks)).toBe(false)
  })

  /** Mermaid's SVG for a body, with its line path and its bars. */
  async function mixedPlots(body: string) {
    const svg = await svgOf(body)
    const plots = [...svg.querySelectorAll('g.plot > g')]
    const linePlot = plots.find((plot) => !plot.matches('[class^="bar-plot"]'))
    const barPlot = plots.find((plot) => plot.matches('[class^="bar-plot"]'))
    const path = linePlot?.querySelector('path')
    const bars = [...(barPlot?.querySelectorAll('rect') ?? [])]
    expect(plots).toHaveLength(2)
    expect(path).toBeTruthy()
    expect(bars).toHaveLength(rows.length)
    return { path: path!, bars, points: pointsOf(path!.getAttribute('d')) }
  }

  // The later of two elements in document order is painted over the earlier.
  const paintedOver = (over: Element, under: Element) =>
    Boolean(
      under.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING,
    )

  it('paints bars written after a line over it (#614 re-review 8)', async () => {
    // Codex's case: published releases as a line, then merged PRs as bars.
    // In the week of 2026-02-09 the opaque bar of 4 covers the line's point
    // of 1.
    const body = chart((lines) => [
      ...lines.slice(0, 4),
      line(releases),
      line(merged, 'bar'),
    ])
    const { path, bars, points } = await mixedPlots(body)
    const week = rows.findIndex((row) => row.start === '2026-02-09')
    expect([merged[week], releases[week]]).toEqual([4, 1])
    expect(bars.every((bar) => paintedOver(bar, path))).toBe(true)
    const bar = bars[week]
    const [x, y] = points[week]
    const [left, right] = spanOf(bar)
    const barTop = Number(bar.getAttribute('y'))
    const barBottom = barTop + Number(bar.getAttribute('height'))
    expect(x).toBeGreaterThan(left)
    expect(x).toBeLessThan(right)
    expect(y).toBeGreaterThan(barTop)
    expect(y).toBeLessThanOrEqual(barBottom)
    expect(drawsTheFigure(await drawn(body), rows)).toBe(false)
    expect(isDuplicateBuildChart(code(body), rows)).toBe(false)
  })

  it('paints a line written after bars over them, as Recharts does', async () => {
    const body = chart((lines) => [
      ...lines.slice(0, 4),
      line(merged, 'bar'),
      line(releases),
    ])
    const { path, bars } = await mixedPlots(body)
    expect(bars.every((bar) => paintedOver(path, bar))).toBe(true)
    expect(drawsTheFigure(await drawn(body), rows)).toBe(true)
    expect(isDuplicateBuildChart(code(body), rows)).toBe(true)
  })

  it('paints every line over every bar in the native figure’s chart', () => {
    // `BuildShippingPlot` draws one kind at a time in a Recharts
    // `ComposedChart`, which layers its marks by kind, not by the order they
    // are written: a line declared before a bar is still painted over it.
    const { container, unmount } = render(
      createElement(
        ComposedChart,
        { width: 700, height: 220, data: rows },
        createElement(XAxis, { dataKey: 'start' }),
        createElement(YAxis),
        createElement(Line, {
          dataKey: 'publishedReleases',
          isAnimationActive: false,
        }),
        createElement(Bar, {
          dataKey: 'mergedPullRequests',
          isAnimationActive: false,
        }),
      ),
    )
    const curve = container.querySelector('path.recharts-line-curve')
    const bars = [...container.querySelectorAll('path.recharts-rectangle')]
    expect(curve).toBeTruthy()
    expect(bars.length).toBeGreaterThan(0)
    expect(bars.every((bar) => paintedOver(curve!, bar))).toBe(true)
    unmount()
  })

  it('draws the native figure’s y-axis from 0', () => {
    // A count of 2 beside a greatest of 4 sits halfway up the plot.
    const native = nativePlotted(withMerged([2, 3, 4, 2, 3]), 'line')
    expect(native.mergedPullRequests.shares[0]).toBeCloseTo(
      native.mergedPullRequests.shares[2] / 2,
      6,
    )
  })
})

function code(body: string): Code {
  return { type: 'code', lang: 'mermaid', value: body }
}
