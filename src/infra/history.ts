import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { breakerSnapshot } from '@/infra/channel-policy';
import { logger } from '@/infra/logger';
import { listAdapters } from '@/platforms/registry';
import type { ParseResult, Platform } from '@/types/platform';

export type TaskState = 'cached' | 'ok' | 'error';
export type RangeKey = '24h' | '7d' | '30d';

export interface ParseTaskRecord {
  id: string;
  at: number;
  platform: Platform | 'unknown';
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

const PLATFORM_NAMES: Record<string, string> = {
  douyin: '抖音',
  xhs: '小红书',
  kuaishou: '快手',
  bilibili: '哔哩哔哩',
  weibo: '微博',
  twitter: 'X',
  youtube: 'YouTube',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  unknown: '未知平台',
};

const ALL_PLATFORMS: Platform[] = [
  'douyin',
  'xhs',
  'kuaishou',
  'bilibili',
  'weibo',
  'twitter',
  'youtube',
  'instagram',
  'tiktok',
];

const MAX_RECORDS = 500;

function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test';
}

function defaultHistoryFile(): string | null {
  if (process.env.HISTORY_FILE) return resolve(process.env.HISTORY_FILE);
  if (isTestEnv()) return null;
  return resolve(process.cwd(), 'data/history.json');
}

