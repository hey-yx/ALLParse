import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { AppError } from '@/core/errors';
import { proxiedFetch } from '@/core/fetch-proxy';
import { resolveProxy } from '@/infra/proxy';
import { settingsStore } from '@/infra/settings';
import { hostMatches, PLATFORM_HOSTS } from '@/platforms/hosts';
import type { MediaAsset, ParseResult } from '@/types/platform';

/**
 * /media 中转：HMAC 签名 + 手动跟 302（每跳 SSRF 校验）+ Range 透传。
 * 参考实现 docs/research/03 §4.3（已实测），按本项目 AppError/envelope 风格重写。
 * 三个实测坑照单全收：HEAD 显式注册、redirect:'manual'、accept-encoding: identity。
 */

/** 签名有效期（秒）：短时效防 token 进日志/Referer 后被刷 */
const SIGN_TTL_SECONDS = 600;
/** 上游重定向跳数上限 */
const MAX_REDIRECTS = 5;
/** 允许透传给上游的请求头（白名单，绝不整体复制） */
const PASSTHROUGH_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since'] as const;
/** 逐跳头 + 由本服务重算的头，不透传回客户端 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-encoding',
]);

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 平台 CDN 域名（PLATFORM_HOSTS 只列分享域，媒体直链在 CDN 上） */
const CDN_HOSTS = [
  'douyinvod.com',
  'douyinpic.com',
  'snssdk.com',
  'zjcdn.com',
  'xhscdn.com',
  'kwimgs.com',
  'chenzhongtech.com',
  'gifshow.com',
  'bilivideo.com',
  'bilivideo.cn',
  'hdslb.com',
  'weibocdn.com',
  'sinaimg.cn',
  'twimg.com',
  'googlevideo.com',
  'ytimg.com',
  // Instagram 媒体 CDN（视频直链实域 *.fna.fbcdn.net；cdninstagram.com 为备用图床域）
  'fbcdn.net',
  'cdninstagram.com',
  // TikTok：媒体直链全在 tiktokcdn 家族（2026-10-26 实测 v16m/v19/v16-notes.*.tiktokcdn-us.com 家族）；
  // tikwm 偶发把 play 回成相对路径（/video/tos/...），parse 会补成 tikwm.com 中转域 — 一并白名单
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktok.com',
  'tikwm.com',
];

/** SSRF 白名单：已注册平台的分享域 + 对应 CDN 域 */
export function allowedHosts(): string[] {
  return [...Object.values(PLATFORM_HOSTS).flat(), ...CDN_HOSTS];
}

/** 直链绑出口 IP 的 CDN 域（googlevideo URL 含 ip= 参数，客户端拿直链必 403）。
 *  与 fetchUpstream 的代理注入共用判据——新平台 CDN 若加 IP 校验，改这一处即全链路同步。 */
const IP_BOUND_HOSTS = ['googlevideo.com'];

/** 直链必须带 Referer + 浏览器 UA 才不 403 的 CDN 域（实测 2026-12-10：bilivideo 无 Referer/无 UA 一律 403）。
 *  客户端拿裸直链下不动，配了 PROXY_SECRET 时同样改写成 /media 链接，由服务端补请求头。 */
const REFERER_GATED_HOSTS = ['bilivideo.com', 'bilivideo.cn'];

function needsRelay(rawUrl: string): boolean {
  if (isIpBoundUrl(rawUrl)) return true;
  try {
    return REFERER_GATED_HOSTS.some((d) => hostMatches(new URL(rawUrl).hostname, d));
  } catch {
    return false;
  }
}

function isIpBoundUrl(rawUrl: string): boolean {
  try {
    return IP_BOUND_HOSTS.some((d) => hostMatches(new URL(rawUrl).hostname, d));
  } catch {
    return false;
  }
}

