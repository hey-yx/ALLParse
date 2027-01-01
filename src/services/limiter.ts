import { isPreviewModeEnabled } from '@/services/admin-auth';

/**
 * 限流与多级配额（按客户端 IP，滑动窗口）：
 * - 普通模式默认：30 次/分钟，小时/周不限；
 * - 预览模式（PREVIEW_MODE=true）默认：6 次/分钟、20 次/小时、60 次/周；
 * - 可通过环境变量覆盖：RATE_LIMIT_PER_MIN / RATE_LIMIT_PER_HOUR / RATE_LIMIT_PER_WEEK（0 = 不限）。
 * 反代（nginx 等）后 remote 是 127.0.0.1，客户端 IP 从 X-Real-IP 取。
 */

const DEFAULT_CAPACITY = 30;
const DEFAULT_PREVIEW_PER_MIN = 6;
const DEFAULT_PREVIEW_PER_HOUR = 20;
const DEFAULT_PREVIEW_PER_WEEK = 60;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;

function parseNonNegIntEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

export interface RateLimitConfig {
  perMin: number;
  perHour: number;
  perWeek: number;
}

export function effectiveRateLimitConfig(): RateLimitConfig {
  const preview = isPreviewModeEnabled();
  const perMinEnv = parseNonNegIntEnv('RATE_LIMIT_PER_MIN');
  const perHourEnv = parseNonNegIntEnv('RATE_LIMIT_PER_HOUR');
  const perWeekEnv = parseNonNegIntEnv('RATE_LIMIT_PER_WEEK');
  const perMin =
    perMinEnv !== undefined && perMinEnv > 0
      ? perMinEnv
      : preview
        ? DEFAULT_PREVIEW_PER_MIN
        : DEFAULT_CAPACITY;
  const perHour = perHourEnv !== undefined ? perHourEnv : preview ? DEFAULT_PREVIEW_PER_HOUR : 0;
  const perWeek = perWeekEnv !== undefined ? perWeekEnv : preview ? DEFAULT_PREVIEW_PER_WEEK : 0;
  return { perMin, perHour, perWeek };
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class IpRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private capacity = DEFAULT_CAPACITY,
    private refillPerMs = DEFAULT_CAPACITY / MINUTE_MS,
  ) {}

  /** 动态更新容量与速率（仅影响新桶与后续补给，无需重启重建） */
  setRate(capacity: number): void {
    this.capacity = Math.max(1, capacity);
    this.refillPerMs = this.capacity / MINUTE_MS;
  }

  /** 取一个令牌；false = 超限 */
  take(ip: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(ip) ?? { tokens: this.capacity, updatedAt: now };
    const elapsed = now - bucket.updatedAt;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
    bucket.updatedAt = now;

    if (bucket.tokens < 1) {
      this.buckets.set(ip, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(ip, bucket);

    // 空桶数量控制：只在不影响本次判定时惰性清理
    if (this.buckets.size > 10_000) {
      this.sweep(now);
    }
    return true;
  }

  private sweep(now: number): void {
    for (const [ip, b] of this.buckets) {
      if (b.tokens >= this.capacity) {
        this.buckets.delete(ip);
      } else {
        b.tokens = Math.min(this.capacity, b.tokens + (now - b.updatedAt) * this.refillPerMs);
        b.updatedAt = now;
        if (b.tokens >= this.capacity) this.buckets.delete(ip);
      }
    }
  }
}

export type LimitWindow = 'minute' | 'hour' | 'week';

export type RateLimitCheck =
  | { ok: true }
  | { ok: false; reason: LimitWindow; limit: number };

/**
 * 滑动窗口多级限流（分钟 / 小时 / 周）：
 * 三层同时校验，全部通过才写入时间戳，避免被某层拒绝时误消耗其他层的配额。
 */
export class SlidingWindowQuota {
  private readonly hits = new Map<string, number[]>();

  checkAndTake(ip: string, config: RateLimitConfig, now = Date.now()): RateLimitCheck {
    const retention = config.perWeek > 0 ? WEEK_MS : config.perHour > 0 ? HOUR_MS : MINUTE_MS;
    const raw = this.hits.get(ip);
    const list = raw ? raw.filter((t) => now - t < retention) : [];

    const checks: Array<[LimitWindow, number, number]> = [
      ['minute', MINUTE_MS, config.perMin],
      ['hour', HOUR_MS, config.perHour],
      ['week', WEEK_MS, config.perWeek],
    ];

    for (const [reason, windowMs, limit] of checks) {
      if (limit <= 0) continue;
      let count = 0;
      for (const t of list) {
        if (now - t < windowMs) count += 1;
      }
      if (count >= limit) {
        this.hits.set(ip, list);
        return { ok: false, reason, limit };
      }
    }

    list.push(now);
    this.hits.set(ip, list);

    if (this.hits.size > 10_000) {
      this.sweep(now, retention);
    }
    return { ok: true };
  }

  private sweep(now: number, retention: number): void {
    for (const [ip, list] of this.hits) {
      const kept = list.filter((t) => now - t < retention);
      if (kept.length === 0) this.hits.delete(ip);
      else this.hits.set(ip, kept);
    }
  }
}

export const ipRateLimiter = new IpRateLimiter();
export const parseQuota = new SlidingWindowQuota();

export function checkParseRateLimit(ip: string, now = Date.now()): RateLimitCheck {
  const cfg = effectiveRateLimitConfig();
  ipRateLimiter.setRate(cfg.perMin);
  if (!ipRateLimiter.take(ip, now)) {
    return { ok: false, reason: 'minute', limit: cfg.perMin };
  }
  return parseQuota.checkAndTake(ip, { perMin: 0, perHour: cfg.perHour, perWeek: cfg.perWeek }, now);
}

/**
 * 可信代理：同机回环 / 内网地址（1Panel nginx、docker 网桥都落在这里）。
 * 只有直连对端是可信代理时才采信转发头，否则公网客户端伪造 X-Real-IP / X-Forwarded-For
 * 就能给自己换新桶绕过限流。
 */
function isTrustedProxy(addr: string): boolean {
  // IPv4-mapped IPv6（::ffff:127.0.0.1）归一到 IPv4 再判
  const ip = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(ip)) return true;
  const m = /^172\.(\d{1,3})\./.exec(ip);
  if (m && +m[1]! >= 16 && +m[1]! <= 31) return true;
  // IPv6 ULA（fc00::/7）与链路本地（fe80::/10）
  return /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip);
}

/** X-Real-IP（反代注入）优先，其次 X-Forwarded-For 第一跳。转发头只在直连对端是可信代理时采信；
 * 对端地址拿不到（unix socket / 无 server）时按旧口径信头。 */
export function clientIp(
  headers: Headers,
  request: Request,
  server?: { requestIP(request: Request): unknown } | null,
): string {
  const info = server?.requestIP(request);
  const peer = info && typeof info === 'object' && 'address' in info ? String(info.address) : undefined;
  if (peer === undefined || isTrustedProxy(peer)) {
    const real = headers.get('x-real-ip');
    if (real) return real;
    const xff = headers.get('x-forwarded-for');
    if (xff) return xff.split(',')[0]!.trim();
  }
  return peer ?? 'unknown';
}
