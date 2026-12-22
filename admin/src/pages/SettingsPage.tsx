import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@umami/react-zen';
import { HelpCircle } from 'lucide-react';
import { track } from '../lib/track';
import {
  fetchAdminSettings,
  updateAdminSettings,
  type AdminSettingsSnapshot,
  type AdminSettingsValues,
  type SettingSource,
} from '../lib/api';

const SOURCE_LABEL: Record<SettingSource, string> = {
  panel: '面板配置',
  env: '环境变量',
  default: '内置默认',
};

function SourceBadge({ source }: { source: SettingSource }) {
  return (
    <span
      className="mono muted"
      style={{
        fontSize: '11px',
        padding: '1px 6px',
        borderRadius: '4px',
        border: '1px solid var(--border-subtle, rgba(128,128,128,0.2))',
      }}
    >
      {SOURCE_LABEL[source]}
    </span>
  );
}

export function SettingsPage({
  previewMode = false,
}: {
  previewMode?: boolean;
  onRequestUnlock?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<AdminSettingsSnapshot | null>(null);
  const [form, setForm] = useState<AdminSettingsValues | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [priorityOpen, setPriorityOpen] = useState(false);
  const priorityRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!priorityOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (priorityRef.current && !priorityRef.current.contains(e.target as Node)) {
        setPriorityOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPriorityOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [priorityOpen]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchAdminSettings();
      setSnapshot(data);
      setForm({ ...data.settings });
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载系统设置失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, previewMode]);

  async function handleSave() {
    if (!form) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saved = await updateAdminSettings(form);
      setSnapshot(saved);
      setForm({ ...saved.settings });
      track('保存系统设置');
      setNotice('已保存并立即生效（持久化于服务端 data/settings.json）');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setSaving(false);
    }
  }

  function handleResetOverrides() {
    if (!snapshot) return;
    const e = snapshot.envDefaults;
    setForm({
      httpsProxy: e.httpsProxy,
      proxyYoutube: e.proxyYoutube,
      proxyInstagram: e.proxyInstagram,
      proxyTiktok: e.proxyTiktok,
      proxyTwitter: e.proxyTwitter,
      proxyXhs: e.proxyXhs,
      proxyXhsApi: '',
      proxyXhsAuth: '',
      mediaProxyEnabled: e.mediaProxyEnabled,
      mediaProxyConcurrency: e.mediaProxyConcurrency,
      proxySecret: '',
      requireApiKey: e.requireApiKey,
      browserFallback: e.browserFallback,
      igGraphqlDocId: e.igGraphqlDocId,
      douyinUifid: '',
      douyinTtwid: '',
    });
    track('恢复环境默认设置');
    setNotice('已填入环境变量/默认值，点击「保存设置」即可清除面板覆盖');
  }

  if (loading && !form) {
    return (
      <div className="page">
        <section className="sheet">
          <div style={{ padding: '40px 24px', textAlign: 'center' }} className="muted">
            正在加载系统设置...
          </div>
        </section>
      </div>
    );
  }

  if (!form || !snapshot) {
    return (
      <div className="page">
        <section className="sheet">
          <div style={{ padding: '40px 24px', textAlign: 'center' }} className="is-error">
            {error || '无法读取系统设置'}
          </div>
        </section>
      </div>
    );
  }

  const s = snapshot.sources;

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <section className="sheet">
        <div className="pane-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', position: 'relative' }} ref={priorityRef}>
            <span className="pane-bar__title">系统设置</span>
            <button
              type="button"
              aria-label="查看配置优先级说明"
              aria-expanded={priorityOpen}
              onClick={() => setPriorityOpen((v) => !v)}
              title="配置优先级说明"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '22px',
                height: '22px',
                borderRadius: '999px',
                border: '1px solid var(--border-subtle, rgba(128,128,128,0.28))',
                background: 'transparent',
                color: 'var(--text-muted, inherit)',
                cursor: 'pointer',
                padding: 0,
              }}
            >
              <HelpCircle size={13} />
            </button>
            {priorityOpen && (
              <div
                role="dialog"
                aria-label="配置优先级说明"
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  marginTop: '8px',
                  zIndex: 30,
                  width: '290px',
                  padding: '12px 14px',
                  borderRadius: '8px',
                  background: 'var(--surface-elevated, var(--bg-panel, #1e1e22))',
                  border: '1px solid var(--border-subtle, rgba(128,128,128,0.25))',
                  boxShadow: '0 8px 24px rgba(0,0,0,0.22)',
                  fontSize: '12px',
                  lineHeight: 1.6,
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: '4px' }}>配置生效优先级</div>
                <div className="muted">
                  <strong>面板配置</strong> &gt; <strong>环境变量</strong> &gt; <strong>内置默认</strong>
                </div>
                <div className="muted" style={{ marginTop: '4px' }}>
                  面板输入框留空保存时，会自动清除覆盖并回退到环境变量或内置默认值。
                </div>
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button variant="outline" size="sm" onClick={handleResetOverrides} disabled={previewMode || saving}>
              恢复环境默认
            </Button>
            <Button size="sm" onClick={handleSave} disabled={previewMode || saving}>
              {saving ? '保存中...' : '保存设置'}
            </Button>
          </div>
        </div>

        {(error || notice) && (
          <div
            style={{
              padding: '10px 16px',
              fontSize: '13px',
              borderBottom: '1px solid var(--border-subtle, rgba(128,128,128,0.16))',
            }}
            className={error ? 'is-error' : ''}
          >
            {error || notice}
          </div>
        )}

        <div style={{ padding: '20px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '20px' }}>
          {/* 1. 代理出口配置（海外统一 + 国内动态） */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <strong style={{ fontSize: '14px' }}>海外出站代理（HTTP 出口池）</strong>
              <p className="muted" style={{ fontSize: '12px', marginTop: '4px' }}>
                统一作用于 YouTube / Instagram / TikTok / X（国内平台不走这里）。支持逗号分隔多个代理自动轮换；可填快代理等海外隧道/固定 HTTP 代理。
              </p>
            </div>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>全局海外代理 (HTTPS_PROXY)</span>
                <SourceBadge source={s.httpsProxy} />
              </span>
              <input
                className="text-input mono"
                value={form.httpsProxy}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, httpsProxy: e.target.value })}
                placeholder="http://user:pass@host:port（留空则直连）"
              />
            </label>

            <div style={{ marginTop: '8px', paddingTop: '12px', borderTop: '1px solid var(--border-subtle, rgba(128,128,128,0.16))' }}>
              <strong style={{ fontSize: '14px' }}>国内解析出口代理（小红书、抖音、快手、B站、微博）</strong>
              <p className="muted" style={{ fontSize: '12px', marginTop: '4px' }}>
                解决云服务器机房 IP 被国内平台限流或风控。五个平台共用这一组动态提取 API（如快代理 1 分钟私密 IP，单 IP 缓存 45 秒），也可用固定 HTTP 代理；需要给单个平台单独配线路时，用 PROXY_&lt;平台&gt;_API 环境变量覆盖。
              </p>
            </div>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>国内代理提取 API (PROXY_XHS_API)</span>
                <SourceBadge source={s.proxyXhsApi} />
              </span>
              <input
                className="text-input mono"
                value={form.proxyXhsApi}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, proxyXhsApi: e.target.value })}
                placeholder="https://dps.kdlapi.com/api/getdps/..."
              />
            </label>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>国内代理认证 (PROXY_XHS_AUTH，user:pass)</span>
                <SourceBadge source={s.proxyXhsAuth} />
              </span>
              <input
                className="text-input mono"
                value={form.proxyXhsAuth}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, proxyXhsAuth: e.target.value })}
                placeholder="username:password（无账密留空）"
              />
            </label>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>国内固定 HTTP 代理 (PROXY_XHS，可选)</span>
                <SourceBadge source={s.proxyXhs} />
              </span>
              <input
                className="text-input mono"
                value={form.proxyXhs}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, proxyXhs: e.target.value })}
                placeholder="http://user:pass@host:port（优先于提取 API）"
              />
            </label>
          </div>

          {/* 2. 媒体中转与安全策略 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <strong style={{ fontSize: '14px' }}>媒体中转（/media）与安全策略</strong>
              <p className="muted" style={{ fontSize: '12px', marginTop: '4px' }}>
                /media 默认免配密钥即生效，用于 B 站 Referer 透传与 YouTube 同 IP 中转（流式透传不落盘）；其余平台直链不经过服务器。
              </p>
            </div>

            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0' }}>
              <span>
                <span className="field__label" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>启用 /media 流式中转</span>
                  <SourceBadge source={s.mediaProxyEnabled} />
                </span>
                <span className="muted" style={{ fontSize: '12px' }}>关闭后完全不消耗服务器下载带宽，B 站/YouTube 返回原直链</span>
              </span>
              <input
                type="checkbox"
                checked={form.mediaProxyEnabled}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, mediaProxyEnabled: e.target.checked })}
              />
            </label>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>/media 并发上限 (1–20)</span>
                <SourceBadge source={s.mediaProxyConcurrency} />
              </span>
              <input
                className="text-input mono"
                type="number"
                min={1}
                max={20}
                value={form.mediaProxyConcurrency}
                disabled={previewMode}
                onChange={(e) =>
                  setForm({
                    ...form,
                    mediaProxyConcurrency: Math.max(1, Math.min(20, Number(e.target.value) || 2)),
                  })
                }
              />
            </label>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>固定中转签名密钥 (PROXY_SECRET，可选)</span>
                <SourceBadge source={s.proxySecret} />
              </span>
              <input
                className="text-input mono"
                type="password"
                value={form.proxySecret}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, proxySecret: e.target.value })}
                placeholder="留空则每次启动自动生成随机密钥"
              />
            </label>

            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0' }}>
              <span>
                <span className="field__label" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>/parse 强制校验 API 密钥</span>
                  <SourceBadge source={s.requireApiKey} />
                </span>
                <span className="muted" style={{ fontSize: '12px' }}>建议保持开启，防止未授权方滥用解析与中转额度</span>
              </span>
              <input
                type="checkbox"
                checked={form.requireApiKey}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, requireApiKey: e.target.checked })}
              />
            </label>

            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: '6px 0' }}>
              <span>
                <span className="field__label" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>浏览器兜底开关 (BROWSER_FALLBACK)</span>
                  <SourceBadge source={s.browserFallback} />
                </span>
                <span className="muted" style={{ fontSize: '12px' }}>轻量镜像（未装 Chromium）建议保持关闭</span>
              </span>
              <input
                type="checkbox"
                checked={form.browserFallback}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, browserFallback: e.target.checked })}
              />
            </label>

            <label className="field">
              <span className="field__label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>Instagram GraphQL doc_id (IG_GRAPHQL_DOC_ID)</span>
                <SourceBadge source={s.igGraphqlDocId} />
              </span>
              <input
                className="text-input mono"
                value={form.igGraphqlDocId}
                disabled={previewMode}
                onChange={(e) => setForm({ ...form, igGraphqlDocId: e.target.value })}
                placeholder="留空则走纯 HTTP embed 兜底"
              />
            </label>
          </div>
        </div>
      </section>
    </div>
  );
}
