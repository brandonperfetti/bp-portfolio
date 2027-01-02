import { render, screen, waitFor } from '@testing-library/react'
import { Streamdown } from 'streamdown'
import { unified } from 'unified'
import { describe, expect, it, vi } from 'vitest'

import type { BuildPresentation } from '@/components/corvus/buildPresentation'
import {
  buildReplyView,
  onlyDuplicateBuildChart,
  remarkPluginsForBuildReply,
  type BuildFigure,
  type ShippingRows,
} from '@/components/corvus/duplicateBuildChart'
import { activityResponse } from '@/lib/ai/build/contract'
import okActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.ok.json'
import partialActivity from '@/lib/ai/build/fixtures/corvus-activity.v1.partial.json'
import { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

/**
 * #610 — a Mermaid copy of the native Build figure is hidden on the parsed
 * Markdown tree.
 *
 * @remarks Every case renders through the real Streamdown (its block splitter,
 * remark parser and renderer), once with the plugins `CorvusChat` passes and
 * once without. With the chart's own element taken out, the two must be the
 * same HTML: the surrounding content renders exactly as it did. The fixtures
 * include each counterexample that turned the v2026.12.14 raw-text removal off
 * (#585 release review F3, F2, F3a, F3b).
 */

function rowsOf(fixture: unknown): ShippingRows {
  const input = activityResponse.parse(fixture)
  if (input.status !== 'ok') throw new Error('Expected parsed activity')
  return projectWeeklyShipping(input).rows
}

// Merged pull requests only; its releases series is unavailable.
const rows = rowsOf(partialActivity)
// Both series, which differ in most weeks.
const okRows = rowsOf(okActivity)

type Metric = 'mergedPullRequests' | 'publishedReleases'

function chartBody(
  chartRows = rows,
  title = 'Weekly merged pull requests',
  metrics: Metric[] = ['mergedPullRequests'],
) {
  return [
    'xychart-beta',
    'title "' + title + '"',
    'x-axis "Week" [' +
      chartRows.map((row) => '"' + row.start + '"').join(', ') +
      ']',
    ...metrics.map(
      (metric) =>
        'line [' + chartRows.map((row) => row[metric]).join(', ') + ']',
    ),
  ]
}

/**
 * The native figure a case is shown beside: the presentation given, else the
 * chart's own kind, a bar chart beside Mermaid bars and a line chart beside
 * anything else. Each case then tests its own rule; the kind rule has its own
 * cases (#614 re-review 11).
 */
function figureFor(
  markdown: string,
  chartRows: ShippingRows,
  presentation?: BuildPresentation,
): BuildFigure {
  return {
    rows: chartRows,
    presentation:
      presentation ?? (/^[\s>-]*bar\s*\[/m.test(markdown) ? 'bar' : 'line'),
  }
}

const onlyCopies = (
  text: string,
  chartRows: ShippingRows,
  presentation?: BuildPresentation,
) => onlyDuplicateBuildChart(text, figureFor(text, chartRows, presentation))

const replyView = (
  text: string,
  chartRows: ShippingRows,
  streaming: boolean,
  presentation?: BuildPresentation,
) => buildReplyView(text, figureFor(text, chartRows, presentation), streaming)

const MERMAID = '[data-streamdown="code-block"][data-language="mermaid"]'

/** Elements a browser lays out as blocks, so whitespace beside them collapses. */
const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DETAILS',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
])

const isBlank = (node: Node | null) =>
  node?.nodeType === Node.COMMENT_NODE ||
  (node?.nodeType === Node.TEXT_NODE && !node.textContent?.trim())

/** The nearest sibling that is not blank text or a comment, one way. */
function neighbour(node: Node, way: 'previousSibling' | 'nextSibling') {
  let next = node[way]
  while (next && isBlank(next)) next = next[way]
  return next
}

/** A parent's edge, or a block element: whitespace beside it renders nothing. */
const isBlockEdge = (node: Node | null) =>
  !node ||
  (node.nodeType === Node.ELEMENT_NODE &&
    BLOCK_TAGS.has((node as Element).tagName))

// Whitespace text between block elements follows the parent's child count,
// which loses one entry with the chart; it does not change what renders. Only
// those whitespace-only nodes go: one with a block element on one side and a
// block element or the parent's edge on the other (#618 review). Whitespace
// beside an inline element is a space a reader sees, so `<strong>one</strong>
// <strong>two</strong>` stays apart from `<strong>one</strong><strong>two
// </strong>`, and text inside a `pre` or `code` keeps every space and line
// break, so a code block that loses one fails the comparison.
function normalize(container: HTMLElement) {
  const copy = container.cloneNode(true) as HTMLElement
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT)
  const blanks: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.trim() || node.parentElement?.closest('pre, code'))
      continue
    const before = neighbour(node, 'previousSibling')
    const after = neighbour(node, 'nextSibling')
    if ((before || after) && isBlockEdge(before) && isBlockEdge(after))
      blanks.push(node as Text)
  }
  blanks.forEach((node) => node.remove())
  return copy.innerHTML
}

function renderBoth(
  markdown: string,
  chartRows = rows,
  presentation?: BuildPresentation,
) {
  const hidden = render(
    <Streamdown
      remarkPlugins={remarkPluginsForBuildReply(
        figureFor(markdown, chartRows, presentation),
      )}
    >
      {markdown}
    </Streamdown>,
  ).container
  const plain = render(<Streamdown>{markdown}</Streamdown>).container
  return { hidden, plain }
}

