import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  TRANSIENT_COOLDOWN_MS,
  proxyPool,
  resolveDynamicProxy,
  resetEgressForTests,
  resolveProxy,
  rotateProxy,
} from '@/infra/proxy';
import { parseUrl } from '@/services/parse.service';
import { parseCache } from '@/services/cache';
import { metrics } from '@/infra/metrics';
import { resetChannelPolicyForTests } from '@/infra/channel-policy';
import { AppError } from '@/core/errors';
import { register } from '@/platforms/registry';
import { instagramAdapter } from '@/platforms/instagram/adapter';
import { xhsAdapter } from '@/platforms/xhs/adapter';
import { kuaishouAdapter } from '@/platforms/kuaishou/adapter';
import { douyinAdapter } from '@/platforms/douyin/adapter';
import { settingsStore } from '@/infra/settings';
import type { FetchCtx } from '@/types/platform';
import reelFixture from '../fixtures/instagram/graphql-reel.json';

const xhsVideoHtml = await Bun.file('tests/fixtures/xhs/note-video.html').text();
const kuaishouShareHtml = await Bun.file('tests/fixtures/kuaishou/share-page.html').text();

/** 出口池：多代理逗号分隔；平台按 IP 限流时冷却当前出口并自动换下一个 */

const A = 'http://proxy-a:1';
const B = 'http://proxy-b:2';
const C = 'http://proxy-c:3';
const realFetch = globalThis.fetch;
register(instagramAdapter);
register(xhsAdapter);
register(kuaishouAdapter);
register(douyinAdapter);

beforeEach(() => {
  delete process.env.PROXY_INSTAGRAM;
  delete process.env.HTTPS_PROXY;
  resetEgressForTests();
  parseCache.resetForTests();
  metrics.reset();
  resetChannelPolicyForTests();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.PROXY_INSTAGRAM;
  delete process.env.PROXY_XHS_API;
  delete process.env.PROXY_DOUYIN_API;
  delete process.env.PROXY_KUAISHOU_API;
  delete process.env.PROXY_WEIBO_API;
  delete process.env.PROXY_BILIBILI_API;
  delete process.env.HTTPS_PROXY;
  resetEgressForTests();
});

describe('proxy 出口池', () => {
  test('单代理 / 未配置：与旧行为一致', () => {
    expect(resolveProxy('instagram')).toBeUndefined();
    process.env.HTTPS_PROXY = A;
    expect(resolveProxy('instagram')).toBe(A);
    expect(rotateProxy('instagram', A)).toBeUndefined();
  });

  test('逗号/空白分隔、去重保序；PROXY_<PLATFORM> 优先于 HTTPS_PROXY', () => {
    process.env.HTTPS_PROXY = C;
    process.env.PROXY_INSTAGRAM = `${A}, ${B} ${A}`;
    expect(proxyPool('instagram')).toEqual([A, B]);
    expect(proxyPool('twitter')).toEqual([C]);
  });

  test('rotate：失败出口进冷却，resolve 不再返回它；全冷却时退回池首', () => {
    process.env.PROXY_INSTAGRAM = `${A},${B}`;
    const t = 1_000_000;
    expect(resolveProxy('instagram', t)).toBe(A);
    expect(rotateProxy('instagram', A, t)).toBe(B);
    expect(resolveProxy('instagram', t + 1)).toBe(B);
    expect(rotateProxy('instagram', B, t + 1)).toBeUndefined();
    expect(resolveProxy('instagram', t + 2)).toBe(A);
    // 冷却到期后恢复
    expect(resolveProxy('instagram', t + 11 * 60_000)).toBe(A);
  });
});

