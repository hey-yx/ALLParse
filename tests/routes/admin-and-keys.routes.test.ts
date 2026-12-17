import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createApp } from '@/bootstrap/app';
import { historyStore } from '@/infra/history';
import { apiKeyStore } from '@/services/api-keys';
import { parseCache } from '@/services/cache';
import { resetChannelPolicyForTests } from '@/infra/channel-policy';
import fixture from '../fixtures/douyin/aweme-video.json';

const app = createApp();
const realFetch = globalThis.fetch;
const prevRequireKey = process.env.REQUIRE_API_KEY;
const prevPreviewMode = process.env.PREVIEW_MODE;
const prevPreviewMaxCalls = process.env.PREVIEW_KEY_MAX_CALLS;

function stubDouyinFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/aweme/v1/web/aweme/detail/')) {
      return new Response(JSON.stringify(fixture), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
}

beforeEach(() => {
  apiKeyStore.resetForTests(null);
  historyStore.resetForTests(null);
  parseCache.resetForTests();
  resetChannelPolicyForTests();
  stubDouyinFetch();
  process.env.REQUIRE_API_KEY = 'true';
});

afterEach(() => {
  if (prevRequireKey === undefined) delete process.env.REQUIRE_API_KEY;
  else process.env.REQUIRE_API_KEY = prevRequireKey;
  if (prevPreviewMode === undefined) delete process.env.PREVIEW_MODE;
  else process.env.PREVIEW_MODE = prevPreviewMode;
  if (prevPreviewMaxCalls === undefined) delete process.env.PREVIEW_KEY_MAX_CALLS;
  else process.env.PREVIEW_KEY_MAX_CALLS = prevPreviewMaxCalls;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('API 密钥鉴权与管理端真实接口', () => {
  test('未带密钥调用 /parse 返回 401 API_KEY_REQUIRED', async () => {
    const res = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.9.0.1' },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099001' }),
      }),
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { success: boolean; error?: { code: string; message?: string } };
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe('API_KEY_REQUIRED');
    expect(body.error?.message).toContain('https://hey-yx.com/allparse');
  });

  test('创建密钥 → 调用 /parse 计次 → 吊销后拦截 → 查询真实任务与指标', async () => {
    // 1. 创建密钥
    const createRes = await app.handle(
      new Request('http://localhost/admin/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '测试生产密钥', scopes: ['parse:read'] }),
      }),
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      success: boolean;
      data: { key: { id: string; prefix: string; calls: number; status: string }; secret: string };
    };
    expect(created.success).toBe(true);
    expect(created.data.secret.startsWith('ak_live_')).toBe(true);

    // 2. 带密钥调用 /parse（成功）
    const parseRes = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${created.data.secret}`,
          'x-real-ip': '10.9.0.2',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099002' }),
      }),
    );
    expect(parseRes.status).toBe(200);

    // 3. 密钥调用计数 +1
    const listRes = await app.handle(new Request('http://localhost/admin/keys'));
    const listBody = (await listRes.json()) as {
      data: Array<{ id: string; calls: number; lastUsedAt: number | null; status: string }>;
    };
    expect(listBody.data[0]?.calls).toBe(1);
    expect(listBody.data[0]?.lastUsedAt).not.toBeNull();

    // 4. 真实任务列表与真实指标
    const tasksRes = await app.handle(new Request('http://localhost/admin/tasks'));
    const tasksBody = (await tasksRes.json()) as { data: Array<{ platform: string; state: string }> };
    expect(tasksBody.data.length).toBe(1);
    expect(tasksBody.data[0]?.platform).toBe('douyin');
    expect(tasksBody.data[0]?.state).toBe('ok');

    const metricsRes = await app.handle(new Request('http://localhost/admin/metrics?range=24h'));
    const metricsBody = (await metricsRes.json()) as {
      data: {
        totals: { total: number; live: number; cached: number };
        platforms: Array<{ id: string; requests: number }>;
      };
    };
    expect(metricsBody.data.totals.total).toBe(1);
    expect(metricsBody.data.totals.live).toBe(1);
    expect(metricsBody.data.platforms.find((p) => p.id === 'douyin')?.requests).toBe(1);

    // 5. 吊销密钥后再次调用应 401 API_KEY_INVALID
    const revokeRes = await app.handle(
      new Request(`http://localhost/admin/keys/${created.data.key.id}/revoke`, { method: 'POST' }),
    );
    expect(revokeRes.status).toBe(200);

    const blockedRes = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': created.data.secret,
          'x-real-ip': '10.9.0.3',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099003' }),
      }),
    );
    expect(blockedRes.status).toBe(401);
    const blockedBody = (await blockedRes.json()) as { error?: { code: string } };
    expect(blockedBody.error?.code).toBe('API_KEY_INVALID');
  });

  test('缺少 parse:read 权限的密钥返回 403 API_KEY_FORBIDDEN', async () => {
    const createRes = await app.handle(
      new Request('http://localhost/admin/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '仅中转密钥', scopes: ['media:proxy'] }),
      }),
    );
    const created = (await createRes.json()) as { data: { secret: string } };

    const res = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${created.data.secret}`,
          'x-real-ip': '10.9.0.4',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099004' }),
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code: string } };
    expect(body.error?.code).toBe('API_KEY_FORBIDDEN');
  });

  test('预览模式自动保留 3 个可复制体验密钥并限制单密钥调用次数', async () => {
    process.env.PREVIEW_MODE = 'true';
    process.env.PREVIEW_KEY_MAX_CALLS = '2';

    const listRes = await app.handle(new Request('http://localhost/admin/keys'));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      data: Array<{ id: string; secret?: string; maxCalls?: number | null; calls: number; status: string }>;
    };
    expect(listBody.data.length).toBe(3);
    const first = listBody.data[0]!;
    const second = listBody.data[1]!;
    expect(first.secret?.startsWith('ak_live_')).toBe(true);
    expect(first.maxCalls).toBe(2);

    // 使用第一个体验密钥调用 2 次（成功）
    for (let i = 0; i < 2; i++) {
      const okRes = await app.handle(
        new Request('http://localhost/parse', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${first.secret}`,
            'x-real-ip': '10.9.0.5',
          },
          body: JSON.stringify({ url: `https://www.douyin.com/video/730000000000009901${i}` }),
        }),
      );
      expect(okRes.status).toBe(200);
    }

    // 第 3 次达到上限，返回 429 RATE_LIMITED
    const limitRes = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${first.secret}`,
          'x-real-ip': '10.9.0.5',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099019' }),
      }),
    );
    expect(limitRes.status).toBe(429);
    const limitBody = (await limitRes.json()) as { error?: { code: string; message: string } };
    expect(limitBody.error?.code).toBe('RATE_LIMITED');
    expect(limitBody.error?.message).toContain('2/2');

    // 第二个体验密钥仍可正常使用
    const secondRes = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${second.secret}`,
          'x-real-ip': '10.9.0.6',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099020' }),
      }),
    );
    expect(secondRes.status).toBe(200);
  });

  test('创建带 maxCalls 限制的密钥在耗尽后拒绝继续调用', async () => {
    const createRes = await app.handle(
      new Request('http://localhost/admin/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '单次体验密钥', scopes: ['parse:read'], maxCalls: 1 }),
      }),
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      data: { key: { maxCalls?: number | null }; secret: string };
    };
    expect(created.data.key.maxCalls).toBe(1);

    const firstCall = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${created.data.secret}`,
          'x-real-ip': '10.9.0.7',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099030' }),
      }),
    );
    expect(firstCall.status).toBe(200);

    const secondCall = await app.handle(
      new Request('http://localhost/parse', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${created.data.secret}`,
          'x-real-ip': '10.9.0.7',
        },
        body: JSON.stringify({ url: 'https://www.douyin.com/video/7300000000000099031' }),
      }),
    );
    expect(secondCall.status).toBe(429);
  });
});
