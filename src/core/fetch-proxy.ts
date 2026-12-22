/**
 * 可选代理的 fetch 包装（海外平台出站通道，YouTube 等后续平台复用）。
 *
 * 2026-10-26 实测（Bun 1.3.10）：
 *  - Bun fetch 不读 HTTPS_PROXY/HTTP_PROXY 环境变量（坏端口 env 下请求仍成功，本机 TUN 接管掩盖了常规验证）；
 *  - 但 per-request `proxy` 选项真实生效（坏端口 proxy 下请求失败）。
 * 因此部署在中国云服务器需要出站代理时，代理必须显式传入：
 *  - app/routes 层从 env（PROXY_<PLATFORM> 覆盖 → HTTPS_PROXY）读出代理串，注入 FetchCtx.proxyUrl；
 *  - 平台包只经 ctx 拿字符串，不读 env（平台层硬约束）；
 *  - 未配置代理时本包装与裸 fetch 行为一致（直连）。
 *  - YouTube 直链绑出口 IP：解析与 /media 中转必须拿到同一个代理值（resolveProxy 同源）。
 */

import { Impit, type HttpMethod } from 'impit';
import { AppError } from '@/core/errors';

export type BrowserImpersonate = 'chrome' | 'firefox';

type ProxyFetchInit = RequestInit & {
  /** 代理串（http://host:port）；空/undefined = 直连 */
  proxy?: string;
  /** 启用浏览器 TLS 指纹伪装（impit）；测试环境下自动回退标准 fetch */
  impersonate?: BrowserImpersonate;
};

const impitPool = new Map<string, Impit>();

function getImpit(browser: BrowserImpersonate, followRedirects: boolean, proxy?: string): Impit {
  const key = `${browser}|${followRedirects ? '1' : '0'}|${proxy ?? ''}`;
  let client = impitPool.get(key);
  if (!client) {
    if (impitPool.size >= 16) {
      const oldest = impitPool.keys().next().value;
      if (oldest !== undefined) impitPool.delete(oldest);
    }
    client = new Impit({
      browser,
      followRedirects,
      ...(proxy ? { proxyUrl: proxy } : {}),
    });
    impitPool.set(key, client);
  }
  return client;
}

/**
 * 所有出站请求的统一入口：可选代理 + 可选 TLS 指纹伪装 + 网络异常归一。
 *
 * 归一的意义：DNS/连接重置/ECONNREFUSED/超时这类裸错误不是 AppError，编排层
 * parse.service 的瞬态重试只认 AppError 错误码，裸错误会一路冒成 INTERNAL 500，
 * 既拿不到重试也让调用方看不懂。这里统一包成 UPSTREAM_ERROR（可重试）。
 */
export async function proxiedFetch(url: string | URL, init: ProxyFetchInit = {}): Promise<Response> {
  const { proxy, impersonate, ...rest } = init;
  const headers = new Headers(rest.headers);
  // 媒体与 API 一律不压缩：压缩响应会让 Range/字节语义错乱（media-proxy 实测坑 3 的同源经验）
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity');
  try {
    if (impersonate && process.env.NODE_ENV !== 'test') {
      const followRedirects = rest.redirect !== 'manual';
      const client = getImpit(impersonate, followRedirects, proxy);
      const headerMap: Record<string, string> = {};
      headers.forEach((v, k) => {
        headerMap[k] = v;
      });
      const res = await client.fetch(String(url), {
        method: rest.method as HttpMethod | undefined,
        headers: headerMap,
        body: rest.body as string | Uint8Array | undefined,
        signal: rest.signal ?? undefined,
      });
      return res as unknown as Response;
    }
    const options = { ...rest, headers } as RequestInit;
    if (proxy) {
      (options as RequestInit & { proxy: string }).proxy = proxy;
    }
    return await fetch(url, options);
  } catch (e) {
    // 取消/超时（AbortError / TimeoutError）不归一：上层按取消/超时语义处理，不是普通上游故障
    if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw e;
    throw new AppError('UPSTREAM_ERROR', '上游请求网络失败（可重试）', {
      cause: e instanceof Error ? e.message : String(e),
      err: String(e),
    });
  }
}
