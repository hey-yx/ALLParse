import type { Platform } from '@/types/platform';
import { settingsStore } from '@/infra/settings';

/**
 * 出站代理解析：PROXY_<PLATFORM> 覆盖 → HTTPS_PROXY 兜底。
 * 只给海外平台用（youtube 等）；国内四平台保持直连，不走这里。
 * YouTube 直链绑 IP：解析（adapter fetch）与 /media 中转（fetchUpstream）必须拿到同一个值。
 * 代理串只认 http://（Bun proxy 选项不支持 socks5）；部署机别设 NO_PROXY（实测会拦掉显式 proxy）。
 *
 * 出口池：值可写成逗号分隔的多个代理（PROXY_INSTAGRAM=http://a:1,http://b:2）。
 * 解析被平台按 IP 限流/风控（RATE_LIMITED / RISK_CONTROL）时，该出口进入冷却，
 * 自动换池里下一个健康出口重试；冷却期内 resolveProxy 也不再返回它。
 * 单个代理（或不配）时行为与之前完全一致。
 */

/** 出口被限流/风控后的冷却时间：IG 这类按 IP 软封通常几分钟到几十分钟 */
const COOLDOWN_MS = 10 * 60_000;
/** 出口因超时/网络错误被轮换后的短冷却时间：避开当下坏节点但不长期封杀 */
export const TRANSIENT_COOLDOWN_MS = 2 * 60_000;

/** 代理串 → 冷却截止时间（ms）。进程级状态：冷却是对「出口 IP 的名声」的记忆，不绑平台 */
const cooling = new Map<string, number>();

/** 某平台配置的出口池（去重保序）；未配置返回空数组 = 直连 */
export function proxyPool(platform: Platform): string[] {
  const raw = settingsStore.getPlatformProxyRaw(platform);
  return [...new Set(raw.split(/[,\s]+/).filter(Boolean))];
}

const healthy = (p: string, now: number) => (cooling.get(p) ?? 0) <= now;

/** 当前应使用的出口：池里第一个不在冷却期的；全在冷却就退回池首（总比直连被封强） */
export function resolveProxy(platform: Platform, now = Date.now()): string | undefined {
  const pool = proxyPool(platform);
  return pool.find((p) => healthy(p, now)) ?? pool[0];
}

/** 标记 failed 出口进入冷却，返回池里另一个健康出口；没有可换的返回 undefined */
export function rotateProxy(
  platform: Platform,
  failed: string,
  now = Date.now(),
  cooldownMs = COOLDOWN_MS,
): string | undefined {
  cooling.set(failed, now + cooldownMs);
  return proxyPool(platform).find((p) => p !== failed && healthy(p, now));
}

/** 该平台是否配置了动态提取代理 API（如快代理私密 IP） */
export function hasDynamicProxy(platform: Platform): boolean {
  return Boolean(settingsStore.getDynamicProxyConfig(platform).apiUrl);
}

/** 测试用：清空冷却记忆 */
export function resetEgressForTests(): void {
  cooling.clear();
  dynamicCache.clear();
}

/** 动态提取代理缓存（如快代理 1 分钟私密 IP）：缓存 45s 避免超出 60s 有效期，并发请求共享同一 IP */
const DYNAMIC_TTL_MS = 45_000;
/** 按提取接口配置共享缓存：共用同一组配置的国内平台拿到同一个 IP，避免并发提取触发频控或互相覆盖 */
const dynamicCache = new Map<string, { proxy: string; expiresAt: number }>();
const dynamicInflight = new Map<string, Promise<string | undefined>>();

function dynamicConfigKey(platform: Platform): string | undefined {
  const { apiUrl, auth } = settingsStore.getDynamicProxyConfig(platform);
  if (!apiUrl) return undefined;
  return `${apiUrl}|${auth ?? ''}`;
}

export function invalidateDynamicProxy(platform: Platform): void {
  const key = dynamicConfigKey(platform);
  if (key) dynamicCache.delete(key);
}

export async function resolveDynamicProxy(platform: Platform, signal?: AbortSignal): Promise<string | undefined> {
  const { apiUrl, auth } = settingsStore.getDynamicProxyConfig(platform);
  if (!apiUrl) return undefined;
  const key = `${apiUrl}|${auth ?? ''}`;
  const cached = dynamicCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.proxy;
  }

  const existing = dynamicInflight.get(key);
  if (existing) return existing;

  const task = (async () => {
    try {
      const res = await fetch(apiUrl, { signal: signal ?? AbortSignal.timeout(5_000) });
      if (!res.ok) return undefined;
      const raw = (await res.text()).trim().split(/[\r\n,]+/)[0]?.trim() ?? '';
      if (!/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(raw)) return undefined;
      const proxy = auth ? `http://${auth}@${raw}` : `http://${raw}`;
      dynamicCache.set(key, { proxy, expiresAt: Date.now() + DYNAMIC_TTL_MS });
      return proxy;
    } catch {
      return undefined;
    } finally {
      dynamicInflight.delete(key);
    }
  })();

  dynamicInflight.set(key, task);
  return task;
}