describe('parseUrl 换出口重试', () => {
  const makeCtx = (proxyUrl?: string): FetchCtx => ({
    signal: AbortSignal.timeout(15_000),
    channel: 'http',
    logger: { info() {}, warn() {}, error() {} },
    instagramDocId: 'doc',
    proxyUrl,
  });

  function stubIg(blockedProxies: string[]) {
    const used: string[] = [];
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
      const url = String(req instanceof Request ? req.url : req);
      if (url === 'https://www.instagram.com/') {
        return new Response('', { status: 200, headers: [['set-cookie', 'csrftoken=t; Path=/']] });
      }
      if (url.includes('/embed/')) {
        return new Response('', { status: 429 });
      }
      used.push(init?.proxy ?? '');
      if (blockedProxies.includes(init?.proxy ?? '')) {
        return new Response(
          '{"message":"Please wait a few minutes before you try again.","require_login":true}',
          {
            status: 401,
          },
        );
      }
      return new Response(JSON.stringify(reelFixture), { status: 200 });
    }) as typeof fetch;
    return used;
  }

  test('出口 A 被 IG 限流 → 自动换 B 成功，并记住 A 冷却', async () => {
    process.env.PROXY_INSTAGRAM = `${A},${B}`;
    const used = stubIg([A]);
    const { result } = await parseUrl(
      'https://www.instagram.com/reel/Cegress1/',
      makeCtx(resolveProxy('instagram')),
    );
    expect(result.platform).toBe('instagram');
    expect(used).toEqual([A, B]);
    expect(resolveProxy('instagram')).toBe(B);
  });

  test('池里全被限流：抛 RATE_LIMITED，每个出口只试一次', async () => {
    process.env.PROXY_INSTAGRAM = `${A},${B}`;
    const used = stubIg([A, B]);
    try {
      await parseUrl('https://www.instagram.com/reel/Cegress2/', makeCtx(resolveProxy('instagram')));
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).code).toBe('RATE_LIMITED');
    }
    expect(used).toEqual([A, B]);
  });

  test('单出口被限流：不换、直接抛（旧行为）', async () => {
    process.env.PROXY_INSTAGRAM = A;
    const used = stubIg([A]);
    try {
      await parseUrl('https://www.instagram.com/reel/Cegress3/', makeCtx(A));
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).code).toBe('RATE_LIMITED');
    }
    expect(used).toEqual([A]);
  });

  test('出口 A 超时/网络错误 → 短冷却 2m，立即换 B 成功', async () => {
    process.env.PROXY_INSTAGRAM = `${A},${B}`;
    const used: string[] = [];
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
      const url = String(req instanceof Request ? req.url : req);
      if (url === 'https://www.instagram.com/') {
        return new Response('', { status: 200, headers: [['set-cookie', 'csrftoken=t; Path=/']] });
      }
      if (url.includes('/embed/')) {
        throw new DOMException('embed timeout', 'TimeoutError');
      }
      used.push(init?.proxy ?? '');
      if (init?.proxy === A) {
        throw new DOMException('attempt timeout', 'TimeoutError');
      }
      return new Response(JSON.stringify(reelFixture), { status: 200 });
    }) as typeof fetch;

    const { result } = await parseUrl(
      'https://www.instagram.com/reel/CegressTimeout/',
      makeCtx(resolveProxy('instagram')),
    );
    expect(result.platform).toBe('instagram');
    expect(used).toEqual([A, B]);
    // A 在短冷却期内不会被选中
    expect(resolveProxy('instagram')).toBe(B);
    // 超过 2m 短冷却后 A 自动恢复（不必等 10m）
    expect(resolveProxy('instagram', Date.now() + TRANSIENT_COOLDOWN_MS + 1_000)).toBe(A);
  });

  test('rotate 支持自定义短冷却时间（TRANSIENT_COOLDOWN_MS）', () => {
    process.env.PROXY_INSTAGRAM = `${A},${B}`;
    const t = 2_000_000;
    expect(rotateProxy('instagram', A, t, TRANSIENT_COOLDOWN_MS)).toBe(B);
    expect(resolveProxy('instagram', t + TRANSIENT_COOLDOWN_MS - 1)).toBe(B);
    expect(resolveProxy('instagram', t + TRANSIENT_COOLDOWN_MS + 1)).toBe(A);
  });

  test('国内三平台（快手/B站/微博）共用小红书动态代理配置，抖音默认直连，PROXY_<PLATFORM>_API 可单独覆盖', () => {
    process.env.PROXY_XHS_API = 'http://shared.test/get';
    expect(settingsStore.getDynamicProxyConfig('douyin').apiUrl).toBeUndefined();
    expect(settingsStore.getDynamicProxyConfig('kuaishou').apiUrl).toBe('http://shared.test/get');
    expect(settingsStore.getDynamicProxyConfig('bilibili').apiUrl).toBe('http://shared.test/get');
    expect(settingsStore.getDynamicProxyConfig('weibo').apiUrl).toBe('http://shared.test/get');
    process.env.PROXY_DOUYIN_API = 'http://douyin.test/get';
    expect(settingsStore.getDynamicProxyConfig('douyin').apiUrl).toBe('http://douyin.test/get');
    expect(settingsStore.getDynamicProxyConfig('kuaishou').apiUrl).toBe('http://shared.test/get');
    delete process.env.PROXY_XHS_API;
    delete process.env.PROXY_DOUYIN_API;
  });

  test('动态代理超时/网络错误 → 失效缓存并拉新 IP 重试成功（XHS）', async () => {
    process.env.PROXY_XHS_API = 'http://dynamic.test/get';
    let apiCalls = 0;
    const usedProxies: string[] = [];
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
      const url = String(req instanceof Request ? req.url : req);
      if (url === 'http://dynamic.test/get') {
        apiCalls += 1;
        return new Response(apiCalls === 1 ? '1.1.1.1:8080' : '2.2.2.2:8080', { status: 200 });
      }
      usedProxies.push(init?.proxy ?? '');
      if (init?.proxy === 'http://1.1.1.1:8080') {
        throw new DOMException('attempt timeout', 'TimeoutError');
      }
      return new Response(xhsVideoHtml, { status: 200 });
    }) as typeof fetch;

    try {
      const { result } = await parseUrl(
        'https://www.xiaohongshu.com/explore/6aa0343c00000000270173b7?xsec_token=tok',
        makeCtx(undefined),
      );
      expect(result.platform).toBe('xhs');
      expect(apiCalls).toBe(2);
      expect(usedProxies).toEqual(['http://1.1.1.1:8080', 'http://2.2.2.2:8080']);
    } finally {
      delete process.env.PROXY_XHS_API;
    }
  });

  test('共用配置的平台共用同一个动态提取 IP（只调一次提取 API）', async () => {
    process.env.PROXY_XHS_API = 'http://shared-dynamic.test/get';
    let apiCalls = 0;
    globalThis.fetch = (async (_req: RequestInfo | URL, _init?: RequestInit & { proxy?: string }) => {
      apiCalls += 1;
      return new Response('1.1.1.1:8080', { status: 200 });
    }) as typeof fetch;

    const weiboProxy = await resolveDynamicProxy('weibo');
    const kuaishouProxy = await resolveDynamicProxy('kuaishou');
    expect(weiboProxy).toBe('http://1.1.1.1:8080');
    expect(kuaishouProxy).toBe(weiboProxy);
    expect(apiCalls).toBe(1);
  });

  test('国内其他平台共用动态代理：快手首次 IP 超时 → 换新 IP 成功', async () => {
    process.env.PROXY_XHS_API = 'http://dynamic.test/get';
    let apiCalls = 0;
    const usedProxies: string[] = [];
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
      const url = String(req instanceof Request ? req.url : req);
      if (url === 'http://dynamic.test/get') {
        apiCalls += 1;
        return new Response(apiCalls === 1 ? '1.1.1.1:8080' : '2.2.2.2:8080', { status: 200 });
      }
      usedProxies.push(init?.proxy ?? '');
      if (init?.proxy === 'http://1.1.1.1:8080') {
        throw new DOMException('attempt timeout', 'TimeoutError');
      }
      return new Response(kuaishouShareHtml, { status: 200 });
    }) as typeof fetch;

    try {
      const { result } = await parseUrl('https://www.kuaishou.com/short-video/3xabc', makeCtx(undefined));
      expect(result.platform).toBe('kuaishou');
      expect(apiCalls).toBe(2);
      expect(usedProxies).toEqual(['http://1.1.1.1:8080', 'http://2.2.2.2:8080']);
    } finally {
      delete process.env.PROXY_XHS_API;
    }
  });

  test('短链展开（dispatch）动态代理超时 → 失效缓存并换新 IP 重试成功（Douyin 显式配代理）', async () => {
    process.env.PROXY_DOUYIN_API = 'http://dynamic.test/get';
    let apiCalls = 0;
    const usedProxies: string[] = [];
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
      const url = String(req instanceof Request ? req.url : req);
      if (url === 'http://dynamic.test/get') {
        apiCalls += 1;
        return new Response(apiCalls === 1 ? '1.1.1.1:8080' : '2.2.2.2:8080', { status: 200 });
      }
      usedProxies.push(init?.proxy ?? '');
      if (url.includes('v.douyin.com')) {
        if (init?.proxy === 'http://1.1.1.1:8080') {
          throw new DOMException('head timeout', 'TimeoutError');
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'https://www.douyin.com/video/7595155770292243738' },
        });
      }
      return new Response(
        JSON.stringify({
          aweme_detail: {
            aweme_id: '7595155770292243738',
            desc: 'test',
            author: { nickname: 'author' },
            video: { play_addr: { url_list: ['https://example.com/v.mp4'], uri: 'vid123' } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const { result } = await parseUrl('https://v.douyin.com/TestSlow/', makeCtx(undefined));
      expect(result.platform).toBe('douyin');
      expect(apiCalls).toBe(2);
      expect(usedProxies).toEqual([
        'http://1.1.1.1:8080',
        'http://2.2.2.2:8080',
        'http://2.2.2.2:8080',
      ]);
    } finally {
      delete process.env.PROXY_DOUYIN_API;
    }
  });

  test('动态代理成功但耗时超过阈值 → 自动失效缓存，下次请求换新 IP', async () => {
    process.env.PROXY_XHS_API = 'http://dynamic.test/get';
    let apiCalls = 0;
    let fakeNow = 10_000_000;
    const origDateNow = Date.now;
    Date.now = () => fakeNow;
    const usedProxies: string[] = [];
    globalThis.fetch = (async (req: RequestInfo | URL, init?: RequestInit & { proxy?: string }) => {
      const url = String(req instanceof Request ? req.url : req);
      if (url === 'http://dynamic.test/get') {
        apiCalls += 1;
        return new Response(apiCalls === 1 ? '1.1.1.1:8080' : '2.2.2.2:8080', { status: 200 });
      }
      usedProxies.push(init?.proxy ?? '');
      if (init?.proxy === 'http://1.1.1.1:8080') {
        fakeNow += 5_500;
      }
      return new Response(kuaishouShareHtml, { status: 200 });
    }) as typeof fetch;

    try {
      await parseUrl('https://www.kuaishou.com/short-video/3xslow1', makeCtx(undefined));
      await parseUrl('https://www.kuaishou.com/short-video/3xslow2', makeCtx(undefined));
      expect(apiCalls).toBe(2);
      expect(usedProxies).toEqual(['http://1.1.1.1:8080', 'http://2.2.2.2:8080']);
    } finally {
      Date.now = origDateNow;
      delete process.env.PROXY_XHS_API;
    }
  });
});

describe('响应体读取超时归一', () => {
  const makeCtx = (): FetchCtx => ({
    signal: AbortSignal.timeout(15_000),
    channel: 'http',
    logger: { info() {}, warn() {}, error() {} },
    instagramDocId: 'doc',
  });

  test('xhs 页面 body 读取抛裸 TimeoutError → AppError UPSTREAM_TIMEOUT（504），瞬态重试一次', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      const res = new Response(xhsVideoHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      Object.defineProperty(res, 'text', {
        value: async () => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        },
      });
      return res;
    }) as unknown as typeof fetch;
    let caught: unknown;
    try {
      await parseUrl(
        'https://www.xiaohongshu.com/explore/6aa0343c00000000270173b7?xsec_token=tok',
        makeCtx(),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe('UPSTREAM_TIMEOUT');
    expect((caught as AppError).httpStatus).toBe(504);
    expect(calls).toBe(2);
  });
});
