import type { ParseResult } from '@/types/platform';
import { AppError } from '@/core/errors';
import { recordParseRetry } from '@/infra/metrics';
import {
  TRANSIENT_COOLDOWN_MS,
  hasDynamicProxy,
  invalidateDynamicProxy,
  resolveDynamicProxy,
  rotateProxy,
} from '@/infra/proxy';
import { recordHttpRiskControl, recordHttpSuccess } from '@/infra/channel-policy';
import { dispatch, matchAdapter } from '@/platforms/registry';
import { cacheKey, parseCache } from '@/services/cache';
import type { FetchCtx, MatchResult, PlatformAdapter, RawPayload } from '@/types/platform';

interface ParseOutcome {
  result: ParseResult;
  /** true = 缓存直接返回，未打上游 */
  cached: boolean;
}

/** 只重试瞬态网络层失败（网络抖动/上游 5xx）；重试风控=加重风控，重试 404=浪费 */
const RETRYABLE_CODES = new Set(['UPSTREAM_TIMEOUT', 'UPSTREAM_ERROR']);

/** 退避节奏（毫秒）：第 1 次重试前 500ms，第 2 次 1s（当前上限 1 次，留作节奏定义） */
const RETRY_BACKOFF_MS = [500, 1000];

/** 单次解析里动态提取代理最多轮换次数（避免把整段预算耗在抽盲盒上） */
const MAX_DYNAMIC_ROTATIONS = 2;

/** 动态代理慢节点淘汰阈值（毫秒）：成功但过慢的 IP 立即失效缓存，避免继续拖慢后续请求 */
export const SLOW_DYNAMIC_EGRESS_MS = 4_000;

/** 动态代理单次尝试超时（毫秒）：与 xhs 一致，避免单个卡死节点吃满外层 15s 预算 */
const DYNAMIC_ATTEMPT_TIMEOUT_MS = 5_000;

function withDynamicTimeout(ctx: FetchCtx): FetchCtx {
  if (!ctx.dynamicProxy) return ctx;
  return {
    ...ctx,
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(DYNAMIC_ATTEMPT_TIMEOUT_MS)]),
  };
}

/** 内层超时/取消（attemptSignal 超时、body 读取超时等）统一归一成 UPSTREAM_TIMEOUT，对外响应与历史记录口径一致 */
function normalizeFetchError(err: unknown): unknown {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return new AppError('UPSTREAM_TIMEOUT', '上游请求超时', { err: String(err).slice(0, 120) });
  }
  return err;
}

/**
 * adapter.fetch + 出口池换出口（全平台通用）：
 * - 平台按 IP 限流/风控（RATE_LIMITED / RISK_CONTROL）：当前出口长冷却（10m），换池里下一个健康出口重打；
 * - 出口超时或网络错误（UPSTREAM_TIMEOUT / UPSTREAM_ERROR / 内层 TimeoutError）：当前出口短冷却（2m），
 *   或失效动态代理缓存，换新出口立即重打；
 * - 没配代理或池里只有一个出口时直接抛（交给上层原有瞬态重试/报错逻辑）。
 */
