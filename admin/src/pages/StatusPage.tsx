import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@umami/react-zen';
import { fetchStatus, probeStatus, type ProbeSample, type StatusEndpoint } from '../lib/api';
import { IconCheck, IconRefresh } from '../components/Icons';
import { track } from '../lib/track';

const BAR_SLOTS = 30;

function formatTime(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function padHistory(history: ProbeSample[]): Array<ProbeSample | null> {
  const missing = Math.max(0, BAR_SLOTS - history.length);
  return [...Array<null>(missing).fill(null), ...history.slice(-BAR_SLOTS)];
}

export function StatusPage() {
  const [endpoints, setEndpoints] = useState<StatusEndpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchStatus();
      setEndpoints(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载服务状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function runProbe() {
    setProbing(true);
    setError('');
    track('立即拨测');
    try {
      const data = await probeStatus();
      setEndpoints(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '拨测失败');
    } finally {
      setProbing(false);
    }
  }

  const summary = useMemo(() => {
    const total = endpoints.length;
    const healthyCount = endpoints.filter((e) => e.healthy).length;
    const allHealthy = total > 0 && healthyCount === total;
    const avgUptime =
      total > 0 ? (endpoints.reduce((acc, e) => acc + e.uptimePct, 0) / total).toFixed(1) : '100.0';
    const avgMs =
      total > 0 ? Math.round(endpoints.reduce((acc, e) => acc + e.lastMs, 0) / total) : 0;
    const lastAt = endpoints.reduce<number | null>(
      (max, e) => (e.lastCheckedAt && (!max || e.lastCheckedAt > max) ? e.lastCheckedAt : max),
      null,
    );
    return { total, healthyCount, allHealthy, avgUptime, avgMs, lastAt };
  }, [endpoints]);

  const groups = useMemo(() => {
    const map = new Map<string, StatusEndpoint[]>();
    for (const ep of endpoints) {
      const list = map.get(ep.group) ?? [];
      list.push(ep);
      map.set(ep.group, list);
    }
    return [...map.entries()];
  }, [endpoints]);

  return (
    <div className="page status-page">
      <div className="sheet status-banner">
        <div className="status-banner__left">
          <span className={`status-pill ${summary.allHealthy ? 'is-ok' : 'is-bad'}`}>
            <span className={`dot ${summary.allHealthy ? 'dot--ok' : 'dot--bad'}`} aria-hidden />
            {loading && endpoints.length === 0
              ? '检测中…'
              : summary.allHealthy
                ? '所有接口运行正常'
                : `${summary.total - summary.healthyCount} 项异常`}
          </span>
          <span className="status-banner__meta">
            可用率 <strong className="mono">{summary.avgUptime}%</strong>
            <span className="sep" aria-hidden>·</span>
            平均耗时 <strong className="mono">{summary.avgMs}ms</strong>
            <span className="sep" aria-hidden>·</span>
            最近拨测 <strong className="mono">{formatTime(summary.lastAt)}</strong>
          </span>
          {error ? <span className="is-error">{error}</span> : null}
        </div>
        <Button size="sm" variant="outline" onClick={() => void runProbe()} disabled={probing}>
          <IconRefresh size={13} />
          {probing ? '拨测中…' : '立即拨测'}
        </Button>
      </div>

      {groups.map(([groupName, items]) => (
        <section key={groupName} className="sheet status-group" aria-label={`${groupName}分组`}>
          <div className="pane-bar">
            <span className="pane-bar__title">
              {groupName} <span className="mono muted">{items.length}</span>
            </span>
            <span className="muted mono" style={{ fontSize: 12 }}>
              近 {BAR_SLOTS} 次拨测
            </span>
          </div>

          <div className="status-list">
            {items.map((ep) => {
              const expanded = expandedId === ep.id;
              const bars = padHistory(ep.history);
              const failReason = !ep.healthy
                ? ep.lastConditions.find((c) => !c.passed)?.expr ?? ''
                : '';
              return (
                <div key={ep.id} className="status-item">
                  <button
                    type="button"
                    className="status-item__row"
                    aria-expanded={expanded}
                    onClick={() => setExpandedId(expanded ? null : ep.id)}
                  >
                    <div className="status-item__head">
                      <span className={`dot ${ep.healthy ? 'dot--ok' : 'dot--bad'}`} aria-hidden />
                      <span className="status-item__name">{ep.name}</span>
                      <span className="status-item__route mono muted">
                        {ep.method} {ep.path}
                      </span>
                      <span className="status-item__metrics mono">
                        <span className="muted">{ep.lastMs}ms</span>
                        <span className={ep.healthy ? 'is-ok' : 'is-error'}>{ep.uptimePct.toFixed(1)}%</span>
                      </span>
                    </div>
                    {failReason ? (
                      <div className="is-error" style={{ fontSize: '12px', marginTop: '4px', textAlign: 'left' }}>
                        {failReason}
                      </div>
                    ) : null}

                    <div className="status-bars" aria-label="历史状态条">
                      {bars.map((sample, idx) =>
                        sample ? (
                          <span
                            key={`${ep.id}-${idx}`}
                            className={`status-bar ${sample.ok ? 'is-up' : 'is-down'}`}
                            title={`${formatTime(sample.at)} · HTTP ${sample.status} · ${sample.ms}ms`}
                          />
                        ) : (
                          <span key={`${ep.id}-${idx}`} className="status-bar is-empty" title="待采样" />
                        ),
                      )}
                    </div>
                  </button>

                  {expanded && (
                    <div className="status-conditions">
                      {ep.lastConditions.map((cond) => (
                        <div key={cond.expr} className="status-cond">
                          <span className={`status-cond__badge ${cond.passed ? 'is-ok' : 'is-error'}`}>
                            {cond.passed ? <IconCheck size={12} /> : '×'}
                          </span>
                          <code className="mono">{cond.expr}</code>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