/** 每个域名的上游请求头（research/03 §4.1 实测矩阵） */
const UPSTREAM_HEADERS: Array<{ match: string; referer?: string }> = [
  { match: 'douyinvod.com', referer: 'https://www.douyin.com/' },
  { match: 'douyin.com', referer: 'https://www.douyin.com/' },
  { match: 'douyinpic.com', referer: 'https://www.douyin.com/' },
  { match: 'snssdk.com', referer: 'https://www.douyin.com/' },
  { match: 'zjcdn.com', referer: 'https://www.douyin.com/' },
  { match: 'xhscdn.com', referer: undefined },
  { match: 'xiaohongshu.com', referer: undefined },
  { match: 'bilivideo.com', referer: 'https://www.bilibili.com' },
  { match: 'bilivideo.cn', referer: 'https://www.bilibili.com' },
  { match: 'hdslb.com', referer: 'https://www.bilibili.com' },
  { match: 'kuaishou.com', referer: undefined },
  { match: 'kwimgs.com', referer: undefined },
  { match: 'chenzhongtech.com', referer: undefined },
  { match: 'gifshow.com', referer: undefined },
  { match: 'weibocdn.com', referer: 'https://weibo.com/' },
  { match: 'sinaimg.cn', referer: 'https://weibo.com/' },
  // twimg 实测（2026-10-26）：video.twimg.com 与 pbs.twimg.com 直链无 Referer 206/200，带不带均可
  { match: 'twimg.com', referer: undefined },
  // googlevideo/ytimg 实测（2026-10-26）：Range 206 带不带 Referer 均可，按不带处理
  { match: 'googlevideo.com', referer: undefined },
  { match: 'ytimg.com', referer: undefined },
  // IG CDN 实测（2026-10-26）：视频/图片/头像直链带不带 Referer 均 206，按不带处理；
  // 视频直链实域是 *.fna.fbcdn.net，fbcdn.net 后缀匹配全覆盖（cdninstagram.com 备用域一并放行）
  { match: 'fbcdn.net', referer: undefined },
  { match: 'cdninstagram.com', referer: undefined },
  // tiktokcdn 实测（2026-10-26）：直链不绑 IP、不带 Referer 206（带不带均可），按不带处理；
  // www.tiktok.com 不出媒体直链，仅兜 302 后的 CDN 域
  { match: 'tiktokcdn.com', referer: undefined },
  { match: 'tiktokcdn-us.com', referer: undefined },
  { match: 'tiktokcdn-eu.com', referer: undefined },
  { match: 'tiktok.com', referer: undefined },
  { match: 'tikwm.com', referer: undefined },
];

function upstreamHeadersFor(host: string): Record<string, string> {
  const rule = UPSTREAM_HEADERS.find((r) => hostMatches(host, r.match));
  const headers: Record<string, string> = {
    'user-agent': BROWSER_UA,
    accept: '*/*',
    // 媒体不压缩，否则 Range 字节语义错乱（实测坑 3）
    'accept-encoding': 'identity',
  };
  if (rule?.referer) headers.referer = rule.referer;
  // 无 referer 规则 = 该 CDN 必须不携带（小红书实测：带本站 Referer 403）
  return headers;
}

/** 运行时自动生成的兜底签名密钥（未配 PROXY_SECRET 时免配生效；测试环境保持显式配置要求） */
const runtimeProxySecret = randomBytes(32).toString('hex');

function secret(): string {
  if (!settingsStore.isMediaProxyEnabled()) return '';
  const configured = settingsStore.getProxySecretOverride();
  if (configured) return configured;
  return process.env.NODE_ENV === 'test' ? '' : runtimeProxySecret;
}

export function getMediaConcurrencyLimit(): number {
  return settingsStore.getMediaProxyConcurrency();
}

/** HMAC 输入是原始 URL 字符串 + exp */
function sign(rawUrl: string, exp: number): string {
  return createHmac('sha256', secret()).update(`${rawUrl}\n${exp}`).digest('hex').slice(0, 32);
}

