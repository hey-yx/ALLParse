import { Elysia, t } from 'elysia';
import { ok } from '@/core/envelope';
import { parseUrl } from '@/services/parse.service';
import { browserGateway } from '@/infra/browser';
import { AppError } from '@/core/errors';
import { checkParseRateLimit, clientIp } from '@/services/limiter';
import { asFetchLogger, reqIdOf, requestLogger } from '@/infra/logger';
import { observeParseDuration, recordCacheHit, recordParse, recordUpstreamError } from '@/infra/metrics';
import { historyStore } from '@/infra/history';
import { apiKeyStore, extractApiKey, isApiKeyRequired } from '@/services/api-keys';
import { findPlatform } from '@/platforms/hosts';
import { proxyPool, resolveProxy } from '@/infra/proxy';
import { settingsStore } from '@/infra/settings';
import { signIpBoundLinks } from '@/services/media-proxy';
import type { FetchCtx, Platform } from '@/types/platform';

const OVERSEAS_PLATFORMS = new Set<Platform>(['youtube', 'instagram', 'tiktok', 'twitter']);

/** 浏览器兜底开关：默认开；BROWSER_FALLBACK=off 或管理台关闭时全平台纯 HTTP */
export function browserFallbackEnabled(): boolean {
  return settingsStore.isBrowserFallbackEnabled();
}

/** 解析通道上下文：pino 子 logger（带 requestId），浏览器能力由 infra 注入 */
const httpCtx = (request: Request, platform: Platform | null): FetchCtx => ({
  signal: AbortSignal.timeout(15_000),
  channel: 'http',
  // 需要浏览器的平台（小红书）从这里拿页面操作能力；平台包不见 puppeteer。
  // BROWSER_FALLBACK=off：不注入浏览器能力，风控走 503 如实报错（纯 HTTP 部署，
  // 免 Chrome 常驻内存；幂等读 env/settings）
  browser: browserFallbackEnabled() ? browserGateway : undefined,
  logger: asFetchLogger(requestLogger(request)),
  // 海外平台出站代理（管理台配置 > 环境变量，分平台 > 全局 HTTPS_PROXY）；
  // YouTube 直链绑 IP，/media 中转经 resolveProxy 同源取值；平台包不读 env
  proxyUrl: platform ? resolveProxy(platform) : undefined,
  // Instagram 匿名 GraphQL doc_id（轮换配置，平台包不读 env）；未配置时 IG adapter 给可懂报错
  instagramDocId: settingsStore.getInstagramDocId(),
  // 抖音 L2 签名通道身份（uifid 浏览器一次性铸造；ttwid 可选，缺省平台侧现铸）；平台包不读 env
  douyinUifid: settingsStore.getDouyinUifid(),
  douyinTtwid: settingsStore.getDouyinTtwid(),
});

const UPSTREAM_CODES = new Set(['UPSTREAM_ERROR', 'UPSTREAM_CHANGED', 'UPSTREAM_TIMEOUT', 'RISK_CONTROL']);

/** 错误路径的平台归因：match 层拿不到 platform，从域名尽力识别 */
function guessPlatform(rawUrl: string): Platform | null {
  try {
    return findPlatform(new URL(rawUrl));
  } catch {
    return null;
  }
}

/** 还原外部可见的请求基地址（兼容反向代理的 X-Forwarded-Proto / Host / X-Forwarded-Prefix 子路径） */
export function publicBaseUrl(request: Request): string {
  const url = new URL(request.url);
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(/:$/, '');
  const host = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || request.headers.get('host') || url.host;
  const prefix = (request.headers.get('x-forwarded-prefix') ?? '').trim().replace(/\/+$/, '');
  return `${proto}://${host}${prefix}`;
}

/** 分享口令常是「文案 + 链接 + 杂项」，取第一个 http(s) 链接并剥掉尾部标点 */
export function extractUrl(text: string): string {
  const m = text.match(/https?:\/\/[^\s\u4e00-\u9fff<>"'，。！？、）)】」』》〉〕]+/i);
  return m ? m[0].replace(/[.,;:!?)\]]+$/, '') : text.trim();
}

