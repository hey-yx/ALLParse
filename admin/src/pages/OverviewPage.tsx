import { useCallback, useEffect, useState } from 'react';
import { Button } from '@umami/react-zen';
import { fetchTasks, type ParseTask, type TaskState } from '../lib/api';
import { IconAlert, IconCheck, IconCopy, IconPlay, IconRefresh } from '../components/Icons';
import { ProxiedImage, ProxiedVideo } from '../components/ui';

const INITIAL_LIMIT = 50;
const LIMIT_STEP = 50;
const MAX_LIMIT = 500;

const STATE_LABEL: Record<TaskState, string> = {
  cached: '缓存命中',
  ok: '解析成功',
  error: '解析失败',
};

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
}

interface TaskAsset {
  type: string;
  url: string;
  coverUrl?: string;
  width?: number;
  height?: number;
}

function extractAssets(response: unknown): TaskAsset[] {
  if (!response || typeof response !== 'object') return [];
  const data = (response as { data?: { assets?: unknown } }).data;
  if (!data || !Array.isArray(data.assets)) return [];
  return data.assets.filter(
    (item): item is TaskAsset =>
      Boolean(item && typeof item === 'object' && typeof (item as TaskAsset).url === 'string'),
  );
}

export function OverviewPage({ onRefresh }: { onRefresh: () => void }) {
  const [tasks, setTasks] = useState<ParseTask[]>([]);
  const [limit, setLimit] = useState(INITIAL_LIMIT);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [copied, setCopied] = useState(false);
  const [assetIndex, setAssetIndex] = useState(0);
  const [mediaFailed, setMediaFailed] = useState(false);

  const load = useCallback(async (nextLimit: number, append = false) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setLoadError('');
    try {
      const next = await fetchTasks(nextLimit);
      setTasks(next);
      setLimit(nextLimit);
      setSelectedId((prev) => (prev && next.some((item) => item.id === prev) ? prev : next[0]?.id ?? ''));
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '加载解析记录失败');
    } finally {
      if (append) setLoadingMore(false);
      else setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(INITIAL_LIMIT);
  }, [load]);

  const hasMore = tasks.length >= limit && limit < MAX_LIMIT;

  const errorCount = tasks.filter((task) => task.state === 'error').length;
  const visibleTasks = onlyErrors ? tasks.filter((task) => task.state === 'error') : tasks;
  const activeTask = visibleTasks.find((task) => task.id === selectedId) ?? visibleTasks[0] ?? null;
  const activeAssets = activeTask ? extractAssets(activeTask.response) : [];
  const currentAsset = activeAssets[assetIndex] ?? activeAssets[0] ?? null;

  useEffect(() => {
    setCopied(false);
    setAssetIndex(0);
    setMediaFailed(false);
  }, [activeTask?.id]);

  useEffect(() => {
    setMediaFailed(false);
  }, [assetIndex]);

  async function copyLink() {
    if (!activeTask) return;
    try {
      await navigator.clipboard.writeText(activeTask.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  function handleRefresh() {
    onRefresh();
    void load(limit);
  }

  function handleLoadMore() {
    if (loadingMore || !hasMore) return;
    void load(Math.min(limit + LIMIT_STEP, MAX_LIMIT), true);
  }

  return (
    <div className="page workbench">
      <div className="sheet split-sheet">
        <section className="queue-pane" aria-label="最近解析任务">
          <div className="pane-bar">
            <span className="pane-bar__title">
              最近任务 <span className="mono muted">{visibleTasks.length}</span>
            </span>
            <div className="pane-bar__actions">
              <div className="seg-filter" role="group" aria-label="筛选任务">
                <button type="button" aria-pressed={!onlyErrors} onClick={() => setOnlyErrors(false)}>
                  全部
                </button>
                <button type="button" aria-pressed={onlyErrors} onClick={() => setOnlyErrors(true)}>
                  异常 <span className="mono">{errorCount}</span>
                </button>
              </div>
              <Button variant="ghost" size="xs" onClick={handleRefresh} title="刷新任务与后端状态" aria-label="刷新">
                <IconRefresh size={13} />
              </Button>
            </div>
          </div>

          <div className="queue-list" role="list">
            {loading && tasks.length === 0 ? (
              <div className="queue-empty">加载中…</div>
            ) : loadError ? (
              <div className="queue-empty">{loadError}</div>
            ) : visibleTasks.length === 0 ? (
              <div className="queue-empty">
                {onlyErrors ? '暂无异常解析记录' : '暂无真实解析记录'}
              </div>
            ) : (
              visibleTasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  className="queue-row"
                  aria-current={activeTask?.id === task.id ? 'true' : undefined}
                  onClick={() => setSelectedId(task.id)}
                >
                  <div className="queue-row__top">
                    <span className="queue-row__title">{task.title}</span>
                    <span className="queue-row__time mono">{formatTime(task.at)}</span>
                  </div>
                  <div className="queue-row__sub">
                    <span className="queue-row__platform">
                      <span className={`state-dot state--${task.state}`} aria-hidden />
                      <span>{task.platformName}</span>
                    </span>
                    <span className="queue-row__ms mono">{task.ms}ms</span>
                  </div>
                </button>
              ))
            )}
            {!loading && !loadError && tasks.length > 0 && hasMore ? (
              <div className="queue-more">
                <Button variant="ghost" size="xs" onClick={handleLoadMore} disabled={loadingMore}>
                  {loadingMore ? '加载中…' : `加载更多（当前 ${tasks.length} 条）`}
                </Button>
              </div>
            ) : !loading && !loadError && tasks.length > INITIAL_LIMIT ? (
              <div className="queue-more muted">
                {limit >= MAX_LIMIT && tasks.length >= MAX_LIMIT
                  ? `已显示最近 ${tasks.length} 条（上限 ${MAX_LIMIT}）`
                  : `已显示全部 ${tasks.length} 条记录`}
              </div>
            ) : null}
          </div>
        </section>

        <section className="detail-pane" aria-label="任务详情">
          {!activeTask ? (
            <div className="detail-empty">
              <span className="mono muted detail-empty__kicker">GET /admin/tasks</span>
              <strong className="detail-empty__title">等待首次解析请求</strong>
              <p className="detail-empty__desc">
                {loadError
                  ? loadError
                  : '后端已就绪。前往测试台或通过 API 密钥调用 POST /parse 后，真实解析记录会实时出现在这里。'}
              </p>
              <div className="detail-empty__action">
                <Button size="sm" onClick={() => { window.location.hash = '#/bench'; }}>
                  前往测试台
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="detail-head">
                <div className="detail-head__main">
                  <div className="detail-kicker">
                    <span className="mono">{activeTask.id}</span>
                    <span className="sep" aria-hidden>·</span>
                    <span className={`detail-state state-text--${activeTask.state}`}>
                      <span className={`state-dot state--${activeTask.state}`} aria-hidden />
                      {STATE_LABEL[activeTask.state]}
                    </span>
                    <span className="sep" aria-hidden>·</span>
                    <span className="mono muted">HTTP {activeTask.statusCode}</span>
                  </div>
                  <h2 className="detail-title">{activeTask.title}</h2>
                  <p className="detail-sub">
                    {activeTask.platformName} · {activeTask.author} · {formatTime(activeTask.at)}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={() => void copyLink()}>
                  {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                  {copied ? '已复制' : '复制链接'}
                </Button>
              </div>

              <div className="detail-stage">
                {activeTask.state === 'error' ? (
                  <div className="media-stage media-stage--error">
                    <div className="media-stage__icon">
                      <IconAlert size={20} />
                    </div>
                    <div className="media-stage__info">
                      <div className="media-stage__head">
                        <span className="mono media-stage__code">{activeTask.error ?? 'ERROR'}</span>
                        <span className="mono muted">HTTP {activeTask.statusCode}</span>
                      </div>
                      <p>{activeTask.errorMessage ?? '解析失败'}</p>
                    </div>
                  </div>
                ) : (
                  <div className="media-stage">
                    {currentAsset && !mediaFailed ? (
                      <div className="media-preview-wrap">
                        {currentAsset.type === 'video' ? (
                          <ProxiedVideo
                            className="media-preview"
                            src={currentAsset.url}
                            title={activeTask.title}
                            poster={currentAsset.coverUrl}
                            onError={() => setMediaFailed(true)}
                          />
                        ) : currentAsset.type === 'image' ? (
                          <ProxiedImage
                            className="media-preview"
                            src={currentAsset.url}
                            title={activeTask.title}
                            alt={activeTask.title}
                            onError={() => setMediaFailed(true)}
                          />
                        ) : null}
                        {activeAssets.length > 1 ? (
                          <div className="media-gallery" aria-label="图集/分 P 切换">
                            {activeAssets.map((asset, idx) => (
                              <button
                                key={`${asset.url}-${idx}`}
                                type="button"
                                className={`media-gallery__item ${idx === assetIndex ? 'is-active' : ''}`}
                                onClick={() => setAssetIndex(idx)}
                                title={`第 ${idx + 1} 项`}
                              >
                                {asset.type === 'image' ? (
                                  <img src={asset.url} alt="" referrerPolicy="no-referrer" />
                                ) : (
                                  <span className="mono">#{idx + 1}</span>
                                )}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="media-thumb" aria-hidden>
                        <span className="media-thumb__badge mono">{activeTask.media.kind}</span>
                        <span className="media-thumb__play">
                          <IconPlay size={18} />
                        </span>
                        {mediaFailed ? (
                          <span className="media-thumb__hint">直链已过期或受防盗链限制，无法在浏览器直接播放</span>
                        ) : null}
                        {activeTask.media.width && activeTask.media.height ? (
                          <span className="media-thumb__res mono">
                            {activeTask.media.width} × {activeTask.media.height}
                          </span>
                        ) : null}
                      </div>
                    )}
                    <div className="media-stage__meta">
                      <div className="media-stage__specs">
                        <strong>{activeTask.media.duration ?? '图文/媒体资源'}</strong>
                        {activeTask.media.size ? <span className="mono muted">{activeTask.media.size}</span> : null}
                      </div>
                      <div className="media-stage__line mono">
                        <span>
                          {activeTask.statusCode} OK · {activeAssets.length > 0 ? `${activeAssets.length} 个资源` : 'application/json'}
                        </span>
                        {currentAsset ? (
                          <a className="media-stage__link" href={currentAsset.url} target="_blank" rel="noreferrer">
                            新窗口打开直链
                          </a>
                        ) : (
                          <span>{activeTask.ms}ms</span>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <dl className="kv-list">
                  <div className="kv-row">
                    <dt>分享链接</dt>
                    <dd className="mono detail-url" title={activeTask.url}>
                      {activeTask.url}
                    </dd>
                  </div>
                  <div className="kv-row">
                    <dt>目标平台</dt>
                    <dd>
                      {activeTask.platformName} <span className="mono muted">{activeTask.platform}</span>
                    </dd>
                  </div>
                  <div className="kv-row">
                    <dt>解析通道</dt>
                    <dd className="mono">{activeTask.state === 'cached' ? 'cache' : activeTask.via}</dd>
                  </div>
                  <div className="kv-row">
                    <dt>响应耗时</dt>
                    <dd className="mono">{activeTask.ms}ms</dd>
                  </div>
                </dl>
              </div>

              <div className="detail-json">
                <div className="detail-json__head">
                  <span className="mono">POST /parse · 响应信封</span>
                  <span className="mono muted">{formatTime(activeTask.at)}</span>
                </div>
                <pre className="code-block code-block--compact">
                  {JSON.stringify(activeTask.response, null, 2)}
                </pre>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
