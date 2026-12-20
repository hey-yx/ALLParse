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
