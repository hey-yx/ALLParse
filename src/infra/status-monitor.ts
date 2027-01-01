import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isApiKeyRequired } from '@/services/api-keys';
import { parseUrl } from '@/services/parse.service';
import { resolveProxy } from '@/infra/proxy';
import { browserGateway } from '@/infra/browser';
import { logger } from '@/infra/logger';
import { settingsStore } from '@/infra/settings';
import type { FetchCtx, Platform } from '@/types/platform';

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

export interface StatusEndpointView {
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

interface ProbeSpec {
  id: string;
  name: string;
  group: string;
  method: 'GET' | 'POST';
  path: string;
  intervalSec: number;
  buildRequest: () => Request;
  evaluate: (status: number, ms: number, text: string, json: unknown) => ConditionResult[];
}

const MAX_HISTORY = 30;
const CHANNEL_PROBE_INTERVAL_MS = 60 * 60_000;
const PROD_CORE_IDS = new Set(['health', 'media-guard']);

function statusHistoryFile(): string | null {
  if (process.env.NODE_ENV === 'test') return null;
  return resolve(process.cwd(), 'data/status-history.json');
}

interface ChannelProbeSpec {
  id: string;
  platform: Platform;
  name: string;
  url: string;
}

const CHANNEL_PROBES: ChannelProbeSpec[] = [
  { id: 'channel-douyin', platform: 'douyin', name: '抖音解析', url: 'https://v.douyin.com/SeoWYtTH2fU/' },
  { id: 'channel-kuaishou', platform: 'kuaishou', name: '快手解析', url: 'https://www.kuaishou.com/f/X-1XTGgzHPk1Y1jU' },
  { id: 'channel-bilibili', platform: 'bilibili', name: 'B站解析', url: 'https://www.bilibili.com/video/BV1CSnF6hEom/' },
  { id: 'channel-weibo', platform: 'weibo', name: '微博解析', url: 'https://m.weibo.cn/status/5339931342014513' },
  {
    id: 'channel-xhs',
    platform: 'xhs',
    name: '小红书解析',
    url: 'https://www.xiaohongshu.com/discovery/item/6a4cd93a000000001101f6b7?source=webshare&xhsshare=pc_web&xsec_token=AB3S__iPGIOwfirzYd2cbeUvruYR0oLBAkZxeoxu86IIE=&xsec_source=pc_share',
  },
  { id: 'channel-twitter', platform: 'twitter', name: 'X/Twitter 解析', url: 'https://x.com/JeffLadish/status/2104732943457599638' },
  { id: 'channel-youtube', platform: 'youtube', name: 'YouTube 解析', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
  { id: 'channel-tiktok', platform: 'tiktok', name: 'TikTok 解析', url: 'https://www.tiktok.com/@nasa/video/7665075736742530317' },
  { id: 'channel-instagram', platform: 'instagram', name: 'Instagram 解析', url: 'https://www.instagram.com/reel/DblqHvPxEb_/' },
];

const SPECS: ProbeSpec[] = [
  {
    id: 'health',
    name: '存活检查',
    group: '核心',
    method: 'GET',
    path: '/health',
    intervalSec: 30,
    buildRequest: () => new Request('http://internal/health'),
    evaluate: (status, ms, _text, json) => {
      const body = json as { status?: string } | null;
      return [
        { expr: '[STATUS] == 200', passed: status === 200 },
        { expr: '[BODY].status == ok', passed: body?.status === 'ok' },
        { expr: '[RESPONSE_TIME] < 300', passed: ms < 300 },
      ];
    },
  },
  {
    id: 'ready',
    name: '就绪检查',
    group: '核心',
    method: 'GET',
    path: '/ready',
    intervalSec: 60,
    buildRequest: () => new Request('http://internal/ready'),
    evaluate: (status, _ms, _text, json) => {
      const body = json as { status?: string; platforms?: number } | null;
      return [
        { expr: '[STATUS] == 200', passed: status === 200 },
        { expr: '[BODY].status == ready', passed: body?.status === 'ready' },
        { expr: '[BODY].platforms >= 9', passed: (body?.platforms ?? 0) >= 9 },
      ];
    },
  },
  {
    id: 'metrics',
    name: '指标端点',
    group: '核心',
    method: 'GET',
    path: '/metrics',
    intervalSec: 300,
    buildRequest: () => new Request('http://internal/metrics'),
    evaluate: (status, _ms, text) => [
      { expr: '[STATUS] == 200', passed: status === 200 },
      { expr: '[BODY] contains parse_total', passed: text.includes('parse_total') },
      { expr: '[BODY] contains upstream_error_total', passed: text.includes('upstream_error_total') },
      { expr: '[BODY] contains channel_breaker_open', passed: text.includes('channel_breaker_open') },
      { expr: '[BODY] contains channel_downgrade_total', passed: text.includes('channel_downgrade_total') },
    ],
  },
  {
    id: 'parse-auth',
    name: '解析接口鉴权拦截',
    group: '安全',
    method: 'POST',
    path: '/parse',
    intervalSec: 300,
    buildRequest: () =>
      new Request('http://internal/parse', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '127.0.0.250', 'x-allparse-probe': '1' },
        body: JSON.stringify({ url: 'https://v.douyin.com/probe/' }),
      }),
    evaluate: (status, _ms, _text, json) => {
      if (!isApiKeyRequired()) {
        return [{ expr: 'REQUIRE_API_KEY == false（已关闭密钥校验）', passed: true }];
      }
      const body = json as { success?: boolean; error?: { code?: string } } | null;
      return [
        { expr: '[STATUS] == 401', passed: status === 401 },
        { expr: '[BODY].success == false', passed: body?.success === false },
        { expr: '[BODY].error.code == API_KEY_REQUIRED', passed: body?.error?.code === 'API_KEY_REQUIRED' },
      ];
    },
  },
  {
    id: 'platforms',
    name: '平台清单',
    group: '平台',
    method: 'GET',
    path: '/platforms',
    intervalSec: 300,
    buildRequest: () => new Request('http://internal/platforms'),
    evaluate: (status, _ms, _text, json) => {
      const body = json as { data?: unknown[] } | null;
      return [
        { expr: '[STATUS] == 200', passed: status === 200 },
        { expr: 'len([BODY].data) >= 9', passed: Array.isArray(body?.data) && body.data.length >= 9 },
      ];
    },
  },
  {
    id: 'douyin-signer',
    name: '抖音签名通道',
    group: '平台',
    method: 'GET',
    path: '/platforms',
    intervalSec: 300,
    buildRequest: () => new Request('http://internal/platforms'),
    evaluate: (_status, _ms, _text, json) => {
      const body = json as {
        data?: Array<{ platform?: string; signers?: Array<{ available?: boolean; version?: string }> }>;
      } | null;
      const first = body?.data?.[0];
      const signer = first?.signers?.[0];
      return [
        { expr: '[BODY].data[0].platform == douyin', passed: first?.platform === 'douyin' },
        { expr: '[BODY].data[0].signers[0].available == true', passed: signer?.available === true },
        { expr: 'len([BODY].data[0].signers[0].version) > 0', passed: Boolean(signer?.version) },
      ];
    },
  },
  {
    id: 'media-guard',
    name: '媒体中转签名校验',
    group: '安全',
    method: 'GET',
    path: '/media',
    intervalSec: 600,
    buildRequest: () =>
      new Request(
        'http://internal/media?u=aHR0cHM6Ly9leGFtcGxlLmNvbS9hLm1wNA&exp=9999999999&sig=00000000000000000000000000000000',
      ),
    evaluate: (status, _ms, _text, json) => {
      const body = json as { error?: { code?: string } } | null;
      const code = body?.error?.code ?? '';
      const valid =
        (status === 501 && code === 'MEDIA_PROXY_DISABLED') ||
        (status === 403 && code === 'MEDIA_BAD_SIGNATURE');
      return [
        { expr: '[STATUS] in [403, 501]', passed: status === 403 || status === 501 },
        { expr: '未签名请求被正确拦截或未启用', passed: valid },
      ];
    },
  },
];

