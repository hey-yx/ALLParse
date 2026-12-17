import { track } from '../lib/track';
import { useCallback, useEffect, useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@umami/react-zen';
import {
  createApiKey,
  fetchKeys,
  revokeApiKey,
  setSavedApiKey,
  type ApiKeyRow,
} from '../lib/api';
import { SCOPE_LABELS } from '../lib/docs';
import { num } from '../lib/format';
import { IconCheck, IconCopy, IconKey, IconPlus, IconTrash } from '../components/Icons';
import { CopyButton, writeClipboard } from '../components/ui';

const SCOPES = Object.keys(SCOPE_LABELS);

function formatDateTime(ts: number): string {
  const date = new Date(ts);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function KeysPage({
  previewMode = false,
  onRequestUnlock,
  onUseInBench,
}: {
  previewMode?: boolean;
  onRequestUnlock?: () => void;
  onUseInBench?: (secret: string) => void;
}) {
  const [rows, setRows] = useState<ApiKeyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftScopes, setDraftScopes] = useState<string[]>(['parse:read']);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [issued, setIssued] = useState<{ full: string; name: string } | null>(null);
  const [appliedToBench, setAppliedToBench] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyRow | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  async function copyRowKey(row: ApiKeyRow) {
    const value = row.secret ?? row.prefix;
    const ok = await writeClipboard(value);
    if (!ok) return;
    setCopiedId(row.id);
    window.setTimeout(() => {
      setCopiedId((current) => (current === row.id ? null : current));
    }, 1600);
  }

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const next = await fetchKeys();
      setRows(next);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '加载密钥列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setDraftName('');
    setDraftScopes(['parse:read']);
    setError('');
    setIssued(null);
    setAppliedToBench(false);
    setDialogOpen(true);
  }

  function closeDialog() {
    setDialogOpen(false);
    setIssued(null);
    setAppliedToBench(false);
  }

  function toggleScope(scope: string) {
    setDraftScopes((current) => (current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]));
  }

  async function handleCreate() {
    const name = draftName.trim();
    if (!name) {
      setError('给密钥起一个名字，便于之后区分调用方。');
      return;
    }
    if (draftScopes.length === 0) {
      setError('至少选择一个权限范围。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const created = await createApiKey(name, draftScopes);
      track('创建密钥', { 权限数: draftScopes.length });
      setRows((current) => [created.key, ...current]);
      setIssued({ full: created.secret, name: created.key.name });
      setSavedApiKey(created.secret);
      setAppliedToBench(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建密钥失败');
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmRevoke() {
    if (!revokeTarget) return;
    try {
      const updated = await revokeApiKey(revokeTarget.id);
      track('吊销密钥');
      setRows((current) => current.map((row) => (row.id === updated.id ? updated : row)));
      setRevokeTarget(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '吊销密钥失败');
      setRevokeTarget(null);
    }
  }

  return (
    <div className="page">
      <section className="sheet keys-sheet" aria-label="密钥列表">
        <div className="pane-bar">
          <span className="pane-bar__title">
            密钥列表 <span className="mono muted">{rows.length}</span>
          </span>
          <Button size="sm" onClick={openCreate} disabled={previewMode} title={previewMode ? '预览模式禁止新建密钥' : undefined}>
            <IconPlus size={14} />
            新建密钥
          </Button>
        </div>

        {previewMode && (
          <div className="sheet-banner">
            <span className="muted">当前为生产预览模式，禁止新建或吊销密钥；下方保留了带调用次数限制的体验密钥，可复制或直接去测试台使用。</span>
            {onRequestUnlock && (
              <Button variant="outline" size="xs" onClick={onRequestUnlock}>
                解锁完整模式
              </Button>
            )}
          </div>
        )}

        <div className="table-wrap">
          <table className="data-table keys-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>密钥前缀</th>
                <th className="col-scopes">权限</th>
                <th className="col-created">创建时间</th>
                <th className="col-last-used">最近使用</th>
                <th className="num col-calls">调用量</th>
                <th>状态</th>
                <th className="num">操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="muted" style={{ textAlign: 'center', padding: '32px 16px' }}>
                    加载中…
                  </td>
                </tr>
              ) : loadError ? (
                <tr>
                  <td colSpan={8} className="is-error" style={{ textAlign: 'center', padding: '32px 16px' }}>
                    {loadError}
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="muted" style={{ textAlign: 'center', padding: '32px 16px' }}>
                    暂无 API 密钥，点击右上角「新建密钥」生成后即可用于调用 POST /parse。
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const exhausted =
                    row.status === 'active' &&
                    typeof row.maxCalls === 'number' &&
                    row.maxCalls > 0 &&
                    row.calls >= row.maxCalls;
                  const usableSecret = row.status === 'active' && !exhausted ? row.secret : undefined;
                  return (
                    <tr key={row.id} className={row.status === 'revoked' || exhausted ? 'is-revoked' : ''}>
                      <td>
                        <span className="key-name" title={row.name}>
                          <IconKey size={13} className="key-name__icon" />
                          {row.name}
                        </span>
                      </td>
                      <td>
                        <button
                          type="button"
                          className={`prefix-copy ${copiedId === row.id ? 'is-copied' : ''}`}
                          onClick={() => void copyRowKey(row)}
                          title={row.secret ? '点击复制完整密钥' : '点击复制前缀（创建时未保存明文）'}
                          aria-label={row.secret ? `复制密钥 ${row.name}` : `复制前缀 ${row.name}`}
                        >
                          <span className="mono">{row.prefix}</span>
                          <span className="mono prefix-cell__mask">••••</span>
                          {copiedId === row.id ? (
                            <span className="prefix-copy__status">
                              <IconCheck size={12} />
                              <span>已复制</span>
                            </span>
                          ) : (
                            <IconCopy size={12} className="prefix-copy__icon" />
                          )}
                        </button>
                      </td>
                      <td className="col-scopes">
                        <span className="scope-text">{(row.scopes ?? []).map((scope) => SCOPE_LABELS[scope] ?? scope).join(' / ')}</span>
                      </td>
                      <td className="col-created muted">{formatDateTime(row.createdAt)}</td>
                      <td className="col-last-used muted">{row.lastUsedAt ? formatDateTime(row.lastUsedAt) : '尚未使用'}</td>
                      <td className="num col-calls">
                        {row.maxCalls != null ? `${num(row.calls ?? 0)} / ${num(row.maxCalls)}` : num(row.calls ?? 0)}
                      </td>
                      <td>
                        <span
                          className={`state-text ${
                            row.status === 'revoked' ? 'is-muted' : exhausted ? 'is-warn' : 'is-ok'
                          }`}
                        >
                          <span className="status-dot" aria-hidden />
                          {row.status === 'revoked' ? '已吊销' : exhausted ? '已耗尽' : '启用'}
                        </span>
                      </td>
                      <td className="num">
                        <span className="keys-actions">
                          {usableSecret && onUseInBench && (
                            <Button variant="outline" size="xs" onClick={() => onUseInBench(usableSecret)}>
                              去使用
                            </Button>
                          )}
                          {row.status === 'active' && !previewMode && (
                            <Button variant="ghost" size="xs" onClick={() => setRevokeTarget(row)}>
                              <IconTrash size={13} />
                              吊销
                            </Button>
                          )}
                          {!(usableSecret && onUseInBench) && !(row.status === 'active' && !previewMode) && (
                            <span className="muted">—</span>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <Dialog open={dialogOpen} onOpenChange={(open) => (open ? setDialogOpen(true) : closeDialog())}>
        <DialogContent className="dialog">
          {!issued ? (
            <>
              <DialogHeader>
                <DialogTitle>新建 API 密钥</DialogTitle>
                <DialogDescription>创建后持久化保存在服务端，完整密钥只在关闭前展示一次。</DialogDescription>
              </DialogHeader>

              <div className="dialog-form">
                <label className="field">
                  <span className="field__label">名称</span>
                  <input
                    className="text-input"
                    value={draftName}
                    onChange={(event) => {
                      setDraftName(event.target.value);
                      if (error) setError('');
                    }}
                    placeholder="如：生产-服务端直连"
                    autoFocus
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !submitting) void handleCreate();
                    }}
                  />
                </label>

                <div className="field">
                  <span className="field__label">权限范围</span>
                  <div className="scope-checks">
                    {SCOPES.map((scope) => {
                      const active = draftScopes.includes(scope);
                      return (
                        <button
                          key={scope}
                          type="button"
                          className="scope-check"
                          aria-pressed={active}
                          onClick={() => toggleScope(scope)}
                        >
                          <span className="mono">{scope}</span>
                          <span className="muted">{SCOPE_LABELS[scope]}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {error && <p className="field__error">{error}</p>}
              </div>

              <DialogFooter>
                <Button variant="outline" onClick={closeDialog}>
                  取消
                </Button>
                <Button onClick={() => void handleCreate()} disabled={submitting}>
                  {submitting ? '创建中…' : '创建密钥'}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>密钥已创建</DialogTitle>
                <DialogDescription>
                  「{issued.name}」仅在此时完整显示一次。已自动填入本地测试台密钥，可直接使用。
                </DialogDescription>
              </DialogHeader>

              <div className="issued-box">
                <code className="mono issued-box__secret">{issued.full}</code>
                <CopyButton value={issued.full} label="复制密钥" />
              </div>

              <DialogFooter>
                {appliedToBench && (
                  <span className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, marginRight: 'auto' }}>
                    <IconCheck size={13} /> 已设为测试台默认密钥
                  </span>
                )}
                <Button onClick={closeDialog}>完成</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(revokeTarget)} onOpenChange={(open) => !open && setRevokeTarget(null)}>
        <DialogContent className="dialog dialog--narrow">
          <DialogHeader>
            <DialogTitle>吊销密钥</DialogTitle>
            <DialogDescription>
              确认吊销「{revokeTarget?.name}」（<code className="mono">{revokeTarget?.prefix}••••</code>）？使用该密钥的请求会立即返回 401。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevokeTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => void confirmRevoke()}>
              确认吊销
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
