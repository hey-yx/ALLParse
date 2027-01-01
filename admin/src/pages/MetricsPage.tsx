import { useCallback, useEffect, useMemo, useState } from 'react';
import { ToggleGroup, ToggleGroupItem } from '@umami/react-zen';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { fetchMetrics, type Bucket, type MetricsSnapshot, type RangeKey } from '../lib/api';
import { compact, num, pct } from '../lib/format';

interface TooltipPayload {
  payload?: Bucket;
}

function ChartTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: TooltipPayload[];
  label?: string | number;
}) {
  if (!active || !payload?.length) return null;
  const bucket = payload[0]?.payload;
  if (!bucket) return null;
  const error = bucket.error ?? 0;
  const total = bucket.cached + bucket.live + error;
  return (
    <div className="chart-tooltip">
      <div className="chart-tooltip__label">{label}</div>
      <div className="chart-tooltip__row">
        <span>请求量</span>
        <strong className="mono">{num(total)}</strong>
      </div>
      <div className="chart-tooltip__row">
        <span>缓存命中</span>
        <strong className="mono">{num(bucket.cached)}</strong>
      </div>
      <div className="chart-tooltip__row">
        <span>回源解析</span>
        <strong className="mono">{num(bucket.live)}</strong>
      </div>
      <div className="chart-tooltip__row">
        <span>失败</span>
        <strong className="mono">{num(error)}</strong>
      </div>
    </div>
  );
}

const EMPTY_METRICS: MetricsSnapshot = {
  range: '24h',
  hint: '每 2 小时一个采样点（保留 90 天聚合指标）',
  buckets: [],
  totals: { total: 0, cached: 0, live: 0, error: 0, cacheRate: 0, successRate: 1, p95: 0 },
  platforms: [],
};

export function MetricsPage() {
  const [range, setRange] = useState<RangeKey>('24h');
  const [data, setData] = useState<MetricsSnapshot>(EMPTY_METRICS);
  const [loadError, setLoadError] = useState('');

  const load = useCallback(async (targetRange: RangeKey) => {
    setLoadError('');
    try {
      const next = await fetchMetrics(targetRange);
      setData(next);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '加载指标失败');
    }
  }, []);

  useEffect(() => {
    void load(range);
  }, [range, load]);

  const maxShare = useMemo(
    () => Math.max(...data.platforms.map((row) => row.share), 0.01),
    [data.platforms],
  );
  const degradedCount = data.platforms.filter((row) => row.status === '半开' || row.status === '降级').length;

  return (
    <div className="page metrics-page">
      <div className="sheet metrics-bar">
        <div className="metrics-bar__stats">
          <span>
            总请求 <strong className="mono">{num(data.totals.total)}</strong>
          </span>
          <span className="sep" aria-hidden>·</span>
          <span>
            缓存命中 <strong className="mono">{pct(data.totals.cacheRate, 1)}</strong>
          </span>
          <span className="sep" aria-hidden>·</span>
          <span>
            P95 <strong className="mono">{data.totals.p95}ms</strong>
          </span>
          {loadError ? (
            <>
              <span className="sep" aria-hidden>·</span>
              <span className="is-error">{loadError}</span>
            </>
          ) : null}
        </div>
        <div className="metrics-bar__actions">
          <ToggleGroup
            value={[range]}
            onValueChange={(value) => value[0] && setRange(value[0] as RangeKey)}
            aria-label="时间范围"
          >
            <ToggleGroupItem value="24h">24 小时</ToggleGroupItem>
            <ToggleGroupItem value="7d">7 天</ToggleGroupItem>
            <ToggleGroupItem value="30d">30 天</ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      <div className="metrics-grid">
        <section className="sheet chart-sheet" aria-label="请求趋势">
          <div className="sheet__head">
            <div className="chart-legend">
              <span>
                <i className="swatch swatch--cached" aria-hidden />
                缓存命中 <strong className="mono">{num(data.totals.cached)}</strong>
              </span>
              <span>
                <i className="swatch swatch--live" aria-hidden />
                回源解析 <strong className="mono">{num(data.totals.live)}</strong>
              </span>
              <span>
                <i className="swatch swatch--error" aria-hidden />
                失败 <strong className="mono">{num(data.totals.error ?? 0)}</strong>
              </span>
            </div>
            <span className="muted mono">{data.hint}</span>
          </div>
          <div className="chart-canvas">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.buckets} margin={{ top: 12, right: 8, bottom: 4, left: 0 }} barCategoryGap="24%">
                <CartesianGrid stroke="var(--line-weak)" vertical={false} />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
                  interval={range === '24h' ? 1 : 0}
                  dy={6}
                />
                <YAxis
                  width={44}
                  tickLine={false}
                  axisLine={false}
                  tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
                  tickFormatter={(value: number) => compact(value)}
                  allowDecimals={false}
                />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: 'var(--raised)' }} />
                <Bar dataKey="cached" name="缓存命中" stackId="requests" fill="var(--brand)" isAnimationActive={false} />
                <Bar
                  dataKey="live"
                  name="回源解析"
                  stackId="requests"
                  fill="var(--chart-live)"
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="error"
                  name="失败"
                  stackId="requests"
                  fill="var(--chart-error)"
                  radius={[3, 3, 0, 0]}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>

        <aside className="sheet load-sheet" aria-label="平台负载">
          <div className="sheet__head">
            <span className="sheet__title">平台负载</span>
            <span className={degradedCount > 0 ? 'is-warn' : 'is-ok'}>
              {degradedCount > 0 ? `${degradedCount} 个通道降级` : '全部正常'}
            </span>
          </div>

          <div className="load-table">
            <div className="load-row load-row--head">
              <span>平台</span>
              <span>请求占比</span>
              <span className="num">占比</span>
              <span className="num">P95</span>
            </div>
            {data.platforms.map((row) => (
              <div className="load-row" key={row.id}>
                <span className="load-platform">
                  <span
                    className={`state-dot ${
                      row.status === '正常' ? 'state--ok' : row.status === '未注册' ? 'state--muted' : 'state--error'
                    }`}
                    title={row.status}
                    aria-label={row.status}
                  />
                  <span className="load-name">{row.name}</span>
                </span>
                <span className="load-bar" aria-hidden>
                  <i style={{ width: `${row.requests > 0 ? Math.max(5, (row.share / maxShare) * 100) : 0}%` }} />
                </span>
                <span className="load-share num mono">{pct(row.share, 1)}</span>
                <span className={`load-p95 num mono ${row.p95 > 600 ? 'is-warn' : ''}`}>{row.p95}ms</span>
              </div>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