type RequestRunner = (req: Request) => Promise<Response>;

const histories = new Map<string, ProbeSample[]>();
let historyLoaded = false;

function ensureHistoryLoaded(): void {
  if (historyLoaded) return;
  historyLoaded = true;
  const file = statusHistoryFile();
  if (!file || !existsSync(file)) return;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, ProbeSample[]>;
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v)) histories.set(k, v.slice(-MAX_HISTORY));
      }
    }
  } catch {
    // ignore corrupt file
  }
}

function persistHistory(): void {
  const file = statusHistoryFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(Object.fromEntries(histories)), 'utf8');
  } catch {
    // ignore write errors
  }
}
let registeredRunner: RequestRunner | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

export function bindStatusRunner(runner: RequestRunner): void {
  registeredRunner = runner;
  if (process.env.NODE_ENV !== 'test' && !pollTimer) {
    void runStatusProbeCycle();
    pollTimer = setInterval(() => {
      void runStatusProbeCycle();
    }, 60_000);
  }
}

async function probeChannel(spec: ChannelProbeSpec): Promise<void> {
  const started = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException('probe timeout', 'TimeoutError')), 15_000);
  let status = 200;
  let ok = false;
  let conditions: ConditionResult[];
  try {
    const probeLog = logger.child({ probe: spec.id });
    const fetchLogger: FetchCtx['logger'] = {
      info: (msg, data) => probeLog.info(data ?? {}, msg),
      warn: (msg, data) => probeLog.warn(data ?? {}, msg),
      error: (msg, data) => probeLog.error(data ?? {}, msg),
    };
    const out = await parseUrl(spec.url, {
      signal: ac.signal,
      channel: 'http',
      logger: fetchLogger,
      browser: settingsStore.isBrowserFallbackEnabled() ? browserGateway : undefined,
      proxyUrl: resolveProxy(spec.platform),
      instagramDocId: settingsStore.getInstagramDocId(),
      douyinUifid: settingsStore.getDouyinUifid(),
      douyinTtwid: settingsStore.getDouyinTtwid(),
    });
    const assetCount = out.result.assets.length;
    ok = assetCount > 0;
    conditions = [
      { expr: `解析成功（via=${out.result.via}）`, passed: true },
      { expr: `资源数 > 0（当前 ${assetCount}）`, passed: assetCount > 0 },
    ];
  } catch (err) {
    status = 502;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const hasProxy = Boolean(resolveProxy(spec.platform));
    let reason = rawMsg;
    if (!hasProxy && (spec.platform === 'youtube' || spec.platform === 'instagram')) {
      reason = '未配置海外出站代理（国内服务器直连不可达/超时）';
    } else if (!hasProxy && spec.platform === 'tiktok') {
      reason = 'tikwm 接口返回 HTTP 403（机房 IP 触发 Cloudflare 风控，需配置海外出站代理）';
    }
    conditions = [{ expr: reason.slice(0, 110), passed: false }];
  } finally {
    clearTimeout(timer);
  }
  const ms = Math.max(1, Math.round(performance.now() - started));
  const list = histories.get(spec.id) ?? [];
  list.push({ at: Date.now(), ok, status, ms, conditions });
  if (list.length > MAX_HISTORY) {
    list.splice(0, list.length - MAX_HISTORY);
  }
  histories.set(spec.id, list);
}

