export type BuildPresentation = 'line' | 'bar' | 'table'

/** Recognize an explicit format change without swallowing questions about new data. */
export function requestedBuildPresentation(
  text: string,
): BuildPresentation | undefined {
  const request = text
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/(?:,?\s+please|\s+instead)+$/i, '')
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

const BUILD_CHART_TITLE =
  /\b(?:merged (?:pull requests|prs)|published releases|(?:build|shipping) activity)\b/i

/** Keep other diagrams and drop Mermaid XY charts labelled with Build's metrics. */
export function withoutDuplicateBuildChart(text: string): string {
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
      language.trim().toLowerCase() === 'mermaid' &&
      /^\s*xychart(?:-beta)?(?:\s|$)/i.test(firstDirective ?? '') &&
      block.some(
        (line) => /^\s*title\s+/.test(line) && BUILD_CHART_TITLE.test(line),
      )
    const nextLine = fenceClosed ? end + 1 : end
    if (!duplicate) retained.push(...lines.slice(cursor, nextLine))
    cursor = nextLine - 1
  }
  return retained.join('\n')
}