/** The chart is gone, and everything else matches the unfiltered render. */
async function expectChartHidden(
  markdown: string,
  charts = 1,
  chartRows = rows,
  presentation?: BuildPresentation,
) {
  const { hidden, plain } = renderBoth(markdown, chartRows, presentation)
  await waitFor(() => {
    const expected = plain.cloneNode(true) as HTMLElement
    const copies = [...expected.querySelectorAll(MERMAID)].filter((block) =>
      block.textContent?.includes('xychart'),
    )
    expect(copies).toHaveLength(charts)
    copies.forEach((copy) => copy.remove())
    expect(normalize(hidden)).toBe(normalize(expected))
  })
  expect(hidden.textContent).not.toContain('xychart')
  return hidden
}

/** The chart still renders, and the whole reply matches the unfiltered render. */
async function expectChartKept(
  markdown: string,
  chartRows = rows,
  presentation?: BuildPresentation,
) {
  const { hidden, plain } = renderBoth(markdown, chartRows, presentation)
  await waitFor(() => {
    expect(hidden.querySelector(MERMAID)).not.toBeNull()
    expect(normalize(hidden)).toBe(normalize(plain))
  })
  return hidden
}

const fenced = (prefix = '', fence = '~~~') =>
  [fence + 'mermaid', ...chartBody(), fence].map((line) => prefix + line)

describe('hiding a duplicate Build chart (#610)', () => {
  it('hides a matching chart in a plain paragraph flow', async () => {
    const hidden = await expectChartHidden(
      [
        'A real answer.',
        '',
        ...fenced('', '```'),
        '',
        'The source is Build.',
      ].join('\n'),
    )
    expect(hidden.querySelectorAll('p')).toHaveLength(2)
  })

  it('hides a matching chart in a quote', async () => {
    const hidden = await expectChartHidden(
      [
        '> Quoted answer.',
        '>',
        ...fenced('> ', '```'),
        '>',
        '> Quoted source.',
        '',
        'Source: Build.',
      ].join('\n'),
    )
    expect(hidden.querySelector('blockquote')).toHaveTextContent(
      /^Quoted answer\.\s*Quoted source\.$/,
    )
  })

  it('hides a matching chart inside a list item', async () => {
    const hidden = await expectChartHidden(
      [
        '- First item.',
        '- Second item.',
        '',
        ...fenced('  '),
        '',
        '  More of the second item.',
        '- Third item.',
      ].join('\n'),
    )
    expect(hidden.querySelectorAll('li')).toHaveLength(3)
  })

  it('hides every matching copy and keeps the others', async () => {
    const hidden = await expectChartHidden(
      [
        ...fenced(),
        '',
        'Between.',
        '',
        '```mermaid',
        'flowchart LR',
        'A-->B',
        '```',
        '',
        ...fenced('', '```'),
      ].join('\n'),
      2,
    )
    expect(hidden.querySelector(MERMAID)).toHaveTextContent('flowchart LR')
  })

  describe('the cases that turned the raw-text removal off', () => {
    it('keeps text above and a `---` below apart (F3)', async () => {
      const plain = ['Keep this paragraph.', ...fenced(), '---']
      const quoted = plain.map((line) => '> ' + line)
      const inItem = ['- Keep this paragraph.', ...fenced('  '), '  ---']
      for (const markdown of [plain, quoted, inItem]) {
        const hidden = await expectChartHidden(markdown.join('\n'))
        expect(hidden.querySelector('h1, h2')).toBeNull()
        expect(hidden.querySelector('p, li')).toHaveTextContent(
          'Keep this paragraph.',
        )
        expect(hidden.querySelector('hr')).not.toBeNull()
      }
    })

    it('keeps the rest of an item whose first line is the chart (F2)', async () => {
      const opened = [
        '100. ~~~mermaid',
        ...chartBody().map((line) => '     ' + line),
        '     ~~~',
        '     See [source](/articles).',
      ].join('\n')
      const tabbed = opened.replace('     See [source]', '\n\t See [source]')
      const quotedTab = [
        '> - ~~~mermaid',
        ...chartBody().map((line) => '>   ' + line),
        '>   ~~~',
        '>',
        '>\tSee [source](/articles).',
        '>',
        '>      Further [details](/articles).',
      ].join('\n')
      const listed = [
        '- ```mermaid',
        ...chartBody().map((line) => '  ' + line),
        '  ```',
        '- Keep this.',
      ].join('\n')
      for (const markdown of [opened, tabbed, quotedTab, listed]) {
        const hidden = await expectChartHidden(markdown)
        expect(hidden.querySelector('pre')).toBeNull()
        for (const link of hidden.querySelectorAll('li a'))
          expect(link).toHaveAttribute('href', '/articles')
      }
    })

    it('keeps an indented code line after a list out of the list (F3a)', async () => {
      const hidden = await expectChartHidden(
        [
          '- Keep this item.',
          '',
          ...fenced(),
          '',
          '    ## Keep this literal',
          '      indented second line',
          '',
          '    last line',
        ].join('\n'),
      )
      expect(hidden.querySelector('h2')).toBeNull()
      // The code keeps its lines and indentation exactly, its blank line a
      // line of its own; the render comparison above keeps them too (#618
      // review).
      const lines = [...(hidden.querySelector('pre code')?.children ?? [])]
      expect(lines.map((line) => line.textContent)).toEqual([
        '## Keep this literal',
        '  indented second line',
        '\n',
        'last line',
      ])
      expect(hidden.querySelector('li')).toHaveTextContent(/^Keep this item\.$/)
    })

    it('treats a line of non-breaking spaces as text, not a blank (F3b)', async () => {
      const hidden = await expectChartHidden(
        ['- Keep this paragraph.', '   ', ...fenced('  '), '   ', '  ---'].join(
          '\n',
        ),
      )
      for (const heading of hidden.querySelectorAll('h1, h2'))
        expect(heading).not.toHaveTextContent('Keep this paragraph.')
    })
  })

  describe('charts that are not a copy of the figure', () => {
    const shifted = rows.map((row) => ({
      ...row,
      start: row.start.replace(/^2025-/, '2020-').replace(/^2026-/, '2021-'),
    }))
    const recounted = rows.map((row, index) => ({
      ...row,
      mergedPullRequests: index === 0 ? 99999 : row.mergedPullRequests,
    }))

    it.each([
      ['different weeks', ['~~~mermaid', ...chartBody(shifted), '~~~']],
      ['different counts', ['~~~mermaid', ...chartBody(recounted), '~~~']],
      ['a flowchart', ['```mermaid', 'flowchart LR', 'A-->B', '```']],
      [
        'an unrelated XY chart',
        [
          '```mermaid',
          'xychart-beta',
          'title "Fibonacci sequence"',
          'line [0, 1, 1, 2, 3]',
          '```',
        ],
      ],
      [
        'an XY chart with a statement Build does not draw',
        ['```mermaid', ...chartBody(), 'Source: Build.', '```'],
      ],
      [
        'a chart whose fence carries more than the language',
        ['```mermaid title=build', ...chartBody(), '```'],
      ],
    ])('still renders %s', async (_label, lines) => {
      await expectChartKept(['Intro.', '', ...lines, '', 'Outro.'].join('\n'))
    })

    it.each(['The source is Build.', 'Line charts show weekly trends.'])(
      'keeps prose an unclosed fence swallowed: %s',
      async (prose) => {
        const hidden = await expectChartKept(
          ['```mermaid', ...chartBody(), '', prose].join('\n'),
        )
        expect(hidden).toHaveTextContent(prose)
      },
    )
  })
})