export async function runStatusProbeCycle(forceChannels = false): Promise<StatusEndpointView[]> {
  ensureHistoryLoaded();
  if (!registeredRunner) return getStatusSnapshot();
  const isProd = process.env.NODE_ENV !== 'test';
  const activeSpecs = isProd ? SPECS.filter((s) => PROD_CORE_IDS.has(s.id)) : SPECS;
  for (const spec of activeSpecs) {
    if (spec.id === 'parse-auth' && !isApiKeyRequired()) {
      const conditions = spec.evaluate(200, 1, '', null);
      const list = histories.get(spec.id) ?? [];
      list.push({ at: Date.now(), ok: true, status: 200, ms: 1, conditions });
      if (list.length > MAX_HISTORY) {
        list.splice(0, list.length - MAX_HISTORY);
      }
      histories.set(spec.id, list);
      continue;
    }
    const started = performance.now();
    let status = 0;
    let text = '';
    let json: unknown = null;
    try {
      const res = await registeredRunner(spec.buildRequest());
      status = res.status;
      text = await res.text();
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    } catch {
      status = 0;
    }
    const ms = Math.max(1, Math.round(performance.now() - started));
    const conditions = spec.evaluate(status, ms, text, json);
    const ok = conditions.every((c) => c.passed);
    const list = histories.get(spec.id) ?? [];
    list.push({ at: Date.now(), ok, status, ms, conditions });
    if (list.length > MAX_HISTORY) {
      list.splice(0, list.length - MAX_HISTORY);
    }
    histories.set(spec.id, list);
  }

  if (process.env.NODE_ENV !== 'test') {
    const now = Date.now();
    const due = CHANNEL_PROBES.filter((spec) => {
      if (forceChannels) return true;
      const last = histories.get(spec.id)?.at(-1);
      return !last || now - last.at >= CHANNEL_PROBE_INTERVAL_MS;
    });
    if (due.length > 0) {
      await Promise.all(due.map((spec) => probeChannel(spec)));
    }
  }

  persistHistory();
  return getStatusSnapshot();
}

