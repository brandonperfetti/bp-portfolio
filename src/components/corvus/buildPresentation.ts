import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

export type BuildPresentation = 'line' | 'bar' | 'table'

/** Recognize an explicit format change without swallowing questions about new data. */
export function requestedBuildPresentation(
  text: string,
): BuildPresentation | undefined {
  const request = text
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/(?:,?\s+(?:please|instead))+$/i, '')
  const subject = request
    .replace(/^(?:(?:now|please)\s+)*/i, '')
    .replace(
      /^(?:(?:can|could|would|may)\s+(?:you|i)\s+)?(?:show(?:\s+me)?|see|display|render|format|make|turn|convert|switch|use)\s+/i,
      '',
    )
    .replace(
      /^(?:that|this|it|(?:the\s+)?(?:same\s+)?(?:chart|data|result|snapshot|period))\s+(?=(?:as|into|in|to|an?)\s+)/i,
      '',
    )
    .replace(/^(?:as|into|in|to)\s+/i, '')
  const format =
    /^(?:an?\s+)?(line (?:chart|graph)|bar (?:chart|graph)|bars|table)$/i.exec(
      subject,
    )?.[1]
  if (!format) return undefined
  switch (format.toLowerCase()) {
    case 'line chart':
    case 'line graph':
      return 'line'
    case 'bar chart':
    case 'bar graph':
    case 'bars':
      return 'bar'
    default:
      return 'table'
  }
}

function quotePrefix(line: string) {
  const prefix = /^(?: {0,3}>[ \t]?)+/.exec(line)?.[0] ?? ''
  return {
    depth: prefix.replace(/[^>]/g, '').length,
    content: line.slice(prefix.length),
  }
}

/** A missing line (start or end of the reply) or one holding only quote markers. */
function isBlank(line: string | undefined) {
  return line === undefined || !quotePrefix(line).content.trim()
}

const BUILD_CHART_TITLE =
  /\b(?:merged (?:pull requests|prs)|published releases|(?:build|shipping) activity)\b/i

type ShippingRows = ReturnType<typeof projectWeeklyShipping>['rows']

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
 * Remove only Mermaid XY charts with the same weekly dates and counts. A chart
 * that opens a list item, or has text right above or below it, is kept: a
 * blank line or the start or end of the reply must sit on each side.
 */
export function withoutDuplicateBuildChart(
  text: string,
  rows: ShippingRows,
): string {
  const lines = text.split('\n')
  const retained: string[] = []
  for (let cursor = 0; cursor < lines.length; cursor++) {
    const opening = quotePrefix(lines[cursor])
    const fence =
      /^( {0,3})((?:[-+*]|\d{1,9}[.)]) {1,4})?(`{3,}|~{3,})[ \t]*(.*?)\r?$/.exec(
        opening.content,
      )
    if (!fence) {
      retained.push(lines[cursor])
      continue
    }

    const [, indent, listPrefix, marker, language] = fence
    const listIndent = listPrefix
      ? ' '.repeat(indent.length + listPrefix.length)
      : ''
    let end = cursor + 1
    let fenceClosed = false
    while (end < lines.length) {
      const line = quotePrefix(lines[end])
      if (opening.depth && line.depth !== opening.depth) break
      if (
        listIndent &&
        line.content.trim() &&
        !line.content.startsWith(listIndent)
      )
        break
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(
        line.content.slice(listIndent.length),
      )?.[1]
      if (
        line.depth === opening.depth &&
        close?.[0] === marker[0] &&
        close.length >= marker.length
      ) {
        fenceClosed = true
        break
      }
      end++
    }

    const block = lines
      .slice(cursor + 1, end)
      .map((line) => (opening.depth ? quotePrefix(line).content : line))
    const firstDirective = block.find((line) => {
      const trimmed = line.trim()
      return trimmed && !trimmed.startsWith('%%')
    })
    const duplicate =
      fenceClosed &&
      language.trim().toLowerCase() === 'mermaid' &&
      /^\s*xychart(?:-beta)?(?:\s|$)/i.test(firstDirective ?? '') &&
      block.some(
        (line) => /^\s*title\s+/.test(line) && BUILD_CHART_TITLE.test(line),
      ) &&
      matchesBuildSnapshot(block, rows)
    const nextLine = fenceClosed ? end + 1 : end
    // A chart that opens a list item always stays: removing that line could
    // leave the item's later lines as an indented code block. A chart with
    // text right above or below it stays too, because joining those lines can
    // turn a paragraph and a following `---` into a heading. Telling which
    // removals are safe in other cases is easy to get wrong: a kept duplicate
    // is harmless, changed content is not.
    const separated = isBlank(lines[cursor - 1]) && isBlank(lines[nextLine])
    if (!duplicate || listIndent || !separated)
      retained.push(...lines.slice(cursor, nextLine))
    cursor = nextLine - 1
  }
  return retained.join('\n')
}