describe('onlyDuplicateBuildChart', () => {
  it('is true only when nothing but a matching copy remains', () => {
    expect(onlyCopies(fenced().join('\n'), rows)).toBe(true)
    expect(onlyCopies(['', ...fenced('', '```'), ''].join('\n'), rows)).toBe(
      true,
    )
    expect(onlyCopies([...fenced(), '', 'Source.'].join('\n'), rows)).toBe(
      false,
    )
    expect(onlyCopies(fenced('> ').join('\n'), rows)).toBe(true)
    expect(
      onlyCopies(
        ['- ' + fenced()[0], ...fenced('  ').slice(1)].join('\n'),
        rows,
      ),
    ).toBe(true)
    expect(
      onlyCopies([...fenced('> '), '>', '> Quoted source.'].join('\n'), rows),
    ).toBe(false)
    expect(
      onlyCopies(
        ['```mermaid', 'flowchart LR', 'A-->B', '```'].join('\n'),
        rows,
      ),
    ).toBe(false)
  })
})

/**
 * What `CorvusChat` renders for a reply beside the native figure: a bubble
 * only when text remains, through the same `buildReplyView` and the real
 * Streamdown.
 */
function Reply({
  raw,
  chartRows = rows,
  streaming = false,
  presentation,
}: {
  raw: string
  chartRows?: ShippingRows
  streaming?: boolean
  presentation?: BuildPresentation
}) {
  const { text, className, remarkPlugins } = replyView(
    raw,
    chartRows,
    streaming,
    presentation,
  )
  return text ? (
    <div data-testid="bubble">
      <Streamdown className={className} remarkPlugins={remarkPlugins}>
        {text}
      </Streamdown>
    </div>
  ) : null
}

const chartOnly = (body: string[]) => ['```mermaid', ...body, '```'].join('\n')

describe('a title binds each series to its metric (#614 review)', () => {
  it('uses a fixture whose two series differ', () => {
    expect(okRows).toHaveLength(53)
    expect(
      okRows.filter((row) => row.mergedPullRequests !== row.publishedReleases),
    ).toHaveLength(42)
  })

  it.each<[string, string[]]>([
    [
      'release counts titled as merged pull requests',
      chartBody(okRows, 'Weekly merged pull requests', ['publishedReleases']),
    ],
    [
      'merged counts titled as published releases',
      chartBody(okRows, 'Weekly published releases', ['mergedPullRequests']),
    ],
    [
      'both series under a title that names one',
      chartBody(okRows, 'Weekly merged pull requests', [
        'mergedPullRequests',
        'publishedReleases',
      ]),
    ],
    [
      'one series under a title that names both',
      chartBody(okRows, 'Weekly merged pull requests and published releases', [
        'mergedPullRequests',
      ]),
    ],
    [
      'a second, unrelated title',
      [
        'xychart-beta',
        'title "Fibonacci sequence"',
        ...chartBody(okRows).slice(1),
      ],
    ],
    [
      'the same series twice under "Build activity"',
      chartBody(okRows, 'Build activity', [
        'mergedPullRequests',
        'mergedPullRequests',
      ]),
    ],
  ])('keeps %s, with its bubble', async (_label, body) => {
    await expectChartKept(
      ['Intro.', '', chartOnly(body), '', 'Outro.'].join('\n'),
      okRows,
    )
    expect(onlyCopies(chartOnly(body), okRows)).toBe(false)
    render(<Reply raw={chartOnly(body)} chartRows={okRows} />)
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
  })

  it.each<[string, string, Metric[]]>([
    ['published releases', 'Weekly published releases', ['publishedReleases']],
    ['merged pull requests', 'Weekly merged PRs', ['mergedPullRequests']],
    [
      'both, named',
      'Weekly merged pull requests and published releases',
      ['publishedReleases', 'mergedPullRequests'],
    ],
    [
      'both, as Build activity',
      'Build activity by week',
      ['mergedPullRequests', 'publishedReleases'],
    ],
    ['one, as Build activity', 'Shipping activity', ['publishedReleases']],
  ])('hides a copy of %s', async (_label, title, metrics) => {
    const body = chartBody(okRows, title, metrics)
    await expectChartHidden(
      ['Intro.', '', chartOnly(body), '', 'Outro.'].join('\n'),
      1,
      okRows,
    )
    expect(onlyCopies(chartOnly(body), okRows)).toBe(true)
  })
})

