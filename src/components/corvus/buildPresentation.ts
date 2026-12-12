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
      /^(?:(?:can|could|would)\s+you\s+)?(?:show|display|render|format|make|turn|convert|switch)\s+/i,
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

/** Keep the real Build chart and drop only its duplicate Mermaid chart fence. */
export function withoutDuplicateBuildChart(text: string): string {
  const lines = text.split('\n')
  const retained: string[] = []
  for (let cursor = 0; cursor < lines.length; cursor++) {
    const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*?)\r?$/.exec(lines[cursor])
    if (!fence) {
      retained.push(lines[cursor])
      continue
    }

    const marker = fence[1]
    let end = cursor + 1
    while (end < lines.length) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(lines[end])?.[1]
      if (close?.[0] === marker[0] && close.length >= marker.length) break
      end++
    }

    const block = lines.slice(cursor + 1, end)
    const firstDirective = block.find((line) => {
      const trimmed = line.trim()
      return trimmed && !trimmed.startsWith('%%')
    })
    const duplicate =
      fence[2].trim().toLowerCase() === 'mermaid' &&
      /^\s*xychart(?:-beta)?(?:\s|$)/i.test(firstDirective ?? '')
    if (!duplicate) retained.push(...lines.slice(cursor, end + 1))
    cursor = end
  }
  return retained.join('\n').trim()
}
