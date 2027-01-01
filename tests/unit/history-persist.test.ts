import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historyStore } from '@/infra/history';

afterEach(() => historyStore.resetForTests(null));

test('损坏的历史文件被保留改名，而非被下次写入静默覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hist-'));
  const file = join(dir, 'h.json');
  writeFileSync(file, '[{"id":"a",');
  historyStore.resetForTests(file);
  historyStore.recordError('x', 'u', 'unknown', 400, 'E', 'm', 1);
  expect(readdirSync(dir).some((f) => f.includes('.corrupt-'))).toBe(true);
  expect(JSON.parse(require('node:fs').readFileSync(file, 'utf8'))).toHaveLength(1);
  expect(existsSync(`${file}.tmp`)).toBe(false);
});

test('历史目录不可写时 record 不抛错（不拖垮解析请求）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hist-'));
  chmodSync(dir, 0o500);
  historyStore.resetForTests(join(dir, 'sub', 'h.json'));
  expect(() => historyStore.recordError('x', 'u', 'unknown', 500, 'E', 'm', 1)).not.toThrow();
  expect(historyStore.listTasks()).toHaveLength(1);
  chmodSync(dir, 0o700);
});

test('同一 URL 后续解析成功时，自动删除该 URL 之前的错误记录（不影响其他 URL）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hist-'));
  const file = join(dir, 'h.json');
  historyStore.resetForTests(file);

  const okUrl = 'https://xhslink.com/o/4NohFztApzJ';
  const otherUrl = 'https://www.bilibili.com/video/BV1test';

  historyStore.recordError('e1', okUrl, 'xhs', 502, 'UPSTREAM_ERROR', '临时失败', 120);
  historyStore.recordError('e2', otherUrl, 'bilibili', 502, 'UPSTREAM_ERROR', '仍在失败', 150);
  historyStore.recordError('e3', ` ${okUrl} `, 'xhs', 500, 'INTERNAL', '再次失败', 80);

  historyStore.recordSuccess(
    's1',
    okUrl,
    {
      platform: 'xhs',
      id: 'note-1',
      kind: 'video',
      title: '测试笔记',
      author: { name: '作者' },
      assets: [{ type: 'video', url: 'https://cdn.example.com/v.mp4' }],
      tags: [],
      parsedAt: Math.floor(Date.now() / 1000),
      via: 'http',
    },
    false,
    95,
    { success: true },
  );

  const tasks = historyStore.listTasks();
  expect(tasks).toHaveLength(2);
  expect(tasks.map((t) => t.id)).toEqual(['s1', 'e2']);
  const persisted = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
  expect(persisted.map((t: { id: string }) => t.id)).toEqual(['s1', 'e2']);
});

test('首次升级缺失指标文件时从 history.json 自动回填，且 error 独立计数不混入 live', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hist-'));
  const file = join(dir, 'history.json');
  const metricsFile = join(dir, 'metrics-history.json');
  const now = Date.now();
  writeFileSync(
    file,
    JSON.stringify([
      {
        id: '1',
        at: now - 1000,
        platform: 'douyin',
        platformName: '抖音',
        url: 'https://v.douyin.com/a',
        title: 't',
        author: 'a',
        state: 'cached',
        statusCode: 200,
        ms: 50,
        via: 'cache',
        media: { kind: 'video' },
        response: {},
      },
      {
        id: '2',
        at: now - 2000,
        platform: 'xhs',
        platformName: '小红书',
        url: 'https://xhslink.com/b',
        title: 't',
        author: 'a',
        state: 'ok',
        statusCode: 200,
        ms: 300,
        via: 'http',
        media: { kind: 'video' },
        response: {},
      },
      {
        id: '3',
        at: now - 3000,
        platform: 'xhs',
        platformName: '小红书',
        url: 'https://xhslink.com/c',
        title: 'err',
        author: '—',
        state: 'error',
        statusCode: 502,
        ms: 120,
        via: '—',
        error: 'UPSTREAM_ERROR',
        errorMessage: 'err',
        media: { kind: 'error' },
        response: {},
      },
    ]),
  );

  historyStore.resetForTests(file, metricsFile);
  const snap = historyStore.buildMetrics('24h');
  expect(snap.totals.total).toBe(3);
  expect(snap.totals.cached).toBe(1);
  expect(snap.totals.live).toBe(1);
  expect(snap.totals.error).toBe(1);
  const bucketSum = snap.buckets.reduce(
    (acc, b) => ({ cached: acc.cached + b.cached, live: acc.live + b.live, error: acc.error + b.error }),
    { cached: 0, live: 0, error: 0 },
  );
  expect(bucketSum).toEqual({ cached: 1, live: 1, error: 1 });
  expect(existsSync(metricsFile)).toBe(true);
});

test('明细列表超过 500 条截断后，长期小时桶指标不丢失', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hist-'));
  const file = join(dir, 'history.json');
  const metricsFile = join(dir, 'metrics-history.json');
  historyStore.resetForTests(file, metricsFile);

  const makeResult = (i: number) => ({
    platform: 'douyin' as const,
    id: `v-${i}`,
    kind: 'video' as const,
    title: `t-${i}`,
    author: { name: 'a' },
    assets: [{ type: 'video' as const, url: `https://cdn.example.com/${i}.mp4` }],
    tags: [],
    parsedAt: Math.floor(Date.now() / 1000),
    via: 'http' as const,
  });

  for (let i = 0; i < 520; i += 1) {
    historyStore.recordSuccess(`s-${i}`, `https://v.douyin.com/${i}`, makeResult(i), i % 2 === 0, 100, {});
  }

  expect(historyStore.listTasks(1000)).toHaveLength(500);
  const snap = historyStore.buildMetrics('24h');
  expect(snap.totals.total).toBe(520);
  expect(snap.totals.cached).toBe(260);
  expect(snap.totals.live).toBe(260);
  expect(snap.totals.error).toBe(0);
});