function formatDuration(ms?: number): string | undefined {
  if (!ms || ms <= 0) return undefined;
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatSize(bytes?: number): string | undefined {
  if (!bytes || bytes <= 0) return undefined;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

class HistoryStore {
  private loaded = false;
  private entries: ParseTaskRecord[] = [];
  private fileOverride: string | null | undefined = undefined;

  private get filePath(): string | null {
    return this.fileOverride !== undefined ? this.fileOverride : defaultHistoryFile();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const file = this.filePath;
    if (!file || !existsSync(file)) {
      this.entries = [];
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      this.entries = Array.isArray(parsed) ? (parsed as ParseTaskRecord[]) : [];
    } catch (err) {
      // 文件损坏：保留原件供排查，再从空历史起步，避免下次 persist 静默覆盖
      logger.error({ file, err: String(err) }, 'history file unreadable, starting empty');
      try {
        renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {}
      this.entries = [];
    }
  }

  private persist(): void {
    const file = this.filePath;
    if (!file) return;
    // 写失败不能拖垮解析请求；tmp+rename 保证崩溃时不留半截 JSON
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries), 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      logger.error({ file, err: String(err) }, 'history persist failed');
    }
  }

  private push(entry: ParseTaskRecord): void {
    this.entries.unshift(entry);
    if (this.entries.length > MAX_RECORDS) this.entries.length = MAX_RECORDS;
    this.persist();
  }

  recordSuccess(
    id: string,
    url: string,
    result: ParseResult,
    cached: boolean,
    ms: number,
    envelope: unknown,
  ): void {
    this.ensureLoaded();
    // 同一链接后续重试成功：清理此前该链接的错误记录，避免历史里残留已恢复的噪音（全平台通用）
    const normalizedUrl = url.trim();
    if (normalizedUrl) {
      this.entries = this.entries.filter((e) => !(e.state === 'error' && e.url.trim() === normalizedUrl));
    }
    const first = result.assets[0];
    const entry: ParseTaskRecord = {
      id,
      at: Date.now(),
      platform: result.platform,
      platformName: PLATFORM_NAMES[result.platform] ?? result.platform,
      url,
      title: result.title || `${PLATFORM_NAMES[result.platform] ?? result.platform} ${result.id}`,
      author: result.author?.name || '—',
      state: cached ? 'cached' : 'ok',
      statusCode: 200,
      ms: Math.round(ms),
      via: cached ? 'cache' : result.via,
      media: {
        kind: result.kind,
        width: first?.width,
        height: first?.height,
        duration: formatDuration(first?.durationMs),
        size: formatSize(first?.size),
      },
      response: envelope,
    };
    this.push(entry);
  }

  recordError(
    id: string,
    url: string,
    platform: Platform | 'unknown',
    statusCode: number,
    code: string,
    message: string,
    ms: number,
  ): void {
    this.ensureLoaded();
    const entry: ParseTaskRecord = {
      id,
      at: Date.now(),
      platform,
      platformName: PLATFORM_NAMES[platform] ?? platform,
      url,
      title: message,
      author: '—',
      state: 'error',
      statusCode,
      ms: Math.round(ms),
      via: '—',
      error: code,
      errorMessage: message,
      media: { kind: 'error' },
      response: {
        success: false,
        data: null,
        error: { code, message },
      },
    };
    this.push(entry);
  }

  listTasks(limit = 50): ParseTaskRecord[] {
    this.ensureLoaded();
    return this.entries.slice(0, Math.max(1, Math.min(limit, MAX_RECORDS)));
  }

  buildMetrics(range: RangeKey) {
    this.ensureLoaded();
    const now = Date.now();
    const windowMs = range === '24h' ? 24 * 3600_000 : range === '7d' ? 7 * 86400_000 : 30 * 86400_000;
    const bucketCount = range === '24h' ? 12 : range === '7d' ? 7 : 10;
    const stepMs = windowMs / bucketCount;
    const startAt = now - windowMs;

    const inRange = this.entries.filter((e) => e.at >= startAt);
    const buckets = Array.from({ length: bucketCount }, (_, i) => {
      const bucketEnd = startAt + (i + 1) * stepMs;
      const d = new Date(bucketEnd);
      const label =
        range === '24h'
          ? `${String(d.getHours()).padStart(2, '0')}:00`
          : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
      return { label, cached: 0, live: 0 };
    });

    let cachedCount = 0;
    let liveCount = 0;
    let okCount = 0;
    const durations: number[] = [];

    for (const item of inRange) {
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((item.at - startAt) / stepMs)));
      if (item.state === 'cached') {
        buckets[idx]!.cached += 1;
        cachedCount += 1;
        okCount += 1;
        durations.push(item.ms);
      } else if (item.state === 'ok') {
        buckets[idx]!.live += 1;
        liveCount += 1;
        okCount += 1;
        durations.push(item.ms);
      } else {
        buckets[idx]!.live += 1;
      }
    }

    durations.sort((a, b) => a - b);
    const p95 =
      durations.length > 0
        ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]!
        : 0;
    const total = inRange.length;
    const cacheRate = total > 0 ? cachedCount / total : 0;
    const successRate = total > 0 ? okCount / total : 1;

    const registered = new Set(listAdapters().map((a) => a.platform));
    const breakers = breakerSnapshot();

    const platforms = ALL_PLATFORMS.map((platform) => {
      const rows = inRange.filter((item) => item.platform === platform);
      const pDurations = rows
        .filter((r) => r.state !== 'error')
        .map((r) => r.ms)
        .sort((a, b) => a - b);
      const pP95 =
        pDurations.length > 0
          ? pDurations[Math.min(pDurations.length - 1, Math.floor(pDurations.length * 0.95))]!
          : 0;
      const b = breakers.get(platform);
      let status: '正常' | '半开' | '降级' | '未注册' = '正常';
      if (!registered.has(platform)) status = '未注册';
      else if (b?.openedAt) status = '降级';
      else if (b && b.consecutiveFailures > 0) status = '半开';

      return {
        id: platform,
        name: PLATFORM_NAMES[platform] ?? platform,
        requests: rows.length,
        share: total > 0 ? rows.length / total : 0,
        p95: pP95,
        status,
      };
    });

    const hint =
      range === '24h' ? '每 2 小时一个采样点' : range === '7d' ? '按自然日聚合' : '每 3 天一个采样点';

    return {
      range,
      hint,
      buckets,
      totals: {
        total,
        cached: cachedCount,
        live: liveCount,
        cacheRate,
        successRate,
        p95,
      },
      platforms,
    };
  }

  resetForTests(filePath: string | null = null): void {
    this.fileOverride = filePath;
    this.loaded = false;
    this.entries = [];
  }
}

export const historyStore = new HistoryStore();