describe('a copy only when every statement and label agrees (#614 re-review)', () => {
  const weeks = (label: string | undefined, chartRows = okRows) =>
    'x-axis ' +
    (label === undefined ? '' : label + ' ') +
    '[' +
    chartRows.map((row) => '"' + row.start + '"').join(', ') +
    ']'
  const series = (metric: Metric, chartRows = okRows, kind = 'line') =>
    kind + ' [' + chartRows.map((row) => row[metric]).join(', ') + ']'
  const offByOne = okRows.map((row, index) => ({
    ...row,
    mergedPullRequests: (row.mergedPullRequests ?? 0) + (index === 7 ? 1 : 0),
  }))

  it.each<[string, string[]]>([
    [
      'a title with a double space naming both, over the release series only',
      [
        'xychart-beta',
        'title "Weekly merged  pull requests and published releases"',
        weeks('"Week"'),
        series('publishedReleases'),
      ],
    ],
    [
      'merged counts under a y-axis naming published releases',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        'y-axis "Published releases"',
        series('mergedPullRequests'),
      ],
    ],
    [
      'an x-axis that does not name the week',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Month"'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'a y-axis naming one metric over both series',
      [
        'xychart-beta',
        'title "Build activity"',
        weeks('"Week"'),
        'y-axis "Merged pull requests"',
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
    [
      'a y-axis naming both metrics over one series',
      [
        'xychart-beta',
        'title "Build activity"',
        weeks(undefined),
        'y-axis "Merged PRs and published releases"',
        series('publishedReleases'),
      ],
    ],
    [
      'a second y-axis',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        'y-axis "Count"',
        'y-axis "Merged pull requests"',
        series('mergedPullRequests'),
      ],
    ],
    [
      'a second x-axis',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        weeks('"Week"'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'an accessibility title Build does not draw',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        'accTitle: Weekly merged pull requests',
        weeks('"Week"'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'an unknown word in the title',
      [
        'xychart-beta',
        'title "Weekly merged pull requests excluding bots"',
        weeks('"Week"'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'an unknown word before a Build title',
      [
        'xychart-beta',
        'title "Projected Build activity"',
        weeks('"Week"'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'release counts under a merged pull requests title',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        series('publishedReleases'),
      ],
    ],
    [
      'one week counted one off',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        series('mergedPullRequests', offByOne),
      ],
    ],
    [
      'a y-axis range that holds every count (#614 re-review 3)',
      [
        'xychart-beta',
        'title "Build activity by week"',
        weeks('"Week"'),
        'y-axis "Count" 0 --> 100',
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
    [
      'a y-axis with a range and no title (#614 re-review 3)',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        'y-axis 0 --> 100',
        series('mergedPullRequests'),
      ],
    ],
    [
      'the diagram keyword in capitals, which Mermaid does not detect (#614 re-review 3)',
      [
        'XYCHART-BETA',
        'title "Build activity by week"',
        weeks('"Week"'),
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
    [
      'a `%%` comment the code block shows (#614 re-review 4)',
      [
        'xychart-beta',
        '%% The December 14 count is provisional until CI import completes.',
        'title "Build activity by week"',
        weeks('"Week"'),
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
    [
      'a lone carriage return inside the counts (#614 re-review 4)',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        'line [' +
          okRows[0].mergedPullRequests +
          ',\r' +
          okRows
            .slice(1)
            .map((row) => row.mergedPullRequests)
            .join(', ') +
          ']',
      ],
    ],
    [
      'a third series',
      [
        'xychart-beta',
        'title "Build activity"',
        weeks('"Week"'),
        series('mergedPullRequests'),
        series('publishedReleases'),
        series('mergedPullRequests', okRows, 'bar'),
      ],
    ],
    [
      // Mermaid draws them one over the other (#614 re-review 7).
      'two bar series',
      [
        'xychart-beta',
        'title "Build activity"',
        weeks('"Week"'),
        series('mergedPullRequests', okRows, 'bar'),
        series('publishedReleases', okRows, 'bar'),
      ],
    ],
    [
      // The native figure draws every series as bars or every series as
      // lines, never both (#614 re-review 9).
      'bars of one series before a line of the other',
      [
        'xychart-beta',
        'title "Build activity by week"',
        weeks('"Week"'),
        series('mergedPullRequests', okRows, 'bar'),
        series('publishedReleases'),
      ],
    ],
  ])('keeps %s', async (_label, body) => {
    await expectChartKept(
      ['Intro.', '', chartOnly(body), '', 'Outro.'].join('\n'),
      okRows,
    )
    expect(onlyCopies(chartOnly(body), okRows)).toBe(false)
  })

  it('keeps a chart split across two fences', async () => {
    const raw = [
      chartOnly(['xychart-beta', 'title "Build activity"', weeks('"Week"')]),
      '',
      chartOnly([series('mergedPullRequests')]),
    ].join('\n')
    const { hidden, plain } = renderBoth(raw, okRows)
    await waitFor(() => {
      expect(hidden.querySelectorAll(MERMAID)).toHaveLength(2)
      expect(normalize(hidden)).toBe(normalize(plain))
    })
    expect(onlyCopies(raw, okRows)).toBe(false)
  })

  it.each<[string, string[]]>([
    [
      'the canonical form',
      [
        'xychart-beta',
        'title "Build activity by week"',
        weeks('"Week"'),
        'y-axis "Count"',
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
    [
      'the canonical form in capitals',
      [
        'xychart-beta',
        'title "BUILD ACTIVITY BY WEEK"',
        weeks('"WEEK"'),
        'y-axis "COUNT"',
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
    [
      'the canonical form with extra whitespace',
      [
        '  xychart-beta  ',
        '',
        '    title "  Build \t activity   by week "',
        '    x-axis  "Week "  [ ' +
          okRows.map((row) => ' "' + row.start + '" ').join(',') +
          ' ]',
        '    y-axis   " Count"  ',
        '    line [ ' +
          okRows.map((row) => row.mergedPullRequests).join(' ,  ') +
          ' ]',
        '    ' + series('publishedReleases'),
      ],
    ],
    [
      'a both-metric title with a double space over both series',
      [
        'xychart-beta',
        'title "Weekly merged  pull requests and published releases"',
        weeks('"Week"'),
        series('publishedReleases'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'a y-axis naming its one series, in bars',
      [
        'xychart-beta vertical',
        'title "Weekly Merged PRs"',
        weeks('Weeks'),
        'y-axis "Merged pull requests per week"',
        series('mergedPullRequests', okRows, 'bar'),
      ],
    ],
    [
      'a bare `%%` line',
      [
        'xychart-beta',
        '%%',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        series('mergedPullRequests'),
      ],
    ],
    [
      'CRLF line endings',
      [
        'xychart-beta',
        'title "Weekly merged pull requests"',
        weeks('"Week"'),
        series('mergedPullRequests'),
      ].map((line) => line + '\r'),
    ],
    [
      'a y-axis naming both series under Shipping activity',
      [
        'xychart',
        'title "Shipping activity"',
        weeks(undefined),
        'y-axis "Published releases and merged PRs"',
        series('mergedPullRequests'),
        series('publishedReleases'),
      ],
    ],
  ])('hides %s', async (_label, body) => {
    await expectChartHidden(
      ['Intro.', '', chartOnly(body), '', 'Outro.'].join('\n'),
      1,
      okRows,
    )
    expect(onlyCopies(chartOnly(body), okRows)).toBe(true)
  })
})

describe('a `%%` comment a reader would see (#614 re-review 4)', () => {
  const NOTE =
    '%% The December 14 count is provisional until CI import completes.'
  const commented = (prefix: string) =>
    [
      '```mermaid',
      'xychart-beta',
      NOTE,
      'title "Weekly merged pull requests"',
      'x-axis "Week" [' +
        rows.map((row) => '"' + row.start + '"').join(', ') +
        ']',
      'line [' + rows.map((row) => row.mergedPullRequests).join(', ') + ']',
      '```',
    ].map((line) => prefix + line)

  it.each([
    ['in a quote', '> '],
    ['in a list item', '  '],
  ])('keeps the chart and its note %s', async (_label, prefix) => {
    const nested =
      prefix === '> '
        ? commented(prefix)
        : ['- Item.', '', ...commented(prefix)]
    const hidden = await expectChartKept(
      ['Intro.', '', ...nested, '', 'Outro.'].join('\n'),
    )
    expect(hidden.querySelector(MERMAID)).toHaveTextContent(
      'The December 14 count is provisional',
    )
  })

  it.each([
    ['alone', ''],
    ['alone in a quote', '> '],
    ['alone in a list item', '- '],
  ])('keeps the bubble for a reply that is the chart %s', (_label, prefix) => {
    const reply = commented('')
      .map((line, index) =>
        prefix === '- ' ? (index === 0 ? '- ' : '  ') + line : prefix + line,
      )
      .join('\n')
    expect(onlyCopies(reply, rows)).toBe(false)
    expect(replyView(reply, rows, false).text).toBe(reply)
  })
})

describe('Mermaid’s automatic y-axis range (#614 re-review 4, 5)', () => {
  // Weekly merged counts that repeat 2, 3, 4: Mermaid's y-axis starts at 2,
  // and every bar of 2 is drawn at zero height.
  const positiveRows: ShippingRows = rows.map((row, index) => ({
    ...row,
    mergedPullRequests: [2, 3, 4][index % 3],
  }))
  const zeroRows: ShippingRows = rows.map((row) => ({
    ...row,
    mergedPullRequests: 0,
  }))
  const chartOf = (chartRows: ShippingRows, kind: string) =>
    chartOnly([
      'xychart-beta',
      'title "Weekly merged pull requests"',
      'x-axis "Week" [' +
        chartRows.map((row) => '"' + row.start + '"').join(', ') +
        ']',
      kind +
        ' [' +
        chartRows.map((row) => row.mergedPullRequests).join(', ') +
        ']',
    ])

  it.each([
    ['whose least count is above 0', positiveRows],
    ['whose every count is 0', zeroRows],
  ])('keeps bars %s', async (_label, chartRows) => {
    await expectChartKept(
      ['Intro.', '', chartOf(chartRows, 'bar'), '', 'Outro.'].join('\n'),
      chartRows,
    )
    expect(onlyCopies(chartOf(chartRows, 'bar'), chartRows)).toBe(false)
  })

  // The native figure's y-axis starts at 0, so a line is the same drawing
  // only on a range from 0 to above it, and over at least two weeks: one
  // week is a path of no length (#614 re-review 5).
  it.each([
    ['whose least count is above 0', positiveRows],
    ['whose every count is 0', zeroRows],
  ])('keeps a line %s', async (_label, chartRows) => {
    await expectChartKept(
      ['Intro.', '', chartOf(chartRows, 'line'), '', 'Outro.'].join('\n'),
      chartRows,
    )
    expect(onlyCopies(chartOf(chartRows, 'line'), chartRows)).toBe(false)
  })

  // One week only: two lines of 0 and 3 pass the range rule and differ, so
  // the week-count rule is the one that keeps them (#618 review).
  it('keeps lines of one week', async () => {
    const oneWeek: ShippingRows = [
      { ...rows[0], mergedPullRequests: 0, publishedReleases: 3 },
    ]
    const chart = chartOnly([
      'xychart-beta',
      'title "Build activity"',
      'x-axis "Week" ["' + oneWeek[0].start + '"]',
      'line [0]',
      'line [3]',
    ])
    await expectChartKept(
      ['Intro.', '', chart, '', 'Outro.'].join('\n'),
      oneWeek,
    )
    expect(onlyCopies(chart, oneWeek)).toBe(false)
  })

  it('hides a line of two weeks, 0 then 3', async () => {
    const twoWeeks: ShippingRows = [
      { ...rows[0], mergedPullRequests: 0 },
      { ...rows[1], mergedPullRequests: 3 },
    ]
    await expectChartHidden(
      ['Intro.', '', chartOf(twoWeeks, 'line'), '', 'Outro.'].join('\n'),
      1,
      twoWeeks,
    )
    expect(onlyCopies(chartOf(twoWeeks, 'line'), twoWeeks)).toBe(true)
  })
})

describe('a reply that is still streaming (#614 review)', () => {
  it('hides a copy once, when the reply ends, and never flickers', async () => {
    const body = chartBody(okRows, 'Build activity', [
      'mergedPullRequests',
      'publishedReleases',
    ])
    const lines = ['```mermaid', ...body]
    // Successive deltas: each statement, a half-written second series, and
    // the closing fence.
    const deltas = [
      ...lines.map((_, index) => lines.slice(0, index + 1).join('\n')),
      [...lines.slice(0, -1), 'line ['].join('\n'),
      [...lines, '```'].join('\n'),
    ].sort((a, b) => a.length - b.length)

    // Without the wait, a finished-reply check on each delta hides the bubble,
    // shows it again on `line [`, and hides it again: the flicker.
    const eager = deltas.map(
      (delta) => replyView(delta, okRows, false).text !== '',
    )
    expect(eager.join()).toMatch(/false.*true.*false/)

    const { rerender } = render(
      <Reply raw={deltas[0]} chartRows={okRows} streaming />,
    )
    // The bubble shows at every delta while the reply streams.
    for (const delta of deltas) {
      rerender(<Reply raw={delta} chartRows={okRows} streaming />)
      expect(screen.getByTestId('bubble')).toBeInTheDocument()
    }
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
    // The finished reply is only the copy: it goes, once.
    rerender(<Reply raw={deltas.at(-1)!} chartRows={okRows} />)
    expect(screen.queryByTestId('bubble')).toBeNull()
  })

  it('hides a copy beside prose only when the reply ends', async () => {
    const raw = [
      'A real answer.',
      '',
      chartOnly(chartBody()),
      '',
      'The source is Build.',
    ].join('\n')
    const { rerender } = render(<Reply raw={raw} streaming />)
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
    rerender(<Reply raw={raw} />)
    await waitFor(() =>
      expect(screen.getByTestId('bubble').querySelector(MERMAID)).toBeNull(),
    )
    expect(screen.getByTestId('bubble')).toHaveTextContent(
      /A real answer\.\s*The source is Build\./,
    )
  })
})

describe('a reply empty before any removal (#614 review)', () => {
  it.each([
    ['an empty ordered list', '1.', 'ol'],
    ['an empty bullet list', '-', 'ul'],
    ['an empty quote', '>', 'blockquote'],
  ])('keeps the bubble for %s', async (_label, raw, tag) => {
    expect(onlyCopies(raw, rows)).toBe(false)
    render(<Reply raw={raw} />)
    await waitFor(() =>
      expect(screen.getByTestId('bubble').querySelector(tag)).not.toBeNull(),
    )
  })

  it.each([
    ['an empty list after the copy', [...fenced(), '', '-'].join('\n')],
    [
      'an empty item beside the copy',
      ['- ' + fenced()[0], ...fenced('  ').slice(1), '-'].join('\n'),
    ],
  ])('keeps the bubble for %s and hides the copy', async (_label, raw) => {
    expect(onlyCopies(raw, rows)).toBe(false)
    render(<Reply raw={raw} />)
    await waitFor(() =>
      expect(screen.getByTestId('bubble').querySelector('ul')).not.toBeNull(),
    )
    expect(screen.getByTestId('bubble')).not.toHaveTextContent('xychart')
  })

  it('drops the bubble when the removal empties the reply', () => {
    render(<Reply raw={fenced('> ').join('\n')} />)
    expect(screen.queryByTestId('bubble')).toBeNull()
  })

  it('drops the bubble when only an unused link definition remains', async () => {
    // A definition renders nothing (#614 CodeRabbit review).
    const raw = [...fenced(), '', '[source]: /articles'].join('\n')
    expect(onlyCopies(raw, rows)).toBe(true)
    const { container } = render(<Streamdown>{raw}</Streamdown>)
    await waitFor(() => expect(container.querySelector(MERMAID)).not.toBeNull())
    expect(container.querySelector('p, a')).toBeNull()
    render(<Reply raw={raw} />)
    expect(screen.queryByTestId('bubble')).toBeNull()
  })

  it('drops the bubble when only an unused footnote definition remains', async () => {
    // Nothing references the footnote, so it renders nothing (#614
    // CodeRabbit review of de179945).
    const raw = [...fenced(), '', '[^note]: Unused note.'].join('\n')
    expect(onlyCopies(raw, rows)).toBe(true)
    const { container } = render(<Streamdown>{raw}</Streamdown>)
    await waitFor(() => expect(container.querySelector(MERMAID)).not.toBeNull())
    expect(container).not.toHaveTextContent('Unused note')
    render(<Reply raw={raw} />)
    expect(screen.queryByTestId('bubble')).toBeNull()
  })

  it('keeps the bubble for a paragraph that uses the footnote', async () => {
    const raw = [
      ...fenced(),
      '',
      'Counted weekly.[^note]',
      '',
      '[^note]: Per UTC week.',
    ].join('\n')
    expect(onlyCopies(raw, rows)).toBe(false)
    render(<Reply raw={raw} />)
    await waitFor(() =>
      expect(screen.getByTestId('bubble')).toHaveTextContent('Counted weekly.'),
    )
  })

  it('keeps the bubble for a paragraph that uses the definition', async () => {
    // Streamdown 2.8.4 resolves a reference across blocks (2.5.0 showed it as
    // written, #651); the paragraph is content either way.
    const raw = [
      ...fenced(),
      '',
      'See [source].',
      '',
      '[source]: /articles',
    ].join('\n')
    expect(onlyCopies(raw, rows)).toBe(false)
    render(<Reply raw={raw} />)
    await waitFor(() =>
      expect(screen.getByTestId('bubble').querySelector('p')).toHaveTextContent(
        'See source.',
      ),
    )
    expect(
      screen
        .getByTestId('bubble')
        .querySelector('[data-streamdown="link"][data-href="/articles"]'),
    ).toHaveTextContent('source')
    expect(screen.getByTestId('bubble')).not.toHaveTextContent('xychart')
  })
})

describe('two series with the same counts (#614 re-review 2)', () => {
  // Both metrics agree in every week, so either series is a copy of either.
  const sameRows = okRows.map((row) => ({
    ...row,
    publishedReleases: row.mergedPullRequests,
  }))
  // Lines, not bars: the matcher rejects two bar series before it compares
  // their counts, so only lines reach the equal-count rule (#618 review).
  const counts =
    'line [' + sameRows.map((row) => row.mergedPullRequests).join(', ') + ']'
  const weeks =
    'x-axis "Week" [' +
    sameRows.map((row) => '"' + row.start + '"').join(', ') +
    ']'

  it.each([
    'Weekly merged pull requests and published releases',
    'Build activity',
  ])('keeps the same series twice under %s', async (title) => {
    const body = ['xychart-beta', `title "${title}"`, weeks, counts, counts]
    await expectChartKept(
      ['Intro.', '', chartOnly(body), '', 'Outro.'].join('\n'),
      sameRows,
    )
    expect(onlyCopies(chartOnly(body), sameRows)).toBe(false)
  })

  it('still hides one series of them', async () => {
    const body = ['xychart-beta', 'title "Build activity"', weeks, counts]
    await expectChartHidden(
      ['Intro.', '', chartOnly(body), '', 'Outro.'].join('\n'),
      1,
      sameRows,
    )
  })
})

describe('a finished reply in the history (#614 re-review 2)', () => {
  it('is parsed once, however often a later reply streams', () => {
    // `unified` exposes no class; every processor shares its prototype.
    const parse = vi.spyOn(Object.getPrototypeOf(unified()), 'parse')
    try {
      const raw = [...fenced(), '', 'The source is Build.'].join('\n')
      for (let update = 0; update < 5; update++)
        expect(replyView(raw, rows, false).text).toBe(raw)
      expect(parse).toHaveBeenCalledTimes(1)
      expect(replyView(fenced().join('\n'), rows, false).text).toBe('')
      expect(parse).toHaveBeenCalledTimes(2)
    } finally {
      parse.mockRestore()
    }
  })
})

describe('a settled Build reply’s HTML (#614 re-review 6)', () => {
  it('leaves a settled Build reply on Streamdown’s default sanitize schema', () => {
    // An earlier hidden-copy mark was allowed through the sanitize schema, so
    // model HTML could carry it. A settled Build reply passes no rehype
    // plugins, and a `data-*` attribute in model HTML is dropped as on any
    // other reply.
    const forged =
      'Intro.\n\n<pre data-hidden-build-chart-copy=""><code>x</code></pre>'
    const view = replyView(forged, rows, false)
    expect(view).not.toHaveProperty('rehypePlugins')
    const properties: Record<string, unknown>[] = []
    const Pre = ({
      node,
    }: {
      node?: { properties?: Record<string, unknown> }
    }) => {
      properties.push({ ...node?.properties })
      return null
    }
    render(
      <Streamdown
        className={view.className}
        components={{ pre: Pre }}
        remarkPlugins={view.remarkPlugins}
      >
        {forged}
      </Streamdown>,
    )
    expect(properties).not.toHaveLength(0)
    for (const seen of properties)
      expect(Object.keys(seen).join()).not.toMatch(/hidden/i)
  })
})

describe('the figure’s presentation (#614 re-review 11)', () => {
  // The same weeks and merged counts, drawn as a line or as bars.
  const lineCopy = chartOnly(chartBody())
  const barCopy = chartOnly(
    chartBody().map((line) => line.replace(/^line \[/, 'bar [')),
  )
  const withProse = (copy: string) =>
    ['Intro.', '', copy, '', 'Outro.'].join('\n')

  it('differs between the two copies only in the series kind', () => {
    expect(barCopy).toBe(lineCopy.replace('\nline [', '\nbar ['))
    expect(barCopy).toContain('\nbar [')
  })

  it.each([
    ['a line', lineCopy],
    ['bars', barCopy],
  ])('keeps %s beside a table, which draws no chart', async (_label, copy) => {
    await expectChartKept(withProse(copy), rows, 'table')
    expect(onlyCopies(copy, rows, 'table')).toBe(false)
    expect(replyView(copy, rows, false, 'table')).toEqual({ text: copy })
    render(<Reply raw={copy} presentation="table" />)
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
  })

  it.each<[string, string, BuildPresentation]>([
    ['bars beside the native line chart', barCopy, 'line'],
    ['a line beside the native bar chart', lineCopy, 'bar'],
  ])('keeps %s, a different drawing', async (_label, copy, presentation) => {
    await expectChartKept(withProse(copy), rows, presentation)
    expect(onlyCopies(copy, rows, presentation)).toBe(false)
    render(<Reply raw={copy} presentation={presentation} />)
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
  })

  it.each<[string, string, BuildPresentation]>([
    ['a line beside the native line chart', lineCopy, 'line'],
    ['bars beside the native bar chart', barCopy, 'bar'],
  ])('still hides %s', async (_label, copy, presentation) => {
    await expectChartHidden(withProse(copy), 1, rows, presentation)
    expect(onlyCopies(copy, rows, presentation)).toBe(true)
    render(<Reply raw={copy} presentation={presentation} />)
    expect(screen.queryByTestId('bubble')).toBeNull()
  })

  it('decides a follow-up that changes the presentation again', async () => {
    // A format follow-up shows the original's rows, the same array, in
    // another presentation. Neither cache may answer for the old one.
    const asLine = replyView(lineCopy, rows, false, 'line')
    expect(asLine.text).toBe('')
    expect(replyView(lineCopy, rows, false, 'table').text).toBe(lineCopy)
    const asBar = replyView(lineCopy, rows, false, 'bar')
    expect(asBar.text).toBe(lineCopy)
    expect(asBar.remarkPlugins).not.toBe(asLine.remarkPlugins)
    expect(asBar.className).not.toBe(asLine.className)
    expect(replyView(lineCopy, rows, false, 'line')).toEqual(asLine)
    expect(remarkPluginsForBuildReply({ rows, presentation: 'line' })).toBe(
      asLine.remarkPlugins,
    )

    // The same reply, re-rendered in place as its figure changes from a line
    // chart to a bar chart and to a table: the copy goes, then comes back.
    const raw = withProse(lineCopy)
    const { rerender } = render(<Reply raw={raw} presentation="line" />)
    await waitFor(() =>
      expect(screen.getByTestId('bubble').querySelector(MERMAID)).toBeNull(),
    )
    for (const presentation of ['bar', 'table'] as const) {
      rerender(<Reply raw={raw} presentation={presentation} />)
      await waitFor(() =>
        expect(
          screen.getByTestId('bubble').querySelector(MERMAID),
        ).not.toBeNull(),
      )
    }
  })
})

describe('a lone carriage return (#614 re-review 11)', () => {
  // A lone `\r` between two complete statements, the title and the x-axis.
  const [open, chart, title, ...rest] = chartOnly(chartBody()).split('\n')
  const withCr = [open, chart, title + '\r' + rest[0], ...rest.slice(1)].join(
    '\n',
  )
  const withLf = chartOnly(chartBody())
  const withProse = (copy: string) =>
    ['Intro.', '', copy, '', 'Outro.'].join('\n')

  it('reaches the remark plugin as a line feed', async () => {
    // Streamdown's block splitter turns the `\r` into `\n` before remark
    // parses the block, so the plugin alone would hide this chart. The rule
    // is read from the reply text instead.
    expect(withCr).toContain('"\rx-axis')
    expect(withCr.replaceAll('\r', '\n')).toBe(withLf)
    await expectChartHidden(withProse(withCr))
  })

  it.each([
    ['beside prose', withProse(withCr)],
    ['alone', withCr],
  ])('keeps the chart %s, on both paths', async (_label, raw) => {
    expect(onlyCopies(raw, rows)).toBe(false)
    expect(replyView(raw, rows, false)).toEqual({ text: raw })
    render(<Reply raw={raw} />)
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
  })

  it('keeps every chart when the `\r` is outside it', async () => {
    const raw = withLf + '\r'
    expect(onlyCopies(raw, rows)).toBe(false)
    render(<Reply raw={raw} />)
    await waitFor(() =>
      expect(
        screen.getByTestId('bubble').querySelector(MERMAID),
      ).not.toBeNull(),
    )
  })

  it.each([
    ['beside prose', withProse(withLf), true],
    ['alone', withLf, false],
  ])(
    'still hides the same chart with a line feed, %s',
    async (_label, raw, bubble) => {
      expect(onlyCopies(raw, rows)).toBe(!bubble)
      render(<Reply raw={raw} />)
      if (!bubble) {
        expect(screen.queryByTestId('bubble')).toBeNull()
        return
      }
      await waitFor(() =>
        expect(screen.getByTestId('bubble')).toHaveTextContent('Outro.'),
      )
      expect(screen.getByTestId('bubble').querySelector(MERMAID)).toBeNull()
    },
  )
})

describe('the comparison these cases use (#618 review)', () => {
  const html = (markup: string) => {
    const container = document.createElement('div')
    container.innerHTML = markup
    return normalize(container)
  }

  it('keeps a space between two inline elements', () => {
    expect(html('<p><strong>one</strong> <strong>two</strong></p>')).not.toBe(
      html('<p><strong>one</strong><strong>two</strong></p>'),
    )
  })

  it('drops only whitespace between block elements', () => {
    expect(html('<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n<p>three</p>')).toBe(
      html('<ul><li>one</li><li>two</li></ul><p>three</p>'),
    )
  })

  it('keeps every space inside code', () => {
    expect(html('<pre><code>a\n\n</code></pre>')).not.toBe(
      html('<pre><code>a\n</code></pre>'),
    )
  })
})
