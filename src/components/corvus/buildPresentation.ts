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
