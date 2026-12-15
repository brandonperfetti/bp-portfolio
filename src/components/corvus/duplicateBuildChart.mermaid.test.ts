import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Code } from 'mdast'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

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
 * is harmless. One test renders the SVG, for the y-axis range rule.
 */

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
    // A bar runs from the bottom of the plot, the range's minimum, to its
    // count: bars draw their counts only on a range from 0 to above it.
    (plots.every((plot) => plot.type !== 'bar') ||
      (yAxis.min === 0 && yAxis.max > 0)) &&
    plots.length >= 1 &&
    plots.length <= 2 &&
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
const rows = projectWeeklyShipping(input).rows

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
  'bars instead of lines': {
    body: chart((lines) => [
      ...lines.slice(0, 4),
      line(merged, 'bar'),
      line(releases, 'bar'),
    ]),
    hidden: true,
    drawsTheFigure: true,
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

  const bars = (range?: string) =>
    chart((lines) => [
      ...lines.slice(0, 3),
      range ? `y-axis "Count" ${range}` : 'y-axis "Count"',
      line(merged, 'bar'),
      line(releases, 'bar'),
    ])

  it('draws the counts as bars without one', async () => {
    const heights = await barHeights(bars())
    expect(heights).toHaveLength(rows.length * 2)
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
      expect(heights).toHaveLength(rows.length * 2)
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

  it('draws every point of a line of the same counts, in order', async () => {
    const body = mergedChart('line', positive)
    const path = (await svgOf(body))
      .querySelector('g[class^="line-plot"] path')
      ?.getAttribute('d')
    const points = [...(path ?? '').matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map(
      ([, x, y]) => [Number(x), Number(y)],
    )
    expect(points).toHaveLength(rows.length)
    expect(points.flat().every(Number.isFinite)).toBe(true)
    // A greater count is drawn higher, and an equal count at the same height.
    const heightOf = new Map<number, number>()
    positive.forEach((count, week) => {
      const y = points[week][1]
      if (heightOf.has(count)) expect(y).toBeCloseTo(heightOf.get(count)!, 6)
      else heightOf.set(count, y)
    })
    expect(heightOf.get(2)!).toBeGreaterThan(heightOf.get(3)!)
    expect(heightOf.get(3)!).toBeGreaterThan(heightOf.get(4)!)
    expect(drawsTheFigure(await drawn(body), positiveRows)).toBe(true)
    expect(isDuplicateBuildChart(code(body), positiveRows)).toBe(true)
  })
})

function code(body: string): Code {
  return { type: 'code', lang: 'mermaid', value: body }
}
