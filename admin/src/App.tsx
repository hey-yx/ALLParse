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
import { PAGE_NAMES, track } from './lib/track';
import { ApiPage } from './pages/ApiPage';
import { KeysPage } from './pages/KeysPage';
import { LoginPage } from './pages/LoginPage';
import { WelcomeNotice } from './components/WelcomeNotice';
import { MetricsPage } from './pages/MetricsPage';
import { OverviewPage } from './pages/OverviewPage';
import { SettingsPage } from './pages/SettingsPage';
import { StatusPage } from './pages/StatusPage';
import { TestBenchPage } from './pages/TestBenchPage';
import {
  fetchAdminMe,
  getAdminUsername,
  lockPreviewMode,
  logoutAdmin,
  readBackendState,
  setSavedApiKey,
  setUnauthorizedHandler,
  unlockFullMode,
  type AdminMe,
  type BackendState,
} from './lib/api';
import {
  IconActivity,
  IconChart,
  IconCode,
  IconGithub,
  IconInbox,
  IconKey,
  IconLogout,
  IconMoon,
  IconRefresh,
  IconSettings,
  IconSun,
  IconTerminal,
} from './components/Icons';

const GITHUB_URL = 'https://github.com/hey-yx/ALLParse';

type PageKey = 'overview' | 'metrics' | 'status' | 'api' | 'keys' | 'bench' | 'settings';

const PAGES: Array<{
  key: PageKey;
  label: string;
  shortLabel: string;
  Icon: typeof IconInbox;
}> = [
  { key: 'overview', label: '解析工作台', shortLabel: '工作台', Icon: IconInbox },
  { key: 'metrics', label: '运行指标', shortLabel: '指标', Icon: IconChart },
  { key: 'status', label: '服务状态', shortLabel: '状态', Icon: IconActivity },
  { key: 'api', label: '接口文档', shortLabel: '接口', Icon: IconCode },
  { key: 'keys', label: 'API 密钥', shortLabel: '密钥', Icon: IconKey },
  { key: 'bench', label: '测试台', shortLabel: '测试', Icon: IconTerminal },
  { key: 'settings', label: '系统设置', shortLabel: '设置', Icon: IconSettings },
];

function readHash(): PageKey {
  const hashVal = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  if (PAGES.some((page) => page.key === hashVal)) return hashVal as PageKey;
  const pathVal = window.location.pathname.replace(/^\/+/, '').split('/')[0];
  return PAGES.some((page) => page.key === pathVal) ? (pathVal as PageKey) : 'overview';
}

function readTheme(): 'light' | 'dark' {
  const stored = localStorage.getItem('allparse.theme');
  if (stored === 'light' || stored === 'dark') return stored;
  return 'light';
}

function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden>
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5.2 3.2 1.8 8l3.4 4.8M10.8 3.2 14.2 8l-3.4 4.8M9 2.6 7 13.4" />
      </svg>
    </span>
  );
}

