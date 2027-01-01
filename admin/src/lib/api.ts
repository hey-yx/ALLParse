function resolveDefaultApiBase(): string {
  if (typeof window !== 'undefined' && !import.meta.env.DEV) {
    if (window.location.pathname.startsWith('/allparse')) {
      return `${window.location.origin}/allparse/api`;
    }
  }
  return 'http://127.0.0.1:7777';
}

export const API_BASE =
  (import.meta.env.VITE_API_BASE as string | undefined)?.trim() || resolveDefaultApiBase();

const ACTIVE_KEY_STORAGE = 'allparse.active_api_key';
const ADMIN_TOKEN_STORAGE = 'allparse.admin_token';
const ADMIN_USER_STORAGE = 'allparse.admin_user';

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

export function getAdminToken(): string {
  try {
    return localStorage.getItem(ADMIN_TOKEN_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export function setAdminSession(token: string, username: string): void {
  try {
    if (token) {
      localStorage.setItem(ADMIN_TOKEN_STORAGE, token);
      localStorage.setItem(ADMIN_USER_STORAGE, username);
    } else {
      localStorage.removeItem(ADMIN_TOKEN_STORAGE);
      localStorage.removeItem(ADMIN_USER_STORAGE);
    }
  } catch {
    // ignore storage errors
  }
}

export function getAdminUsername(): string {
  try {
    return localStorage.getItem(ADMIN_USER_STORAGE) ?? 'admin';
  } catch {
    return 'admin';
  }
}

export function getSavedApiKey(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export function setSavedApiKey(key: string): void {
  try {
    const clean = key.trim();
    if (clean) localStorage.setItem(ACTIVE_KEY_STORAGE, clean);
    else localStorage.removeItem(ACTIVE_KEY_STORAGE);
  } catch {
    // ignore storage errors
  }
}

export interface ProbeResult {
  ok: boolean;
  status: number;
  statusText: string;
  ms: number;
  body: string;
  contentType: string;
  url: string;
  at: string;
}

function stringifyBody(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export async function callApi(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<ProbeResult> {
  const started = performance.now();
  const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), init?.timeoutMs ?? 15000);
  const { timeoutMs: _timeoutMs, ...rest } = init ?? {};

  try {
    const response = await fetch(url, { ...rest, signal: controller.signal });
    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();
    let body = text;
    if (contentType.includes('application/json') && text) {
      try {
        body = stringifyBody(JSON.parse(text));
      } catch {
        body = text;
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      ms: Math.round(performance.now() - started),
      body: body || '(空响应体)',
      contentType,
      url,
      at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const aborted = error instanceof DOMException && error.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      statusText: aborted ? '请求超时' : '网络错误',
      ms: Math.round(performance.now() - started),
      body: aborted
        ? `请求超过 15 秒未返回。确认后端已在 ${API_BASE} 启动。`
        : `无法连接 ${API_BASE}。原始错误：${message}`,
      contentType: 'text/plain',
      url,
      at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export interface BackendState {
  online: boolean;
  checking: boolean;
  latency: number | null;
  platformCount: number | null;
  version: string | null;
  status: string;
  checkedAt: string | null;
}

export async function readBackendState(): Promise<BackendState> {
  const at = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const health = await callApi('/health', { timeoutMs: 4000 });
  if (!health.ok) {
    return {
      online: false,
      checking: false,
      latency: health.ms,
      platformCount: null,
      version: null,
      status: health.statusText,
      checkedAt: at,
    };
  }
  const ready = await callApi('/ready', { timeoutMs: 4000 });
  let platformCount: number | null = null;
  let version: string | null = null;
  if (ready.ok) {
    try {
      const parsed = JSON.parse(ready.body) as { platforms?: number; version?: string };
      platformCount = typeof parsed.platforms === 'number' ? parsed.platforms : null;
      version = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
    } catch {
      platformCount = null;
      version = null;
    }
  }
  return {
    online: true,
    checking: false,
    latency: health.ms,
    platformCount,
    version,
    status: 'ok',
    checkedAt: at,
  };
}

export type TaskState = 'cached' | 'ok' | 'error';
export type RangeKey = '24h' | '7d' | '30d';

export interface ParseTask {
  id: string;
  at: number;
  platform: string;
  platformName: string;
  url: string;
  title: string;
  author: string;
  state: TaskState;
  statusCode: number;
  ms: number;
  via: string;
  error?: string;
  errorMessage?: string;
  media: {
    kind: string;
    width?: number;
    height?: number;
    duration?: string;
    size?: string;
  };
  response: unknown;
}

export interface Bucket {
  label: string;
  cached: number;
  live: number;
  error?: number;
}

export interface PlatformMetricRow {
  id: string;
  name: string;
  requests: number;
  share: number;
  p95: number;
  status: '正常' | '半开' | '降级' | '未注册';
}

export interface MetricsSnapshot {
  range: RangeKey;
  hint: string;
  buckets: Bucket[];
  totals: {
    total: number;
    cached: number;
    live: number;
    error?: number;
    cacheRate: number;
    successRate: number;
    p95: number;
  };
  platforms: PlatformMetricRow[];
}

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  secret?: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  calls: number;
  maxCalls?: number | null;
  status: 'active' | 'revoked';
}

export interface ConditionResult {
  expr: string;
  passed: boolean;
}

export interface ProbeSample {
  at: number;
  ok: boolean;
  status: number;
  ms: number;
  conditions: ConditionResult[];
}

export interface StatusEndpoint {
  id: string;
  name: string;
  group: string;
  method: 'GET' | 'POST';
  path: string;
  intervalSec: number;
  healthy: boolean;
  uptimePct: number;
  avgMs: number;
  lastMs: number;
  lastStatus: number;
  lastCheckedAt: number | null;
  lastConditions: ConditionResult[];
  history: ProbeSample[];
}

export interface AdminMe {
  username: string;
  expiresAt: number;
  mode: 'preview' | 'full';
  previewMode: boolean;
  canUnlock: boolean;
  previewEnvEnabled?: boolean;
  authRequired?: boolean;
}

export interface AdminCaptcha {
  captchaToken: string;
  image: string;
  expiresAt: number;
}

export async function fetchAdminCaptcha(): Promise<AdminCaptcha> {
  return fetchJson<AdminCaptcha>('/admin/captcha');
}

export async function loginAdmin(input: {
  username: string;
  password: string;
  captchaToken: string;
  captchaCode: string;
}): Promise<AdminMe & { token: string }> {
  const data = await fetchJson<AdminMe & { token: string }>('/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  setAdminSession(data.token, data.username);
  return data;
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getAdminToken();
  const headers = new Headers(init?.headers);
  if (token && !headers.has('authorization')) {
    headers.set('authorization', `Bearer ${token}`);
  }
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  const payload = (await res.json()) as { success: boolean; data: T; error?: { message?: string; code?: string } };
  if (res.status === 401 && path !== '/admin/login') {
    setAdminSession('', '');
    unauthorizedHandler?.();
  }
  if (!res.ok || !payload.success) {
    throw new Error(payload.error?.message ?? `请求失败 (${res.status})`);
  }
  return payload.data;
}



export function fetchAdminMe(): Promise<AdminMe> {
  return fetchJson<AdminMe>('/admin/me');
}

export async function unlockFullMode(password: string): Promise<AdminMe & { token: string }> {
  const data = await fetchJson<AdminMe & { token: string }>('/admin/unlock', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  setAdminSession(data.token, data.username);
  return data;
}

export async function lockPreviewMode(): Promise<AdminMe & { token: string }> {
  const data = await fetchJson<AdminMe & { token: string }>('/admin/lock', {
    method: 'POST',
  });
  setAdminSession(data.token, data.username);
  return data;
}

export async function logoutAdmin(): Promise<void> {
  try {
    await fetchJson('/admin/logout', { method: 'POST' });
  } catch {
    // ignore network failure on logout
  } finally {
    setAdminSession('', '');
  }
}

export function fetchStatus(): Promise<StatusEndpoint[]> {
  return fetchJson<StatusEndpoint[]>('/admin/status');
}

export function probeStatus(): Promise<StatusEndpoint[]> {
  return fetchJson<StatusEndpoint[]>('/admin/status/probe', { method: 'POST' });
}

export function fetchTasks(limit = 50): Promise<ParseTask[]> {
  return fetchJson<ParseTask[]>(`/admin/tasks?limit=${limit}`);
}

export function fetchMetrics(range: RangeKey): Promise<MetricsSnapshot> {
  return fetchJson<MetricsSnapshot>(`/admin/metrics?range=${range}`);
}

export function fetchKeys(): Promise<ApiKeyRow[]> {
  return fetchJson<ApiKeyRow[]>('/admin/keys');
}

export function createApiKey(name: string, scopes: string[]): Promise<{ key: ApiKeyRow; secret: string }> {
  return fetchJson<{ key: ApiKeyRow; secret: string }>('/admin/keys', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, scopes }),
  });
}

export function revokeApiKey(id: string): Promise<ApiKeyRow> {
  return fetchJson<ApiKeyRow>(`/admin/keys/${encodeURIComponent(id)}/revoke`, {
    method: 'POST',
  });
}

export type SettingSource = 'panel' | 'env' | 'default';

export interface AdminSettingsValues {
  httpsProxy: string;
  proxyYoutube: string;
  proxyInstagram: string;
  proxyTiktok: string;
  proxyTwitter: string;
  proxyXhs: string;
  proxyXhsApi: string;
  proxyXhsAuth: string;
  mediaProxyEnabled: boolean;
  mediaProxyConcurrency: number;
  proxySecret: string;
  requireApiKey: boolean;
  browserFallback: boolean;
  igGraphqlDocId: string;
  douyinUifid: string;
  douyinTtwid: string;
}

export interface AdminSettingsSnapshot {
  settings: AdminSettingsValues;
  sources: Record<keyof AdminSettingsValues, SettingSource>;
  envDefaults: {
    httpsProxy: string;
    proxyYoutube: string;
    proxyInstagram: string;
    proxyTiktok: string;
    proxyTwitter: string;
    proxyXhs: string;
    hasProxyXhsApiEnv: boolean;
    hasProxyXhsAuthEnv: boolean;
    mediaProxyEnabled: boolean;
    mediaProxyConcurrency: number;
    hasProxySecretEnv: boolean;
    requireApiKey: boolean;
    browserFallback: boolean;
    igGraphqlDocId: string;
    hasDouyinUifidEnv: boolean;
    hasDouyinTtwidEnv: boolean;
  };
}

export function fetchAdminSettings(): Promise<AdminSettingsSnapshot> {
  return fetchJson<AdminSettingsSnapshot>('/admin/settings');
}

export function updateAdminSettings(patch: Partial<AdminSettingsValues>): Promise<AdminSettingsSnapshot> {
  return fetchJson<AdminSettingsSnapshot>('/admin/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function signAdminMedia(url: string, title?: string): Promise<string> {
  if (!url) return url;
  try {
    const res = await fetchJson<{ url: string; proxied: boolean }>('/admin/media-sign', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, ...(title ? { title } : {}) }),
    });
    return res.url || url;
  } catch {
    return url;
  }
}
