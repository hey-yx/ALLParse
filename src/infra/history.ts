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
const HOUR_MS = 3600_000;
const METRICS_RETENTION_DAYS = 90;
const METRICS_RETENTION_MS = METRICS_RETENTION_DAYS * 86400_000;
const MAX_DURATION_SAMPLES_PER_HOUR_PLATFORM = 200;

interface PlatformBucketStat {
  cached: number;
  live: number;
  error: number;
  durations: number[];
}

interface HourlyMetricBucket {
  /** 整点时间戳（毫秒） */
  hour: number;
  platforms: Record<string, PlatformBucketStat>;
}

function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test';
}

function defaultHistoryFile(): string | null {
  if (process.env.HISTORY_FILE) return resolve(process.env.HISTORY_FILE);
  if (isTestEnv()) return null;
  return resolve(process.cwd(), 'data/history.json');
}

function defaultMetricsFile(historyPath: string | null): string | null {
  if (process.env.METRICS_HISTORY_FILE) return resolve(process.env.METRICS_HISTORY_FILE);
  if (!historyPath) return null;
  if (historyPath.endsWith('history.json')) {
    return historyPath.replace(/history\.json$/, 'metrics-history.json');
  }
  return `${historyPath}.metrics.json`;
}

function hourStart(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

const CN_OFFSET_MS = 8 * HOUR_MS;

function formatBucketLabel(ts: number, range: RangeKey): string {
  // Alpine 精简镜像默认 UTC 且不含 tzdata，固定按东八区偏移格式化，确保图表与北京时间一致
  const d = new Date(ts + CN_OFFSET_MS);
  if (range === '24h') {
    return `${String(d.getUTCHours()).padStart(2, '0')}:00`;
  }
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
}

function cnDayEnd(ts: number): number {
  const shifted = ts + CN_OFFSET_MS;
  const dayStartShifted = Math.floor(shifted / 86400_000) * 86400_000;
  return dayStartShifted + 86400_000 - CN_OFFSET_MS;
}

function pushDurationSample(target: number[], ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (target.length < MAX_DURATION_SAMPLES_PER_HOUR_PLATFORM) {
    target.push(Math.round(ms));
    return;
  }
  // 超出采样上限时按随机替换，避免只保留最早的数据
  const replaceIdx = Math.floor(Math.random() * target.length);
  target[replaceIdx] = Math.round(ms);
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
  private hourlyBuckets = new Map<number, HourlyMetricBucket>();
  private fileOverride: string | null | undefined = undefined;
  private metricsFileOverride: string | null | undefined = undefined;

  private get filePath(): string | null {
    return this.fileOverride !== undefined ? this.fileOverride : defaultHistoryFile();
  }

  private get metricsFilePath(): string | null {
    if (this.metricsFileOverride !== undefined) return this.metricsFileOverride;
    return defaultMetricsFile(this.filePath);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const file = this.filePath;
    if (!file || !existsSync(file)) {
      this.entries = [];
    } else {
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

    this.hourlyBuckets.clear();
    const mFile = this.metricsFilePath;
    let metricsLoaded = false;
    if (mFile && existsSync(mFile)) {
      try {
        const parsed = JSON.parse(readFileSync(mFile, 'utf8'));
        if (Array.isArray(parsed)) {
          for (const raw of parsed as HourlyMetricBucket[]) {
            if (raw && typeof raw.hour === 'number' && raw.platforms && typeof raw.platforms === 'object') {
              this.hourlyBuckets.set(raw.hour, raw);
            }
          }
          metricsLoaded = true;
        }
      } catch (err) {
        logger.error({ file: mFile, err: String(err) }, 'metrics history file unreadable, rebuilding from history');
        try {
          renameSync(mFile, `${mFile}.corrupt-${Date.now()}`);
        } catch {}
      }
    }

    // 首次升级或指标文件缺失时，从现有 history.json 自动回填，避免老数据丢失
    if (!metricsLoaded && this.entries.length > 0) {
      for (const entry of this.entries) {
        this.addMetric(entry.at, entry.platform, entry.state, entry.ms);
      }
      this.pruneMetrics();
      this.persistMetrics();
    }
  }

  private addMetric(at: number, platform: string, state: TaskState, ms: number): void {
    const h = hourStart(at);
    let bucket = this.hourlyBuckets.get(h);
    if (!bucket) {
      bucket = { hour: h, platforms: {} };
      this.hourlyBuckets.set(h, bucket);
    }
    let stat = bucket.platforms[platform];
    if (!stat) {
      stat = { cached: 0, live: 0, error: 0, durations: [] };
      bucket.platforms[platform] = stat;
    }
    if (state === 'cached') {
      stat.cached += 1;
      pushDurationSample(stat.durations, ms);
    } else if (state === 'ok') {
      stat.live += 1;
      pushDurationSample(stat.durations, ms);
    } else {
      stat.error += 1;
    }
  }

  private pruneMetrics(now = Date.now()): void {
    const cutoff = hourStart(now - METRICS_RETENTION_MS);
    for (const hour of this.hourlyBuckets.keys()) {
      if (hour < cutoff) this.hourlyBuckets.delete(hour);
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

  private persistMetrics(): void {
    const file = this.metricsFilePath;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      const ordered = [...this.hourlyBuckets.values()].sort((a, b) => a.hour - b.hour);
      writeFileSync(tmp, JSON.stringify(ordered), 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      logger.error({ file, err: String(err) }, 'metrics history persist failed');
    }
  }

  private push(entry: ParseTaskRecord): void {
    this.entries.unshift(entry);
    if (this.entries.length > MAX_RECORDS) this.entries.length = MAX_RECORDS;
    this.persist();
    this.addMetric(entry.at, entry.platform, entry.state, entry.ms);
    this.pruneMetrics(entry.at);
    this.persistMetrics();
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
    const windowMs = range === '24h' ? 24 * HOUR_MS : range === '7d' ? 7 * 86400_000 : 30 * 86400_000;
    const bucketCount = range === '24h' ? 12 : range === '7d' ? 7 : 10;
    const stepMs = windowMs / bucketCount;
    const endAt = range === '24h' ? hourStart(now) + HOUR_MS : cnDayEnd(now);
    const startAt = endAt - windowMs;

    const buckets = Array.from({ length: bucketCount }, (_, i) => {
      const bucketEnd = startAt + (i + 1) * stepMs;
      const label = formatBucketLabel(bucketEnd, range);
      return { label, cached: 0, live: 0, error: 0 };
    });

    let cachedCount = 0;
    let liveCount = 0;
    let errorCount = 0;
    const durations: number[] = [];
    const platformTotals = new Map<string, { requests: number; durations: number[] }>();

    for (const [hour, hBucket] of this.hourlyBuckets) {
      if (hour < startAt || hour >= endAt) continue;
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((hour - startAt) / stepMs)));
      for (const [platform, stat] of Object.entries(hBucket.platforms)) {
        const cached = stat.cached ?? 0;
        const live = stat.live ?? 0;
        const error = stat.error ?? 0;
        buckets[idx]!.cached += cached;
        buckets[idx]!.live += live;
        buckets[idx]!.error += error;
        cachedCount += cached;
        liveCount += live;
        errorCount += error;
        if (stat.durations?.length) durations.push(...stat.durations);

        let pRow = platformTotals.get(platform);
        if (!pRow) {
          pRow = { requests: 0, durations: [] };
          platformTotals.set(platform, pRow);
        }
        pRow.requests += cached + live + error;
        if (stat.durations?.length) pRow.durations.push(...stat.durations);
      }
    }

    durations.sort((a, b) => a - b);
    const p95 =
      durations.length > 0
        ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))]!
        : 0;
    const okCount = cachedCount + liveCount;
    const total = okCount + errorCount;
    const cacheRate = total > 0 ? cachedCount / total : 0;
    const successRate = total > 0 ? okCount / total : 1;

    const registered = new Set(listAdapters().map((a) => a.platform));
    const breakers = breakerSnapshot();

    const platforms = ALL_PLATFORMS.map((platform) => {
      const pRow = platformTotals.get(platform);
      const requests = pRow?.requests ?? 0;
      const pDurations = pRow ? [...pRow.durations].sort((a, b) => a - b) : [];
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
        requests,
        share: total > 0 ? requests / total : 0,
        p95: pP95,
        status,
      };
    });

    const hint =
      range === '24h'
        ? '每 2 小时一个采样点（保留 90 天聚合指标）'
        : range === '7d'
          ? '按自然日聚合（保留 90 天）'
          : '每 3 天一个采样点（保留 90 天）';

    return {
      range,
      hint,
      buckets,
      totals: {
        total,
        cached: cachedCount,
        live: liveCount,
        error: errorCount,
        cacheRate,
        successRate,
        p95,
      },
      platforms,
    };
  }

  resetForTests(filePath: string | null = null, metricsFilePath?: string | null): void {
    this.fileOverride = filePath;
    this.metricsFileOverride = metricsFilePath;
    this.loaded = false;
    this.entries = [];
    this.hourlyBuckets.clear();
  }
}

export const historyStore = new HistoryStore();