async function handleParse(
  rawInput: string,
  request: Request,
  server?: { requestIP(request: Request): unknown } | null,
): Promise<{ success: boolean; data: unknown; cached?: boolean }> {
  const isInternalProbe = request.headers.get('x-allparse-probe') === '1';
  const ip = clientIp(request.headers, request, server);
  if (!isInternalProbe) {
    // 先限流再鉴权扣次，防止超限请求白白消耗 API Key 额度
    const rl = checkParseRateLimit(ip);
    if (!rl.ok) {
      const label =
        rl.reason === 'week'
          ? `本周解析次数已达上限（${rl.limit} 次/周）`
          : rl.reason === 'hour'
            ? `本小时解析次数已达上限（${rl.limit} 次/小时）`
            : `请求过于频繁（限制 ${rl.limit} 次/分钟）`;
      throw new AppError('RATE_LIMITED', `${label}，请稍后再试`, {
        ip,
        reason: rl.reason,
        limit: rl.limit,
      });
    }
  }
  if (isApiKeyRequired()) {
    apiKeyStore.verifyAndTouch(extractApiKey(request), 'parse:read');
  }
  const rawUrl = extractUrl(rawInput);
  const ctx = httpCtx(request, guessPlatform(rawUrl));
  const startedAt = performance.now();
  const taskId = reqIdOf(request);
  try {
    // 缓存/singleflight 在 parseUrl 内部（cache.wrap 包住上游 fetch+parse）
    const { result, cached } = await parseUrl(rawUrl, ctx);
    const elapsed = performance.now() - startedAt;
    recordParse(result.platform, 'ok');
    observeParseDuration(result.platform, elapsed);
    if (cached) recordCacheHit();
    // 绑 IP 直链（googlevideo）改写为签名 /media 链接：必须在缓存之后（签名 600s TTL，进缓存会存死）；
    // 未配 PROXY_SECRET 或无绑 IP 直链时原样返回，直链主路径不受影响
    const out = signIpBoundLinks(result, publicBaseUrl(request));
    const response = { ...ok(out), cached };
    if (!isInternalProbe) {
      historyStore.recordSuccess(taskId, rawUrl, out, cached, elapsed, response);
    }
    return response;
  } catch (error) {
    const elapsed = performance.now() - startedAt;
    const guessed = guessPlatform(rawUrl);
    const platform = guessed ?? 'unknown';
    // 兜底：仍有裸 TimeoutError/AbortError 漏到这里时按 504 UPSTREAM_TIMEOUT 记账，与 onError 实际响应一致
    const rawTimeout =
      !(error instanceof AppError) &&
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError');
    const code = error instanceof AppError ? error.code : rawTimeout ? 'UPSTREAM_TIMEOUT' : 'INTERNAL';
    const status = error instanceof AppError ? error.httpStatus : rawTimeout ? 504 : 500;
    let finalError = rawTimeout ? new AppError('UPSTREAM_TIMEOUT', '上游请求超时') : error;
    if (
      guessed &&
      OVERSEAS_PLATFORMS.has(guessed) &&
      (code === 'UPSTREAM_ERROR' || code === 'UPSTREAM_TIMEOUT') &&
      proxyPool(guessed).length === 0
    ) {
      const hint = `（当前未配置海外出站代理，国内服务器请在管理台「系统设置」或 .env 中配置 HTTPS_PROXY / PROXY_${guessed.toUpperCase()}）`;
      const baseMsg = error instanceof Error ? error.message : '上游请求失败';
      finalError = new AppError(code, baseMsg.includes('海外出站代理') ? baseMsg : `${baseMsg}${hint}`, {
        ...(error instanceof AppError ? error.detail : undefined),
        missingProxy: true,
      });
    }
    const message = finalError instanceof Error ? finalError.message : '内部错误';
    recordParse(platform, code);
    observeParseDuration(platform, elapsed);
    if (UPSTREAM_CODES.has(code)) recordUpstreamError(platform, code);
    if (!isInternalProbe) {
      historyStore.recordError(taskId, rawUrl, platform, status, code, message, elapsed);
    }
    throw finalError;
  }
}

export const parseRoutes = new Elysia({ prefix: '/parse' })
  .post('/', ({ body, request, server }) => handleParse(body.url, request, server), {
    body: t.Object({ url: t.String({ minLength: 8 }) }),
  })
  .get('/', ({ query, request, server }) => handleParse(query.url, request, server), {
    query: t.Object({ url: t.String({ minLength: 8 }) }),
  });