export default function App() {
  const [page, setPage] = useState<PageKey>(readHash);
  const [theme, setTheme] = useState<'light' | 'dark'>(readTheme);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [adminUser, setAdminUser] = useState<string>(getAdminUsername);
  const [session, setSession] = useState<AdminMe | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockLoading, setUnlockLoading] = useState(false);
  const [unlockError, setUnlockError] = useState('');
  const [backend, setBackend] = useState<BackendState>({
    online: false,
    checking: true,
    latency: null,
    platformCount: null,
    version: null,
    status: '检测中',
    checkedAt: null,
  });

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthed(false);
      setSession(null);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (authed !== null) return;
    let active = true;
    fetchAdminMe()
      .then((me) => {
        if (!active) return;
        setAdminUser(me.username);
        setSession(me);
        setAuthed(true);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
        setAuthed(false);
      });
    return () => {
      active = false;
    };
  }, [authed]);

  useEffect(() => {
    const onHash = () => setPage(readHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('allparse.theme', theme);
  }, [theme]);

  const refreshBackend = useCallback(async () => {
    setBackend((current) => ({ ...current, checking: true }));
    const next = await readBackendState();
    setBackend(next);
  }, []);

  useEffect(() => {
    void refreshBackend();
    const timer = window.setInterval(() => void refreshBackend(), 30000);
    return () => window.clearInterval(timer);
  }, [refreshBackend]);

  function navigate(next: PageKey) {
    track('切换页面', { 页面: PAGE_NAMES[next] ?? next });
    window.location.hash = `#/${next}`;
    setPage(next);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  async function handleLogout() {
    track('退出登录');
    await logoutAdmin();
    setSession(null);
    setAuthed(false);
  }

  function openUnlockDialog() {
    setUnlockPassword('');
    setUnlockError('');
    setUnlockOpen(true);
  }

  async function handleUnlockSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!unlockPassword) {
      setUnlockError('请输入非预览模式密码');
      return;
    }
    setUnlockLoading(true);
    setUnlockError('');
    try {
      const next = await unlockFullMode(unlockPassword);
      track('解锁完整模式', { 结果: '成功' });
      setSession(next);
      setUnlockOpen(false);
      setUnlockPassword('');
    } catch (err) {
      track('解锁完整模式', { 结果: '失败' });
      setUnlockError(err instanceof Error ? err.message : '解锁失败');
    } finally {
      setUnlockLoading(false);
    }
  }

  async function handleLockBack() {
    try {
      track('切回预览模式');
      const next = await lockPreviewMode();
      setSession(next);
    } catch {
      // ignore
    }
  }

  if (authed === null) {
    return (
      <>
        <div className="login-shell">
          <div className="muted" style={{ fontSize: 13 }}>验证会话中…</div>
        </div>
        <WelcomeNotice />
      </>
    );
  }

  if (!authed) {
    return (
      <>
        <LoginPage
          theme={theme}
          onToggleTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          onSuccess={(nextSession) => {
            setAdminUser(nextSession.username);
            setSession(nextSession);
            setAuthed(true);
            void refreshBackend();
          }}
        />
        <WelcomeNotice />
      </>
    );
  }

  const displayVersion = backend.version ?? __APP_VERSION__;
  const versionTitle =
    backend.version && backend.version !== __APP_VERSION__
      ? `后端 v${backend.version} · 前端构建 v${__APP_VERSION__}`
      : `v${displayVersion}`;

  return (
    <div className="shell">
      <aside className="rail">
        <div className="rail__head">
          <button className="rail__brand" onClick={() => navigate('overview')} aria-label="回到解析工作台">
            <BrandMark />
            <span className="rail__name">ALLParse</span>
            <span className="rail__ver mono" title={versionTitle}>v{displayVersion}</span>
          </button>
          <a
            className="rail-icon-link"
            href={GITHUB_URL}
            target="_blank"
            rel="noreferrer"
            aria-label="GitHub 仓库"
            title="GitHub 仓库"
          >
            <IconGithub size={14} />
          </a>
        </div>

        <nav className="rail__nav" aria-label="主导航">
          {PAGES.map((item) => {
            const Icon = item.Icon;
            return (
              <button
                key={item.key}
                className="rail__item"
                aria-current={page === item.key ? 'page' : undefined}
                onClick={() => navigate(item.key)}
              >
                <Icon size={16} className="rail__icon" />
                <span className="rail__label-main">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="rail__foot">
          <button
            className={`rail-status ${backend.online ? 'is-online' : backend.checking ? 'is-checking' : 'is-offline'}`}
            onClick={() => void refreshBackend()}
            title={backend.online ? `GET /health ${backend.latency ?? 0}ms · 点击重新检测` : '后端不可达 · 点击重新检测'}
          >
            <span className={`dot ${backend.online ? 'dot--ok' : backend.checking ? '' : 'dot--bad'}`} aria-hidden />
            <span className="rail-status__text">
              <span className="rail-status__label">
                {backend.checking && !backend.checkedAt
                  ? '检测中'
                  : backend.online
                    ? '后端在线'
                    : '后端离线'}
              </span>
              <span className="rail-status__meta mono">
                {backend.online ? `${backend.latency ?? 0}ms` : ':7777'}
              </span>
            </span>
            <IconRefresh size={12} className="rail-status__icon" />
          </button>

          <button
            className="rail-theme"
            onClick={() => {
              const nextTheme = theme === 'dark' ? 'light' : 'dark';
              track('切换主题', { 主题: nextTheme === 'dark' ? '深色' : '浅色' });
              setTheme(nextTheme);
            }}
            aria-label={theme === 'dark' ? '切换到浅色' : '切换到深色'}
            title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
          >
            {theme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />}
          </button>

          {session?.authRequired !== false && (
            <button
              className="rail-theme"
              onClick={() => void handleLogout()}
              aria-label={`退出登录 (${adminUser})`}
              title={`退出登录 (${adminUser})`}
            >
              <IconLogout size={14} />
            </button>
          )}
        </div>
      </aside>

      <div className="stage">
        <header className="mobile-head">
          <button className="mobile-brand" onClick={() => navigate('overview')} aria-label="回到解析工作台">
            <BrandMark />
            <span className="rail__name">ALLParse</span>
          </button>
          <div className="mobile-head__right">
            <button
              className={`mobile-status ${backend.online ? 'is-online' : backend.checking ? 'is-checking' : 'is-offline'}`}
              onClick={() => void refreshBackend()}
              aria-label={backend.online ? `后端在线 ${backend.latency ?? 0} 毫秒` : '后端未连接，点击重试'}
            >
              <span className={`dot ${backend.online ? 'dot--ok' : backend.checking ? '' : 'dot--bad'}`} aria-hidden />
              <span className="mono">{backend.online ? `${backend.latency ?? 0}ms` : '离线'}</span>
            </button>
            <a
              className="rail-theme"
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              aria-label="GitHub 仓库"
              title="GitHub 仓库"
            >
              <IconGithub size={14} />
            </a>
            <button
              className="rail-theme"
              onClick={() => {
                const nextTheme = theme === 'dark' ? 'light' : 'dark';
                track('切换主题', { 主题: nextTheme === 'dark' ? '深色' : '浅色' });
                setTheme(nextTheme);
              }}
              aria-label={theme === 'dark' ? '切换到浅色' : '切换到深色'}
            >
              {theme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />}
            </button>
            {session?.authRequired !== false && (
              <button
                className="rail-theme"
                onClick={() => void handleLogout()}
                aria-label={`退出登录 (${adminUser})`}
                title={`退出登录 (${adminUser})`}
              >
                <IconLogout size={14} />
              </button>
            )}
          </div>
        </header>

        <main className="stage__body">
          {(session?.previewMode || session?.previewEnvEnabled) && (
            <div className="preview-banner" role="status">
              <div className="preview-banner__info">
                <span
                  className={`dot ${session.previewMode ? 'dot--warn' : 'dot--ok'}`}
                  aria-hidden
                />
                <span className="muted">
                  {session.previewMode
                    ? '生产预览模式 · 仅可查看，禁止修改 API 密钥与系统设置'
                    : '已解锁完整管理模式 · 当前可执行密钥签发与系统配置'}
                </span>
              </div>
              <div className="preview-banner__actions">
                {session.previewMode ? (
                  session.canUnlock ? (
                    <Button variant="outline" size="xs" onClick={openUnlockDialog}>
                      解锁完整模式
                    </Button>
                  ) : (
                    <span className="mono muted preview-banner__readonly">只读</span>
                  )
                ) : (
                  <Button variant="ghost" size="xs" onClick={() => void handleLockBack()}>
                    切回预览模式
                  </Button>
                )}
              </div>
            </div>
          )}

          {page === 'overview' && <OverviewPage onRefresh={() => void refreshBackend()} />}
          {page === 'metrics' && <MetricsPage />}
          {page === 'status' && <StatusPage />}
          {page === 'api' && <ApiPage />}
          {page === 'keys' && (
            <KeysPage
              previewMode={Boolean(session?.previewMode)}
              onRequestUnlock={session?.canUnlock ? openUnlockDialog : undefined}
              onUseInBench={(secret) => {
                setSavedApiKey(secret);
                navigate('bench');
              }}
            />
          )}
          {page === 'bench' && <TestBenchPage />}
          {page === 'settings' && (
            <SettingsPage
              previewMode={Boolean(session?.previewMode)}
              onRequestUnlock={session?.canUnlock ? openUnlockDialog : undefined}
            />
          )}
        </main>
      </div>

      <Dialog open={unlockOpen} onOpenChange={setUnlockOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>解锁完整管理模式</DialogTitle>
            <DialogDescription>
              输入服务端配置的非预览模式密码（ADMIN_UNLOCK_PASSWORD），解锁后可创建/吊销 API 密钥并修改系统设置。
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleUnlockSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '8px' }}>
            <label className="field">
              <span className="field__label">非预览模式密码</span>
              <input
                className="text-input mono"
                type="password"
                autoFocus
                value={unlockPassword}
                onChange={(e) => setUnlockPassword(e.target.value)}
                placeholder="输入解锁密码"
              />
            </label>
            {unlockError && (
              <div className="is-error" style={{ fontSize: '13px' }}>
                {unlockError}
              </div>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setUnlockOpen(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={unlockLoading}>
                {unlockLoading ? '验证中...' : '确认解锁'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <nav className="mobile-tabs" aria-label="移动端导航">
        {PAGES.map((item) => {
          const Icon = item.Icon;
          return (
            <button
              key={item.key}
              className="mobile-tabs__item"
              aria-current={page === item.key ? 'page' : undefined}
              onClick={() => navigate(item.key)}
            >
              <Icon size={16} />
              <span>{item.shortLabel}</span>
            </button>
          );
        })}
      </nav>
      <WelcomeNotice />
    </div>
  );
}