async function fetchWithEgress(
  adapter: PlatformAdapter,
  input: MatchResult,
  url: URL,
  ctx: FetchCtx,
): Promise<RawPayload> {
  let dynamicRotations = 0;
  for (;;) {
    try {
      return await adapter.fetch(input, url, withDynamicTimeout(ctx));
    } catch (err) {
      const normalized = normalizeFetchError(err);
      if (ctx.signal.aborted) throw err;
      const ipBlocked =
        normalized instanceof AppError &&
        (normalized.code === 'RATE_LIMITED' || normalized.code === 'RISK_CONTROL');
      const netOrTimeout =
        normalized instanceof AppError &&
        (normalized.code === 'UPSTREAM_TIMEOUT' || normalized.code === 'UPSTREAM_ERROR');
      if (!ipBlocked && !netOrTimeout) throw normalized;

      if (ctx.proxyUrl) {
        if (ctx.dynamicProxy) {
          if (dynamicRotations >= MAX_DYNAMIC_ROTATIONS) throw normalized;
          dynamicRotations += 1;
          invalidateDynamicProxy(adapter.platform);
          const next = await resolveDynamicProxy(adapter.platform, ctx.signal);
          ctx.logger.warn('dynamic egress failed, rotating proxy', {
            platform: adapter.platform,
            code: normalized.code,
            attempt: dynamicRotations,
          });
          if (!next) throw normalized;
          ctx = { ...ctx, proxyUrl: next, dynamicProxy: true };
          continue;
        }
        const cooldownMs = ipBlocked ? undefined : TRANSIENT_COOLDOWN_MS;
        const next = rotateProxy(adapter.platform, ctx.proxyUrl, Date.now(), cooldownMs);
        if (!next) throw normalized;
        ctx.logger.warn('egress failed, rotating proxy', {
          platform: adapter.platform,
          code: normalized.code,
          reason: ipBlocked ? 'blocked' : 'timeout_or_error',
        });
        ctx = { ...ctx, proxyUrl: next };
        continue;
      }

      if (hasDynamicProxy(adapter.platform) && dynamicRotations < MAX_DYNAMIC_ROTATIONS) {
        dynamicRotations += 1;
        invalidateDynamicProxy(adapter.platform);
        // xhs adapter 自己取动态 IP；其他平台由编排层取好注入，adapter 只管用 ctx.proxyUrl
        if (adapter.platform !== 'xhs') {
          const next = await resolveDynamicProxy(adapter.platform, ctx.signal);
          if (next) ctx = { ...ctx, proxyUrl: next, dynamicProxy: true };
        }
        ctx.logger.warn('dynamic egress failed, invalidating and retrying', {
          platform: adapter.platform,
          code: normalized.code,
          attempt: dynamicRotations,
        });
        continue;
      }

      throw normalized;
    }
  }
}

