import { track } from '../lib/track';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@umami/react-zen';
import { API_BASE, callApi, fetchKeys, getSavedApiKey, setSavedApiKey, type ApiKeyRow } from '../lib/api';
import { PLATFORM_NAMES } from '../lib/docs';
import { IconAlert, IconArrowUpRight, IconLink, IconPlay } from '../components/Icons';
import { CopyButton, ProxiedImage, ProxiedVideo } from '../components/ui';

interface MediaAsset {
  type: string;
  url: string;
  expiresAt?: number;
  size?: number;
  width?: number;
  height?: number;
  durationMs?: number;
  coverUrl?: string;
  audioUrl?: string;
  partTitle?: string;
}

interface ParseData {
  platform: string;
  id: string;
  kind: string;
  title: string;
  description?: string;
  author?: { name?: string; id?: string; avatar?: string };
  assets?: MediaAsset[];
  via?: string;
  parsedAt?: number;
  expiresAt?: number;
}

interface ParseError {
  status: number;
  statusText: string;
  code: string;
  message: string;
  detail?: unknown;
  ms: number;
  raw: string;
}

const ERROR_HINTS: Record<string, string> = {
  INVALID_URL: '链接为空、短于 8 个字符，或不是合法 URL。',
  API_KEY_REQUIRED: '缺少 API 密钥。请先在「API 密钥」页创建并填入密钥。',
  API_KEY_INVALID: 'API 密钥无效或已吊销，请重新生成密钥。',
  API_KEY_FORBIDDEN: '当前密钥缺少 parse:read 权限。',
  UNSUPPORTED_PLATFORM: '域名不在支持的 9 个平台内。先到接口页的 /platforms 看清单。',
  UNSUPPORTED_CONTENT: '页面能打开，但内容类型不在解析范围。',
  CONTENT_NOT_FOUND: '内容已删除、仅自己可见，或分享链接已失效。',
  CONTENT_RESTRICTED: '内容受保护，需要登录或已限制访问。',
  AUTH_REQUIRED: '上游要求登录态，服务端当前没有可用凭据。',
  RISK_CONTROL: '上游风控拦截，稍后重试或换出口。',
  UPSTREAM_ERROR: '上游返回异常，服务端已记录。',
  UPSTREAM_CHANGED: '上游页面结构变了，解析器需要更新。',
  UPSTREAM_TIMEOUT: '上游超时。冷门或长视频更容易出现。',
  RATE_LIMITED: '已触发解析频率限制（分钟/小时/周配额），请稍后再试。',
  INTERNAL: '服务端未预期错误，查后端日志。',
};

const EXAMPLES = [
  { label: '抖音视频', url: 'https://v.douyin.com/iRNBho6u/' },
  { label: 'B 站视频', url: 'https://b23.tv/BV1GJ411x7h7' },
  { label: '小红书笔记', url: 'https://www.xiaohongshu.com/explore/65f2c1a0000000001203d8f4' },
];