export function isProxyConfigured(): boolean {
  return secret().length > 0;
}

interface MediaSignature {
  url: string;
  exp: number;
  sig: string;
}

export function signMediaUrl(url: string, nowSec = Math.floor(Date.now() / 1000)): MediaSignature {
  if (!isProxyConfigured()) {
    throw new AppError('MEDIA_PROXY_DISABLED', 'PROXY_SECRET 未配置，/media 中转未启用');
  }
  const exp = nowSec + SIGN_TTL_SECONDS;
  return { url, exp, sig: sign(url, exp) };
}

/** 为管理台预览生成签名 /media 地址（校验白名单并自动将 http 升级为 https） */
export function buildSignedMediaUrl(rawUrl: string, origin: string, title?: string): string {
  const normalized = rawUrl.startsWith('http://') ? `https://${rawUrl.slice('http://'.length)}` : rawUrl;
  const safe = assertSafeHost(normalized, allowedHosts());
  const { exp, sig } = signMediaUrl(safe.href);
  const q = new URLSearchParams({
    u: Buffer.from(safe.href).toString('base64url'),
    exp: String(exp),
    sig,
  });
  if (title) q.set('title', title);
  return `${origin}/media?${q}`;
}

interface VerifiedMedia {
  url: string;
  exp: number;
}

/** 一个资产里所有可能承载媒体直链的字段（coverUrl 除外——封面不绑 IP，走直链） */
function assetLinkFields(a: MediaAsset): Array<{ get: () => string | undefined; set: (v: string) => void }> {
  return [
    { get: () => a.url, set: (v) => void (a.url = v) },
    { get: () => a.audioUrl, set: (v) => void (a.audioUrl = v) },
    { get: () => a.liveClipUrl, set: (v) => void (a.liveClipUrl = v) },
    ...(a.backups ?? []).map((_, i) => ({
      get: () => a.backups?.[i],
      set: (v: string) => void (a.backups && (a.backups[i] = v)),
    })),
    ...(a.variants ?? []).map((_, i) => ({
      get: () => a.variants?.[i]?.url,
      set: (x: string) => void (a.variants && (a.variants[i]!.url = x)),
    })),
  ];
}

/**
 * 把 ParseResult 里绑 IP 的直链改写为签名 /media 链接，返回新对象（缓存共享，绝不原地改）。
 * - 只在 PROXY_SECRET 配置时改写（未配置 = 直链主路径原样返回）
 * - 只改绑 IP 域：能直连的直链保持主路径，不把服务器带宽搬成瓶颈
 * - 必须在缓存读取之后调用：签名 600s TTL，进缓存会把签名存死
 * - 改写后 expiresAt 落到签名 exp（客户端对 /media 链接的真实可用期），比直链短
 */
export function signIpBoundLinks(
  result: ParseResult,
  origin: string,
  nowSec = Math.floor(Date.now() / 1000),
): ParseResult {
  if (!isProxyConfigured()) return result;
  const assets = result.assets.map((a) => ({
    ...a,
    ...(a.variants ? { variants: a.variants.map((v) => ({ ...v })) } : {}),
    ...(a.backups ? { backups: [...a.backups] } : {}),
  }));
  const hasIpBound = assets.some((a) =>
    assetLinkFields(a).some((f) => (f.get() ? needsRelay(f.get()!) : false)),
  );
  if (!hasIpBound) return result;

  let minExp = Number.POSITIVE_INFINITY;
  assets.forEach((a, idx) => {
    let assetExp = Number.POSITIVE_INFINITY;
    for (const f of assetLinkFields(a)) {
      const u = f.get();
      if (!u || !needsRelay(u)) continue;
      const { exp, sig } = signMediaUrl(u, nowSec);
      const q = new URLSearchParams({
        u: Buffer.from(u).toString('base64url'),
        exp: String(exp),
        sig,
      });
      const title = assets.length > 1 ? `${result.title}-${idx + 1}` : result.title;
      if (title) q.set('title', title);
      f.set(`${origin}/media?${q}`);
      assetExp = Math.min(assetExp, exp);
    }
    if (Number.isFinite(assetExp)) a.expiresAt = assetExp;
    minExp = Math.min(minExp, assetExp);
  });
  return { ...result, assets, expiresAt: Number.isFinite(minExp) ? minExp : result.expiresAt };
}

