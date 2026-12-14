'use client'

import dynamic from 'next/dynamic'
import type { ReactNode } from 'react'

import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

const BuildShippingPlot = dynamic(() => import('./BuildShippingPlot'), {
  loading: () => <div aria-hidden="true" className="h-[220px]" />,
})

const metricName = {
  mergedPullRequests: 'Merged PRs',
  publishedReleases: 'Published releases',
}

/** Shows a validated Build snapshot with a chart, data table, and source. */
export function BuildShippingResult({
  chart,
  presentation,
  sourceLink,
}: {
  chart: ReturnType<typeof projectWeeklyShipping>
  presentation: 'line' | 'bar' | 'table'
  sourceLink: ReactNode
}) {
  const { start, end, timezone } = chart.window

  return (
    <figure
      className="w-full min-w-0 space-y-2 rounded-xl border border-zinc-200 bg-white p-3 text-xs text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
      data-slot="build-shipping-result"
    >
      <figcaption>
        <div className="font-semibold">Build activity by week</div>
        <div>
          {start} to {end} ({timezone})
        </div>
      </figcaption>
      <ul className="space-y-1">
        {chart.series.map((series) => (
          <li key={series.metric}>
            {presentation !== 'table' && series.status === 'ok' && (
              <span
                aria-hidden="true"
                data-swatch={`${presentation}-${series.metric}`}
                className={
                  presentation === 'bar'
                    ? series.metric === 'mergedPullRequests'
                      ? 'mr-1 inline-block size-2.5 bg-teal-600 align-middle'
                      : 'mr-1 inline-block size-2.5 border-[1.5px] border-dashed border-violet-500 align-middle'
                    : series.metric === 'mergedPullRequests'
                      ? 'mr-1 inline-block w-3 border-t-2 border-teal-600 align-middle'
                      : 'mr-1 inline-block w-3 border-t-2 border-dashed border-violet-500 align-middle'
                }
              />
            )}
            {metricName[series.metric]}{' '}
            {series.status === 'ok'
              ? `· Snapshot ${new Date(series.asOf).toISOString().slice(0, 16).replace('T', ' ')} UTC${series.refreshFailed ? ' · refresh failed' : ''}`
              : '· unavailable'}
            {series.status === 'ok' && (
              <div>{chart.definitions[series.metric]}</div>
            )}
          </li>
        ))}
      </ul>
      {presentation !== 'table' && (
        <BuildShippingPlot chart={chart} presentation={presentation} />
      )}
      <details open={presentation === 'table' || undefined}>
        <summary className="cursor-pointer py-1 font-medium">
          Weekly data
        </summary>
        {/* Focusable so a keyboard can scroll the clipped weeks. */}
        <div
          aria-label="Weekly Build activity table"
          className="max-h-56 overflow-auto rounded focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:outline-none"
          role="region"
          tabIndex={0}
        >
          <table className="w-full text-left tabular-nums">
            <caption className="sr-only">Weekly Build activity</caption>
            <thead className="sticky top-0 bg-white dark:bg-zinc-900">
              <tr>
                <th className="p-1" scope="col">
                  Week starting
                </th>
                <th className="p-1" scope="col">
                  Merged PRs
                </th>
                <th className="p-1" scope="col">
                  Releases
                </th>
              </tr>
            </thead>
            <tbody>
              {chart.rows.map((row) => (
                <tr key={row.start}>
                  <th className="p-1 font-normal" scope="row">
                    <time dateTime={row.start}>{row.start}</time>
                    {(!row.complete || row.current) && (
                      <span className="block">Partial or current week</span>
                    )}
                  </th>
                  <td className="p-1">
                    {row.mergedPullRequests ?? 'Unavailable'}
                  </td>
                  <td className="p-1">
                    {row.publishedReleases ?? 'Unavailable'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {sourceLink}
    </figure>
  )
}