function formatBytes(size?: number): string {
  if (!size) return '';
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)}MB`;
  if (size >= 1024) return `${(size / 1024).toFixed(0)}KB`;
  return `${size}B`;
}

function formatDuration(ms?: number): string {
  if (!ms) return '';
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function assetLabel(type: string): string {
  if (type === 'video') return '视频';
  if (type === 'image') return '图片';
  if (type === 'audio') return '音频';
  if (type === 'cover') return '封面';
  return type;
}

export function TestBenchPage() {
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState(getSavedApiKey);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ParseData | null>(null);
  const [cached, setCached] = useState(false);
  const [error, setError] = useState<ParseError | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [rawBody, setRawBody] = useState('');
  const [previewKeys, setPreviewKeys] = useState<ApiKeyRow[]>([]);

  const refreshPreviewKeys = useCallback(async (autoFillIfEmpty = false) => {
    try {
      const list = await fetchKeys();
      const usable = list.filter((row) => Boolean(row.secret) && row.status === 'active');
      setPreviewKeys(usable);
      if (autoFillIfEmpty && !getSavedApiKey()) {
        const firstAvailable = usable.find(
          (row) => row.maxCalls == null || row.maxCalls <= 0 || row.calls < row.maxCalls,
        );
        if (firstAvailable?.secret) {
          setApiKey(firstAvailable.secret);
          setSavedApiKey(firstAvailable.secret);
        }
      }
    } catch {
      // ignore fetch errors for preview key convenience
    }
  }, []);

  useEffect(() => {
    void refreshPreviewKeys(true);
  }, [refreshPreviewKeys]);

  const platformName = data ? PLATFORM_NAMES[data.platform] ?? data.platform : '';
  const assetCount = data?.assets?.length ?? 0;

  const expiresLabel = useMemo(() => {
    if (!data?.expiresAt) return '未提供';
    const date = new Date(data.expiresAt * 1000);
    return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }, [data?.expiresAt]);

  async function submit() {
    setLoading(true);
    setData(null);
    setError(null);
    setRawBody('');

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey.trim()) {
      headers.authorization = `Bearer ${apiKey.trim()}`;
    }

    const response = await callApi('/parse', {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: url.trim() }),
    });
    setElapsed(response.ms);

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      parsed = null;
    }

    if (response.ok) {
      const envelope = parsed as { success?: boolean; data?: ParseData; cached?: boolean } | null;
      if (envelope?.success && envelope.data) {
        setData(envelope.data);
        track('在线解析', { 结果: '成功', 平台: PLATFORM_NAMES[envelope.data.platform] ?? envelope.data.platform, 命中缓存: Boolean(envelope.cached) });
        setCached(Boolean(envelope.cached));
        setRawBody(response.body);
      } else {
        setError({
          status: response.status,
          statusText: response.statusText,
          code: 'INTERNAL',
          message: '响应成功但缺少 data 字段，按异常处理。',
          raw: response.body,
          ms: response.ms,
        });
      }
    } else {
      const envelope = parsed as { error?: { code?: string; message?: string; detail?: unknown } } | null;
      track('在线解析', { 结果: '失败', 错误码: envelope?.error?.code ?? String(response.status) });
      setError({
        status: response.status,
        statusText: response.statusText,
        code: envelope?.error?.code ?? (response.status === 0 ? 'CONNECT_FAILED' : 'INTERNAL'),
        message:
          envelope?.error?.message ??
          (response.status === 0 ? `无法连接 ${API_BASE}，确认 bun src/index.ts 已启动。` : response.body.slice(0, 240)),
        detail: envelope?.error?.detail,
        raw: response.body,
        ms: response.ms,
      });
      setRawBody(response.body);
    }
    setLoading(false);
    if (previewKeys.length > 0) {
      void refreshPreviewKeys(false);
    }
  }

  return (
    <div className="page">
      <div className="sheet split-sheet split-sheet--bench">
        <section className="bench-form" aria-label="解析请求">
          <div className="pane-bar">
            <span className="pane-bar__title">请求构造</span>
            <span className="mono muted">9 平台通用</span>
          </div>

          <div className="bench-form__body">
            <label className="field">
              <span className="field__label">API 密钥</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  className="text-input mono"
                  style={{ flex: 1, minWidth: 0 }}
                  value={apiKey}
                  onChange={(event) => {
                    const next = event.target.value;
                    setApiKey(next);
                    setSavedApiKey(next);
                  }}
                  placeholder="ak_live_…（在「API 密钥」页创建）"
                  spellCheck={false}
                  autoComplete="off"
                />
                {apiKey.trim() && <CopyButton value={apiKey.trim()} label="复制密钥" variant="outline" />}
              </div>
            </label>

            {previewKeys.length > 0 && (
              <div className="example-row" aria-label="可用体验密钥">
                <span className="example-row__label">体验密钥</span>
                {previewKeys.map((item) => {
                  const exhausted =
                    typeof item.maxCalls === 'number' && item.maxCalls > 0 && item.calls >= item.maxCalls;
                  const active = Boolean(item.secret && apiKey.trim() === item.secret);
                  const quotaText =
                    item.maxCalls != null ? `${item.calls}/${item.maxCalls}` : `${item.calls} 次`;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`example-link ${active ? 'is-active' : ''}`}
                      disabled={exhausted}
                      title={exhausted ? `${item.name} 已用完配额` : `填入 ${item.name}`}
                      onClick={() => {
                        if (!item.secret) return;
                        setApiKey(item.secret);
                        setSavedApiKey(item.secret);
                      }}
                    >
                      {item.name} · {quotaText}
                    </button>
                  );
                })}
              </div>
            )}

            <label className="field">
              <span className="field__label">分享链接</span>
              <input
                className="text-input text-input--lg"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://v.douyin.com/…"
                spellCheck={false}
                autoComplete="off"
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !loading) void submit();
                }}
              />
            </label>

            <div className="example-row">
              <span className="example-row__label">示例</span>
              {EXAMPLES.map((item) => (
                <button
                  key={item.label}
                  className="example-link"
                  onClick={() => setUrl(item.url)}
                  type="button"
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="bench-form__actions">
              <Button size="lg" onClick={() => void submit()} disabled={loading} className="bench-submit">
                <IconPlay size={14} />
                {loading ? '解析中…' : '开始解析'}
              </Button>
              <span className="bench-timeout mono muted">超时 15s</span>
            </div>

            <div className="bench-preview">
              <div className="detail-json__head">
                <span className="mono">POST /parse</span>
                <span className="mono muted">{API_BASE.replace(/^https?:\/\//, '')}</span>
              </div>
              <pre className="code-block code-block--compact">{`{\n  "url": "${url.trim() || 'https://…'}"\n}`}</pre>
            </div>
          </div>
        </section>

        <section className={`bench-result ${error ? 'is-error' : ''}`} aria-label="解析结果" aria-live="polite">
          <div className="pane-bar">
            <span className="pane-bar__title">解析回执</span>
            {data && (
              <div className="bench-result__meta">
                <span className="mono">{elapsed}ms</span>
                {cached && <span className="cache-flag">缓存命中</span>}
              </div>
            )}
            {error && <span className="resp-status is-error mono">{error.status || 'ERR'}</span>}
          </div>

          {!loading && !data && !error && (
            <div className="bench-ready">
              <div className="bench-ready__head">
                <IconLink size={16} />
                <span>等待请求 · 返回结构</span>
              </div>
              <dl className="kv-list">
                <div className="kv-row">
                  <dt className="mono">platform / kind</dt>
                  <dd className="muted">识别平台与媒体类型（video / album）</dd>
                </div>
                <div className="kv-row">
                  <dt className="mono">title / author</dt>
                  <dd className="muted">作品标题、作者昵称与 ID</dd>
                </div>
                <div className="kv-row">
                  <dt className="mono">assets[]</dt>
                  <dd className="muted">无水印直链、分辨率、时长与文件大小</dd>
                </div>
                <div className="kv-row">
                  <dt className="mono">expiresAt</dt>
                  <dd className="muted">直链有效期时间戳（Unix 秒）</dd>
                </div>
              </dl>
            </div>
          )}

          {loading && (
            <div className="bench-loading">
              <div className="skeleton skeleton--title" />
              <div className="skeleton skeleton--meta" />
              <div className="skeleton skeleton--row" />
              <div className="skeleton skeleton--row" />
              <div className="skeleton skeleton--row" />
              <p className="bench-loading__text">正在请求 /parse，等待后端返回…</p>
            </div>
          )}

          {data && !loading && (
            <div className="result-success">
              <div className="result-head">
                <div className="result-head__main">
                  <span className="result-platform">{platformName}</span>
                  <span className="result-kind">{data.kind === 'album' ? '图集' : data.kind === 'video' ? '视频' : '未知类型'}</span>
                  <span className="result-via mono">via={data.via ?? 'unknown'}</span>
                </div>
                <span className="result-count">{assetCount} 个资源</span>
              </div>

              <h3 className="result-title">{data.title || '（无标题）'}</h3>
              {data.description && data.description.trim() !== '-' && (
                <p className="result-desc">{data.description}</p>
              )}

              <dl className="result-meta">
                <div>
                  <dt>作者</dt>
                  <dd>
                    {data.author?.name ?? '未知'}
                    {data.author?.id && <span className="mono result-meta__id">{data.author.id}</span>}
                  </dd>
                </div>
                <div>
                  <dt>内容 ID</dt>
                  <dd className="mono">{data.id}</dd>
                </div>
                <div>
                  <dt>资源过期</dt>
                  <dd>{expiresLabel}</dd>
                </div>
              </dl>

              <div className="asset-list">
                {(data.assets ?? []).map((asset, index) => (
                  <div className="asset-row-wrap" key={`${asset.url}-${index}`}>
                    <div className="asset-row">
                      <span className="asset-row__index mono">{String(index + 1).padStart(2, '0')}</span>
                      <div className="asset-row__body">
                        <div className="asset-row__title">
                          <span className="asset-type">{assetLabel(asset.type)}</span>
                          {asset.partTitle && <span className="asset-row__part">{asset.partTitle}</span>}
                        </div>
                        <div className="asset-row__meta mono">
                          {asset.width && asset.height ? `${asset.width}×${asset.height}` : ''}
                          {asset.durationMs ? ` · ${formatDuration(asset.durationMs)}` : ''}
                          {asset.size ? ` · ${formatBytes(asset.size)}` : ''}
                        </div>
                        <div className="asset-row__url mono" title={asset.url}>
                          {asset.url}
                        </div>
                      </div>
                      <div className="asset-row__actions">
                        <CopyButton value={asset.url} compact label="复制直链" variant="outline" />
                        <a className="icon-button" href={asset.url} target="_blank" rel="noreferrer" aria-label="打开直链" title="打开直链">
                          <IconArrowUpRight size={14} />
                        </a>
                      </div>
                    </div>
                    {asset.type === 'video' ? (
                      <ProxiedVideo
                        className="asset-preview"
                        src={asset.url}
                        title={data.title}
                        poster={asset.coverUrl}
                      />
                    ) : asset.type === 'image' ? (
                      <ProxiedImage className="asset-preview" src={asset.url} title={data.title} alt={`${data.title}-${index + 1}`} />
                    ) : null}
                  </div>
                ))}
                {assetCount === 0 && <div className="asset-empty">后端返回了 0 个资源。</div>}
              </div>

              <details className="raw-block">
                <summary>查看原始响应</summary>
                <pre className="code-block">{rawBody}</pre>
              </details>
            </div>
          )}

          {error && !loading && (
            <div className="result-error">
              <div className="result-error__head">
                <IconAlert size={16} className="result-error__icon" />
                <span className="result-error__status mono">{error.status || 'ERR'}</span>
                <span className="result-error__code mono">{error.code}</span>
                <span className="result-error__ms mono">{error.ms}ms</span>
              </div>
              <p className="result-error__message">{error.message}</p>
              <p className="result-error__hint">
                {error.code === 'RATE_LIMITED' && error.message.includes('调用次数已达上限')
                  ? '当前密钥已用完配额，请切换到其他可用体验密钥或解锁完整模式新建密钥。'
                  : ERROR_HINTS[error.code] ?? '按状态码与错误码查接口文档。'}
              </p>
              {error.detail !== undefined && (
                <details className="raw-block">
                  <summary>错误详情</summary>
                  <pre className="code-block">{JSON.stringify(error.detail, null, 2)}</pre>
                </details>
              )}
              <details className="raw-block">
                <summary>原始响应</summary>
                <pre className="code-block">{error.raw}</pre>
              </details>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