/**
 * 校验签名：未配置 PROXY_SECRET → 501；过期 → 410；篡改 → 403；域名不在白名单 → 403。
 */
export function verifyMediaSignature(
  query: { u?: string; exp?: string; sig?: string },
  nowSec = Math.floor(Date.now() / 1000),
): VerifiedMedia {
  if (!isProxyConfigured()) {
    throw new AppError(
      'MEDIA_PROXY_DISABLED',
      'PROXY_SECRET 未配置，/media 中转未启用（可选增强）。直链仍是主路径。',
    );
  }
  const { u, exp, sig } = query;
  if (!u || !exp || !sig) {
    throw new AppError('INVALID_URL', '缺少签名参数（需要 u / exp / sig）');
  }
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= 0) {
    throw new AppError('INVALID_URL', 'exp 不是合法时间戳');
  }
  if (nowSec > expNum) {
    throw new AppError('MEDIA_LINK_EXPIRED', '媒体链接已过期，请重新解析获取新链接', { expiredAt: expNum });
  }
  // HMAC 输入是解码后的原始 URL（不是 base64 串）
  const rawUrl = Buffer.from(u, 'base64url').toString('utf8');
  const expected = sign(rawUrl, expNum);
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AppError('MEDIA_BAD_SIGNATURE', '签名校验失败');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError('INVALID_URL', 'u 参数不是合法 URL');
  }
  if (url.protocol !== 'https:') {
    throw new AppError('CONTENT_RESTRICTED', '中转只允许 https 链接', {
      protocol: url.protocol,
    });
  }
  if (!allowedHosts().some((d) => hostMatches(url.hostname, d))) {
    throw new AppError('CONTENT_RESTRICTED', '目标域名不在允许列表', {
      host: url.hostname,
    });
  }
  return { url: url.href, exp: expNum };
}

/** SSRF：host 白名单按 `.` 边界 + hostname 解析（research/03 §4.6） */
export function assertSafeHost(rawUrl: string, allowlist: string[]): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new AppError('INVALID_URL', '跳转地址不是合法 URL', {
      url: rawUrl.slice(0, 120),
    });
  }
  if (u.protocol !== 'https:') {
    throw new AppError('CONTENT_RESTRICTED', '中转只允许 https 链接', {
      protocol: u.protocol,
    });
  }
  if (!allowlist.some((d) => hostMatches(u.hostname, d))) {
    throw new AppError('CONTENT_RESTRICTED', '跳转域名不在允许列表', {
      host: u.hostname,
    });
  }
  return u;
}

/** 判定是否为内网/回环/链路本地/元数据地址，防止 302 跳转 SSRF */
function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/** 302 跳转目标校验：B 站等平台会 302 到动态 PCDN 边缘节点，允许公网 https 域名但严禁内网/元数据地址 */
function assertSafeRedirectHost(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new AppError('INVALID_URL', '跳转地址不是合法 URL', {
      url: rawUrl.slice(0, 120),
    });
  }
  if (u.protocol !== 'https:') {
    throw new AppError('CONTENT_RESTRICTED', '中转只允许 https 链接', {
      protocol: u.protocol,
    });
  }
  if (isPrivateOrLocalHost(u.hostname)) {
    throw new AppError('CONTENT_RESTRICTED', '跳转域名不在允许列表', {
      host: u.hostname,
    });
  }
  return u;
}

