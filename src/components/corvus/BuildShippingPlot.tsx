'use client'

import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

import type { projectWeeklyShipping } from '@/lib/ai/build/shippingChart'

type ShippingChart = ReturnType<typeof projectWeeklyShipping>

/** Draws the weekly shipping values as a line or bar chart. */
export default function BuildShippingPlot({
  chart,
  presentation,
}: {
  chart: ShippingChart
  presentation: 'line' | 'bar'
}) {
  return (
    <div className="text-zinc-600 dark:text-zinc-300">
      <ResponsiveContainer width="100%" height={220} minWidth={0}>
        <ComposedChart
          accessibilityLayer
          aria-label="Weekly merged pull requests and published releases"
          data={chart.rows}
          margin={{ top: 8, right: 12, bottom: 0, left: 0 }}
        >
          <CartesianGrid
            className="stroke-zinc-200 dark:stroke-zinc-700"
            vertical={false}
          />
          <XAxis
            dataKey="start"
            minTickGap={36}
            tickFormatter={(date: string) => date.slice(5)}
            tick={{ fill: 'currentColor', fontSize: 11 }}
          />
          <YAxis
            width={28}
            allowDecimals={false}
            tick={{ fill: 'currentColor', fontSize: 11 }}
          />
          <Tooltip
            isAnimationActive={false}
            itemStyle={{ color: 'inherit' }}
            contentStyle={{
              backgroundColor: 'var(--color-zinc-50)',
              color: 'var(--color-zinc-900)',
            }}
          />
          {chart.series
            .filter(({ status }) => status === 'ok')
            .map(({ metric }) => {
              const isPullRequests = metric === 'mergedPullRequests'
              const name = isPullRequests ? 'Merged PRs' : 'Published releases'
              return presentation === 'bar' ? (
                <Bar
                  key={metric}
                  dataKey={metric}
                  name={name}
                  fill={
                    isPullRequests
                      ? 'var(--color-teal-600)'
                      : 'var(--color-violet-500)'
                  }
                  isAnimationActive={false}
                />
              ) : (
                <Line
                  key={metric}
                  dataKey={metric}
                  name={name}
                  stroke={
                    isPullRequests
                      ? 'var(--color-teal-600)'
                      : 'var(--color-violet-500)'
                  }
                  strokeDasharray={isPullRequests ? undefined : '5 3'}
                  strokeWidth={2}
                  dot={chart.rows.length <= 8}
                  isAnimationActive={false}
                />
              )
            })}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
