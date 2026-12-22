import { Elysia } from 'elysia';

import { AppError } from '@/core/errors';
import {
  allowedHosts,
  buildMediaResponseHeaders,
  fetchMediaStream,
  fetchUpstream,
  getMediaConcurrencyLimit,
  isProxyConfigured,
  mediaConcurrency,
  verifyMediaSignature,
} from '@/services/media-proxy';

const PROXY_HINT = '/media 中转当前已关闭（可在管理台「系统设置」开启，或移除 MEDIA_PROXY=off）。';

/** Content-Disposition 文件名：标题清洗 + RFC 5987（中文文件名） */
function contentDisposition(title: string, contentType: string): string | null {
  const ext = contentType.includes('audio') ? 'm4a' : 'mp4';
  const base = title
    .replace(/[\\/:*?"<>|\n\r]/g, ' ')
    .trim()
    .slice(0, 80);
  if (!base) return null;
  return `attachment; filename*=UTF-8''${encodeURIComponent(`${base}.${ext}`)}`;
}

async function proxyMedia(request: Request, query: Record<string, string>): Promise<Response> {
  // 未启用中转：501 + 提示文案（走 envelope 错误信封）
  if (!isProxyConfigured()) {
    throw new AppError('MEDIA_PROXY_DISABLED', PROXY_HINT);
  }

  const verified = verifyMediaSignature(query);
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

  // 并发上限保护（默认 2，可在管理台「系统设置」或 MEDIA_PROXY_CONCURRENCY 调整）：满了直接拒绝，不排队占内存
  if (mediaConcurrency.size >= getMediaConcurrencyLimit()) {
    throw new AppError('RATE_LIMITED', '中转并发已达上限，请稍后重试');
  }

  return mediaConcurrency.run(async () => {
    if (method === 'HEAD') {
      const upstream = await fetchUpstream(verified.url, request.headers, 'HEAD', allowedHosts());
      const out = buildMediaResponseHeaders(upstream.headers);
      return new Response(null, {
        status: upstream.status,
        headers: out,
      });
    }

    const streamed = await fetchMediaStream(verified.url, request.headers, allowedHosts());
    const cd = contentDisposition(query.title ?? '', streamed.headers.get('content-type') ?? '');
    if (cd) streamed.headers.set('content-disposition', cd);
    // 304/204/205 无响应体：上游 fetch 给的占位流不能再交给客户端
    if (streamed.status === 304 || streamed.status === 204 || streamed.status === 205) {
      return new Response(null, { status: streamed.status, headers: streamed.headers });
    }
    // 交回 ReadableStream：Bun 背压（research/03 §4.3），不 await arrayBuffer
    try {
      return new Response(streamed.body, {
        status: streamed.status,
        headers: streamed.headers,
      });
    } catch (err) {
      throw new AppError('UPSTREAM_ERROR', '上游响应流不可用', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export const mediaRoutes = new Elysia({ prefix: '/media' })
  // ★ 实测坑 1：HEAD 必须显式注册，否则 Elysia 自动应答会把 content-length 改写成 0
  .get('/', ({ request, query }) => proxyMedia(request, query))
  .head('/', ({ request, query }) => proxyMedia(request, query));