interface UpstreamResult {
  response: Response;
  finalUrl: string;
  inheritedReferer?: string;
  redirected: boolean;
}

/** 只有这些状态算重定向；304 Not Modified 是正常条件响应，不能当跳转处理 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** 手动跟随 302：首跳校验白名单，后续跳转校验公网非内网域名（兼容 B 站 PCDN 边缘节点）+ 继承 Referer */
async function fetchUpstreamWithTarget(
  target: string,
  requestHeaders: Headers,
  method: 'GET' | 'HEAD',
  allowlist: string[],
  depth = 0,
  inheritedReferer?: string,
  signal?: AbortSignal,
): Promise<UpstreamResult> {
  if (depth > MAX_REDIRECTS) {
    throw new AppError('UPSTREAM_ERROR', '上游重定向超过 5 跳', {
      url: target.slice(0, 120),
    });
  }
  const u = depth === 0 ? assertSafeHost(target, allowlist) : assertSafeRedirectHost(target);
  const headers = new Headers(upstreamHeadersFor(u.hostname));
  if (!headers.has('referer') && inheritedReferer) {
    headers.set('referer', inheritedReferer);
  }
  for (const k of PASSTHROUGH_HEADERS) {
    const v = requestHeaders.get(k);
    if (v) headers.set(k, v);
  }

  // googlevideo 直链绑解析出口 IP：拉流与解析走同一代理（resolveProxy 同源取值），跨出口必 403
  const proxy = isIpBoundUrl(u.href) ? resolveProxy('youtube') : undefined;
  const res = await proxiedFetch(u, { method, headers, redirect: 'manual', proxy, signal });
  if (REDIRECT_STATUSES.has(res.status)) {
    const loc = res.headers.get('location');
    if (!loc) return { response: res, finalUrl: u.href, inheritedReferer, redirected: depth > 0 };
    await res.body?.cancel(); // 302 必须取消 body，防连接泄漏；只有真要跟跳时才取消，返回给调用方的 body 不能被扰动
    const nextReferer = headers.get('referer') ?? inheritedReferer;
    return fetchUpstreamWithTarget(
      new URL(loc, u).href,
      requestHeaders,
      method,
      allowlist,
      depth + 1,
      nextReferer,
      signal,
    );
  }
  return { response: res, finalUrl: u.href, inheritedReferer, redirected: depth > 0 };
}

export async function fetchUpstream(
  target: string,
  requestHeaders: Headers,
  method: 'GET' | 'HEAD',
  allowlist: string[],
  depth = 0,
  inheritedReferer?: string,
): Promise<Response> {
  const { response } = await fetchUpstreamWithTarget(
    target,
    requestHeaders,
    method,
    allowlist,
    depth,
    inheritedReferer,
  );
  return response;
}

/** 默认分片大小：1 MiB（兼顾首帧起播速度与并发请求数） */
const DEFAULT_CHUNK_SIZE = 1024 * 1024;
/** 默认单文件并发分片数（可通过 MEDIA_PROXY_CHUNK_CONCURRENCY 覆盖，设为 1 可禁用分片） */
const DEFAULT_CHUNK_CONCURRENCY = 6;
const CHUNK_RETRY_LIMIT = 2;