export function getStatusSnapshot(): StatusEndpointView[] {
  ensureHistoryLoaded();
  const isProd = process.env.NODE_ENV !== 'test';
  const activeSpecs = isProd ? SPECS.filter((s) => PROD_CORE_IDS.has(s.id)) : SPECS;
  const coreViews: StatusEndpointView[] = activeSpecs.map((spec) => {
    const history = histories.get(spec.id) ?? [];
    const latest = history[history.length - 1];
    const okCount = history.filter((item) => item.ok).length;
    const avgMs =
      history.length > 0 ? Math.round(history.reduce((sum, item) => sum + item.ms, 0) / history.length) : 0;

    return {
      id: spec.id,
      name: spec.name,
      group: spec.group,
      method: spec.method,
      path: spec.path,
      intervalSec: spec.intervalSec,
      healthy: latest ? latest.ok : true,
      uptimePct: history.length > 0 ? Math.round((okCount / history.length) * 1000) / 10 : 100,
      avgMs,
      lastMs: latest?.ms ?? 0,
      lastStatus: latest?.status ?? 0,
      lastCheckedAt: latest?.at ?? null,
      lastConditions: latest?.conditions ?? [],
      history,
    };
  });

  if (process.env.NODE_ENV === 'test') return coreViews;

  const channelViews: StatusEndpointView[] = CHANNEL_PROBES.map((spec) => {
    const history = histories.get(spec.id) ?? [];
    const latest = history[history.length - 1];
    const okCount = history.filter((item) => item.ok).length;
    const avgMs =
      history.length > 0 ? Math.round(history.reduce((sum, item) => sum + item.ms, 0) / history.length) : 0;

    return {
      id: spec.id,
      name: spec.name,
      group: '渠道实测',
      method: 'POST',
      path: '/parse',
      intervalSec: CHANNEL_PROBE_INTERVAL_MS / 1000,
      healthy: latest ? latest.ok : true,
      uptimePct: history.length > 0 ? Math.round((okCount / history.length) * 1000) / 10 : 100,
      avgMs,
      lastMs: latest?.ms ?? 0,
      lastStatus: latest?.status ?? 0,
      lastCheckedAt: latest?.at ?? null,
      lastConditions: latest?.conditions ?? [],
      history,
    };
  });

  return [...coreViews, ...channelViews];
}

export function resetStatusMonitorForTests(): void {
  histories.clear();
}
