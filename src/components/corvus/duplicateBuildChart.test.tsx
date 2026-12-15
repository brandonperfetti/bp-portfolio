import { render, waitFor } from '@testing-library/react'
import { Streamdown } from 'streamdown'
import { describe, expect, it } from 'vitest'

import {
  onlyDuplicateBuildChart,
  remarkPluginsForBuildReply,
  type ShippingRows,
} from '@/components/corvus/duplicateBuildChart'
import { activityResponse } from '@/lib/ai/build/contract'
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

const rows: ShippingRows = (() => {
  const input = activityResponse.parse(partialActivity)
  if (input.status !== 'ok') throw new Error('Expected parsed activity')
  return projectWeeklyShipping(input).rows
})()

function chartBody(chartRows = rows) {
  return [
    'xychart-beta',
    'title "Weekly merged pull requests"',
    'x-axis "Week" [' +
      chartRows.map((row) => '"' + row.start + '"').join(', ') +
      ']',
    'line [' + chartRows.map((row) => row.mergedPullRequests).join(', ') + ']',
  ]
}

const MERMAID = '[data-streamdown="code-block"][data-language="mermaid"]'

// Whitespace text between block elements follows the parent's child count,
// which loses one entry with the chart; it does not change what renders.
function normalize(html: string) {
  return html.replace(/\s*\n\s*/g, '')
}

function renderBoth(markdown: string) {
  const hidden = render(
    <Streamdown remarkPlugins={remarkPluginsForBuildReply(rows)}>
      {markdown}
    </Streamdown>,
  ).container
  const plain = render(<Streamdown>{markdown}</Streamdown>).container
  return { hidden, plain }
}

/** The chart is gone, and everything else matches the unfiltered render. */
async function expectChartHidden(markdown: string, charts = 1) {
  const { hidden, plain } = renderBoth(markdown)
  await waitFor(() => {
    const expected = plain.cloneNode(true) as HTMLElement
    const copies = [...expected.querySelectorAll(MERMAID)].filter((block) =>
      block.textContent?.includes('xychart'),
    )
    expect(copies).toHaveLength(charts)
    copies.forEach((copy) => copy.remove())
    expect(normalize(hidden.innerHTML)).toBe(normalize(expected.innerHTML))
  })
  expect(hidden.textContent).not.toContain('xychart')
  return hidden
}

/** The chart still renders, and the whole reply matches the unfiltered render. */
async function expectChartKept(markdown: string) {
  const { hidden, plain } = renderBoth(markdown)
  await waitFor(() => {
    expect(hidden.querySelector(MERMAID)).not.toBeNull()
    expect(normalize(hidden.innerHTML)).toBe(normalize(plain.innerHTML))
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
        ].join('\n'),
      )
      expect(hidden.querySelector('h2')).toBeNull()
      expect(hidden.querySelector('pre')).toHaveTextContent(
        '## Keep this literal',
      )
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
    expect(onlyDuplicateBuildChart(fenced().join('\n'), rows)).toBe(true)
    expect(
      onlyDuplicateBuildChart(['', ...fenced('', '```'), ''].join('\n'), rows),
    ).toBe(true)
    expect(
      onlyDuplicateBuildChart([...fenced(), '', 'Source.'].join('\n'), rows),
    ).toBe(false)
    expect(onlyDuplicateBuildChart(fenced('> ').join('\n'), rows)).toBe(true)
    expect(
      onlyDuplicateBuildChart(
        ['- ' + fenced()[0], ...fenced('  ').slice(1)].join('\n'),
        rows,
      ),
    ).toBe(true)
    expect(
      onlyDuplicateBuildChart(
        [...fenced('> '), '>', '> Quoted source.'].join('\n'),
        rows,
      ),
    ).toBe(false)
    expect(
      onlyDuplicateBuildChart(
        ['```mermaid', 'flowchart LR', 'A-->B', '```'].join('\n'),
        rows,
      ),
    ).toBe(false)
  })
})