export function getChunkConcurrency(): number {
  const raw = Number(process.env.MEDIA_PROXY_CHUNK_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(16, Math.floor(raw));
  return DEFAULT_CHUNK_CONCURRENCY;
}

interface ParsedByteRange {
  start: number;
  end?: number;
}

function parseRangeHeader(rangeHeader: string | null): ParsedByteRange | null {
  if (!rangeHeader) return null;
  const m = rangeHeader.trim().match(/^bytes=(\d+)-(\d*)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : undefined;
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) return null;
  return { start, end };
}

interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

function parseContentRangeHeader(header: string | null): ParsedContentRange | null {
  if (!header) return null;
  const m = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (end < start || total <= end) return null;
  return { start, end, total };
}

function buildRangeHeaders(base: Headers, start: number, end: number): Headers {
  const h = new Headers(base);
  h.set('range', `bytes=${start}-${end}`);
  return h;
}

function stripConditionalForChunks(base: Headers): Headers {
  const h = new Headers(base);
  h.delete('if-range');
  h.delete('if-none-match');
  h.delete('if-modified-since');
  return h;
}

/** 并发滑动窗口 Range 拉流：突破 B 站 PCDN 等单连接限速，同时通过固定窗口控制内存 */
export async function fetchMediaStream(
  target: string,
  requestHeaders: Headers,
  allowlist: string[],
  opts: { chunkSize?: number; chunkConcurrency?: number } = {},
): Promise<{ status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }> {
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const chunkConcurrency = opts.chunkConcurrency ?? getChunkConcurrency();

  const rawRange = requestHeaders.get('range');
  const parsedRange = parseRangeHeader(rawRange);

  // 关闭分片、复杂多段 Range、或闭合小范围探测（<= 1 片）直接走单流透传
  const isSmallClosedRange =
    parsedRange !== null && parsedRange.end !== undefined && parsedRange.end - parsedRange.start + 1 <= chunkSize;
  const isComplexRange = rawRange !== null && parsedRange === null;
  if (chunkConcurrency <= 1 || isSmallClosedRange || isComplexRange) {
    const res = await fetchUpstream(target, requestHeaders, 'GET', allowlist);
    return { status: res.status, headers: buildMediaResponseHeaders(res.headers), body: res.body };
  }

  const reqStart = parsedRange?.start ?? 0;
  const reqEnd = parsedRange?.end;
  const firstEnd = reqEnd !== undefined ? Math.min(reqEnd, reqStart + chunkSize - 1) : reqStart + chunkSize - 1;
  const probeHeaders = buildRangeHeaders(requestHeaders, reqStart, firstEnd);

  const first = await fetchUpstreamWithTarget(target, probeHeaders, 'GET', allowlist);
  const firstRes = first.response;
  const contentRange = parseContentRangeHeader(firstRes.headers.get('content-range'));

  // 上游不支持 206 或未返回有效总长度：直接原样透传首响应（如 200 全量）
  if (firstRes.status !== 206 || !contentRange) {
    return {
      status: firstRes.status,
      headers: buildMediaResponseHeaders(firstRes.headers),
      body: firstRes.body,
    };
  }

  const total = contentRange.total;
  const actualEnd = reqEnd !== undefined ? Math.min(reqEnd, total - 1) : total - 1;
  const isFullFileFromStart = parsedRange === null && reqStart === 0 && actualEnd === total - 1;
  const outStatus = isFullFileFromStart ? 200 : 206;
  const outHeaders = buildMediaResponseHeaders(firstRes.headers);
  const totalBytesToSend = Math.max(0, actualEnd - reqStart + 1);
  outHeaders.set('content-length', String(totalBytesToSend));
  if (outStatus === 200) {
    outHeaders.delete('content-range');
  } else {
    outHeaders.set('content-range', `bytes ${reqStart}-${actualEnd}/${total}`);
  }

  // 一片已覆盖完整目标区间（文件 <= 1 片），直接流式透传首片，不发额外请求
  if (contentRange.end >= actualEnd || !firstRes.body) {
    return { status: outStatus, headers: outHeaders, body: firstRes.body };
  }

  // 构建后续分片表
  const ranges: Array<{ start: number; end: number }> = [];
  for (let pos = contentRange.end + 1; pos <= actualEnd; pos += chunkSize) {
    ranges.push({ start: pos, end: Math.min(pos + chunkSize - 1, actualEnd) });
  }

  const chunkBaseHeaders = stripConditionalForChunks(requestHeaders);
  const abortController = new AbortController();
  const baseDepth = first.redirected ? 1 : 0;

  async function fetchOneChunk(range: { start: number; end: number }): Promise<Uint8Array> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= CHUNK_RETRY_LIMIT; attempt += 1) {
      if (abortController.signal.aborted) {
        throw new DOMException('aborted', 'AbortError');
      }
      try {
        const res = await fetchUpstreamWithTarget(
          first.finalUrl,
          buildRangeHeaders(chunkBaseHeaders, range.start, range.end),
          'GET',
          allowlist,
          baseDepth,
          first.inheritedReferer,
          abortController.signal,
        );
        if (res.response.status !== 206 && res.response.status !== 200) {
          await res.response.body?.cancel();
          throw new AppError('UPSTREAM_ERROR', `分片拉取失败（HTTP ${res.response.status}）`);
        }
        const buf = new Uint8Array(await res.response.arrayBuffer());
        return buf;
      } catch (err) {
        lastErr = err;
        if (abortController.signal.aborted) throw err;
        if (attempt < CHUNK_RETRY_LIMIT) {
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        }
      }
    }
    throw lastErr;
  }

  const firstBody = firstRes.body;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const inflight = new Map<number, Promise<Uint8Array>>();
      let nextToSchedule = 0;

      const fillWindow = () => {
        while (nextToSchedule < ranges.length && inflight.size < chunkConcurrency) {
          const idx = nextToSchedule++;
          const p = fetchOneChunk(ranges[idx]!);
          // 防止未 await 前发生 unhandled rejection
          p.catch(() => {});
          inflight.set(idx, p);
        }
      };

      try {
        // 首片吐出前即开始预拉后续窗口分片，实现真正的首字节边下边并发
        fillWindow();

        const reader = firstBody.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (abortController.signal.aborted) return;
            if (value && value.byteLength > 0) controller.enqueue(value);
          }
        } finally {
          reader.releaseLock();
        }

        for (let i = 0; i < ranges.length; i += 1) {
          if (abortController.signal.aborted) return;
          fillWindow();
          const p = inflight.get(i)!;
          const bytes = await p;
          inflight.delete(i);
          if (abortController.signal.aborted) return;
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          fillWindow();
        }

        controller.close();
      } catch (err) {
        abortController.abort();
        if (!abortController.signal.aborted || !(err instanceof DOMException && err.name === 'AbortError')) {
          controller.error(err);
        }
      }
    },
    async cancel() {
      abortController.abort();
      await firstBody.cancel().catch(() => {});
    },
  });

  return { status: outStatus, headers: outHeaders, body: stream };
}