/** 退避等待：受 ctx.signal 约束（15s 总上限到期立即放弃，不拖过请求时限） */
function backoff(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 解析编排：match（取缓存 key）→ 缓存/singleflight → dispatch（短链展开）→ fetch → parse。
 * 通道选择与降级在平台 adapter 内部声明；这里只管流程、缓存、瞬态重试与错误归一。
 */
export async function parseUrl(rawUrl: string, ctx: FetchCtx): Promise<ParseOutcome> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError('INVALID_URL', `无法解析的链接: ${rawUrl.slice(0, 120)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('INVALID_URL', '仅支持 http(s) 链接');
  }

  const adapter = matchAdapter(url);
  if (!adapter) {
    throw new AppError('UNSUPPORTED_PLATFORM', `无法识别的平台: ${url.hostname}`, { host: url.hostname });
  }
  const matched = adapter.match(url);
  if (!matched) {
    throw new AppError('INVALID_URL', `链接格式不属于 ${adapter.platform}`, {
      url: url.href,
    });
  }
  const key = cacheKey(matched.platform, matched.id, url.href);

  const { cached, result } = await parseCache.wrap(key, async () => {
    // 平台风控止血窗口：无兜底可用时刚命中风控后，窗口内所有请求直接 503，不撞上游
    //（重试风控=加重风控）。放 loader 开头：缓存/负缓存/singleflight 命中都还能正常返回，
    // 只拦真正要打上游的请求。有浏览器兜底时不拦——降级在 adapter 内部消化，BROWSER_FALLBACK
    // 开关切换后（off→on）窗口自动失效，立即恢复降级链。
    const risk = parseCache.getPlatformRisk(adapter.platform);
    if (!ctx.browser && risk) throw new AppError('RISK_CONTROL', risk.message);

    // 非 xhs 平台（国内四平台共用动态提取配置，或海外单独配了 PROXY_<P>_API）：
    // 在短链展开和 fetch 之前取好出口，adapter 全程用同一个 ctx.proxyUrl。
    // xhs 沿用 adapter 内部的动态提取与登录墙重试逻辑，不在这里预取。
    let runCtx = ctx;
    if (!runCtx.proxyUrl && adapter.platform !== 'xhs' && hasDynamicProxy(adapter.platform)) {
      const dynamicProxy = await resolveDynamicProxy(adapter.platform, runCtx.signal);
      if (dynamicProxy) runCtx = { ...runCtx, proxyUrl: dynamicProxy, dynamicProxy: true };
    }

    const dispatchStarted = Date.now();
    let dispatched: Awaited<ReturnType<typeof dispatch>>;
    try {
      dispatched = await dispatch(url, withDynamicTimeout(runCtx));
    } catch (err) {
      const normalized = normalizeFetchError(err);
      const netOrTimeout =
        normalized instanceof AppError &&
        (normalized.code === 'UPSTREAM_TIMEOUT' || normalized.code === 'UPSTREAM_ERROR');
      if (!netOrTimeout || ctx.signal.aborted || !runCtx.dynamicProxy) {
        throw normalized;
      }
      invalidateDynamicProxy(adapter.platform);
      const next = await resolveDynamicProxy(adapter.platform, runCtx.signal);
      runCtx.logger.warn('dynamic egress failed during dispatch, rotating proxy', {
        platform: adapter.platform,
        code: normalized.code,
      });
      if (!next) throw normalized;
      runCtx = { ...runCtx, proxyUrl: next, dynamicProxy: true };
      dispatched = await dispatch(url, withDynamicTimeout(runCtx));
    }
    const { adapter: finalAdapter, input, url: finalUrl } = dispatched;
    const started = Date.now();
    let payload;
    try {
      payload = await fetchWithEgress(finalAdapter, input, finalUrl, runCtx);
    } catch (err) {
      // 瞬态失败重试 1 次（指数退避）；RISK_CONTROL / CONTENT_* / INVALID_* 一律不重试
      const retryable = err instanceof AppError && RETRYABLE_CODES.has(err.code) && !runCtx.signal.aborted;
      if (!retryable) {
        // 真打了上游且最终风控：进熔断记账（半开态探针失败重新粘住）+ 平台止血窗口
        if (err instanceof AppError && err.code === 'RISK_CONTROL') {
          recordHttpRiskControl(finalAdapter.platform);
          parseCache.setPlatformRisk(finalAdapter.platform, err);
        }
        throw err;
      }
      runCtx.logger.warn('transient upstream error, retrying once', {
        platform: finalAdapter.platform,
        code: err.code,
      });
      recordParseRetry(finalAdapter.platform);
      await backoff(RETRY_BACKOFF_MS[0]!, runCtx.signal);
      try {
        payload = await fetchWithEgress(finalAdapter, input, finalUrl, runCtx);
      } catch (retryErr) {
        if (retryErr instanceof AppError && retryErr.code === 'RISK_CONTROL') {
          recordHttpRiskControl(finalAdapter.platform);
          parseCache.setPlatformRisk(finalAdapter.platform, retryErr);
        }
        throw retryErr;
      }
    }
    // 上游成功：只有 HTTP 主通道成功才清熔断计数（半开态探针试探成功 = 回到纯 HTTP）；
    // 浏览器兜底成功不清——L1 仍然是被风控状态，不能误清粘性
    if (payload.channel === 'http') recordHttpSuccess(finalAdapter.platform);
    const totalMs = Date.now() - dispatchStarted;
    // 动态代理慢节点淘汰：成功但整段（短链展开 + fetch）过慢的 IP 不再留在 45s 缓存里
    if (runCtx.dynamicProxy && payload.channel !== 'browser' && totalMs >= SLOW_DYNAMIC_EGRESS_MS) {
      invalidateDynamicProxy(finalAdapter.platform);
      runCtx.logger.warn('dynamic egress slow, invalidating cache', {
        platform: finalAdapter.platform,
        ms: totalMs,
        thresholdMs: SLOW_DYNAMIC_EGRESS_MS,
      });
    }
    const parsed = finalAdapter.parse(payload, input);
    // 短链 key 与展开后的稳定 id 不同：回填一份，长短链共享缓存
    const canonical = cacheKey(parsed.platform, parsed.id, finalUrl.href);
    if (canonical !== key) parseCache.set(canonical, parsed);
    runCtx.logger.info('parse done', {
      platform: parsed.platform,
      id: parsed.id,
      assets: parsed.assets.length,
      ms: Date.now() - started,
    });
    return parsed;
  });
  return { result, cached };
}