export function buildMediaResponseHeaders(upstream: Headers): Headers {
  const out = new Headers();
  for (const [k, v] of upstream) {
    const lk = k.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lk)) continue;
    if (lk === 'content-length') continue; // 由下面统一补
    out.set(k, v);
  }
  const cl = upstream.get('content-length');
  if (cl) out.set('content-length', cl);
  const ct = upstream.get('content-type')?.toLowerCase() ?? '';
  const isMediaCt = ct.startsWith('video/') || ct.startsWith('audio/') || ct.startsWith('image/');
  out.set('content-type', isMediaCt ? upstream.get('content-type')! : 'video/mp4');
  out.set('accept-ranges', 'bytes');
  out.set('cache-control', 'public, max-age=3600');
  // 浏览器跨域播放需要；Range 头不脱敏，前端才能算 seek
  out.set('access-control-allow-origin', '*');
  out.set('access-control-expose-headers', 'Content-Length, Content-Range, Accept-Ranges');
  return out;
}

/** 全局并发信号量：动态读取并发上限（默认 2） */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= getMediaConcurrencyLimit()) {
      // 排队等前一个任务让出名额；名额直接转交，不再经过 active 计数
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active -= 1;
    }
  }

  get size(): number {
    return this.active;
  }
}

export const mediaConcurrency = new Semaphore();
