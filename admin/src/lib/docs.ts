export interface EndpointParam {
  name: string;
  type: string;
  required: boolean;
  desc: string;
}

export interface Endpoint {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  name: string;
  description: string;
  auth: string;
  requiresKey?: boolean;
  params: EndpointParam[];
  response: string;
  errors: Array<{ status: number; code: string; desc: string }>;
  probe: {
    type: 'get' | 'post' | 'get-query';
    inputLabel?: string;
    placeholder?: string;
    note?: string;
  };
}

export const PLATFORM_NAMES: Record<string, string> = {
  douyin: '抖音',
  xhs: '小红书',
  kuaishou: '快手',
  bilibili: '哔哩哔哩',
  weibo: '微博',
  twitter: 'X',
  youtube: 'YouTube',
  instagram: 'Instagram',
  tiktok: 'TikTok',
};

export const SCOPE_LABELS: Record<string, string> = {
  'parse:read': '解析',
  'media:proxy': '媒体代理',
};

export const ENDPOINTS: Endpoint[] = [
  {
    id: 'POST /parse',
    method: 'POST',
    path: '/parse',
    name: '解析分享链接',
    description: '提交分享链接，返回统一的解析结果。需要携带有效 API 密钥（Authorization: Bearer 或 X-API-Key），按 IP 限流（普通模式默认 30 次/分钟；预览模式默认 6 次/分、20 次/时、60 次/周，可通过 RATE_LIMIT_PER_MIN / HOUR / WEEK 覆盖），命中缓存时带 cached 标记。',
    auth: 'API Key (parse:read)',
    requiresKey: true,
    params: [
      { name: 'url', type: 'string', required: true, desc: '分享链接，至少 8 个字符' },
    ],
    response: JSON.stringify(
      {
        success: true,
        cached: false,
        data: {
          platform: 'douyin',
          id: '7345129088453120041',
          kind: 'video',
          title: '海边日落延时摄影',
          author: { name: '@coastline', id: 'ms4wLjABAAAA' },
          assets: [
            {
              type: 'video',
              url: 'https://v3-dy.douyinvod.com/7345.../video.mp4',
              width: 1080,
              height: 1920,
              durationMs: 15300,
              size: 8421376,
            },
          ],
          via: 'http',
          parsedAt: 1796793000,
        },
      },
      null,
      2,
    ),
    errors: [
      { status: 400, code: 'INVALID_URL', desc: '链接缺失或短于 8 个字符' },
      { status: 401, code: 'API_KEY_REQUIRED', desc: '未携带 API 密钥' },
      { status: 401, code: 'API_KEY_INVALID', desc: 'API 密钥无效或已吊销' },
      { status: 403, code: 'API_KEY_FORBIDDEN', desc: '密钥缺少 parse:read 权限' },
      { status: 422, code: 'UNSUPPORTED_PLATFORM', desc: '域名不在支持列表' },
      { status: 422, code: 'UNSUPPORTED_CONTENT', desc: '页面类型不受支持' },
      { status: 424, code: 'AUTH_REQUIRED', desc: '上游要求登录' },
      { status: 429, code: 'RATE_LIMITED', desc: '触发频率限制（分钟/小时/周配额）' },
      { status: 502, code: 'UPSTREAM_ERROR', desc: '上游返回异常' },
      { status: 503, code: 'RISK_CONTROL', desc: '上游风控拦截' },
      { status: 504, code: 'UPSTREAM_TIMEOUT', desc: '上游超时' },
    ],
    probe: { type: 'post', inputLabel: '分享链接', placeholder: 'https://v.douyin.com/…' },
  },
  {
    id: 'GET /parse',
    method: 'GET',
    path: '/parse',
    name: '解析分享链接',
    description: '与 POST /parse 等价，链接通过查询参数传入。同样需要携带 API 密钥（Authorization: Bearer / X-API-Key / ?api_key=）。',
    auth: 'API Key (parse:read)',
    requiresKey: true,
    params: [{ name: 'url', type: 'string', required: true, desc: '分享链接，需 URL 编码' }],
    response: '{"success":true,"cached":true,"data":{"platform":"bilibili","id":"BV1xx…","kind":"video","title":"…","assets":[…]}}',
    errors: [
      { status: 400, code: 'INVALID_URL', desc: '链接缺失或格式错误' },
      { status: 401, code: 'API_KEY_REQUIRED', desc: '未携带 API 密钥' },
      { status: 401, code: 'API_KEY_INVALID', desc: 'API 密钥无效或已吊销' },
      { status: 422, code: 'UNSUPPORTED_PLATFORM', desc: '域名不在支持列表' },
      { status: 429, code: 'RATE_LIMITED', desc: '触发频率限制（分钟/小时/周配额）' },
    ],
    probe: { type: 'get-query', inputLabel: '分享链接', placeholder: 'https://b23.tv/…' },
  },
  {
    id: 'GET /media',
    method: 'GET',
    path: '/media',
    name: '媒体代理',
    description: '签名代理远端媒体资源，带 SSRF 白名单、HMAC 签名校验和有效期。支持 Range 与 HEAD，未配置 PROXY_SECRET 时返回 501。',
    auth: '签名 u + exp + sig',
    params: [
      { name: 'u', type: 'string', required: true, desc: '原始媒体地址，URL 编码' },
      { name: 'exp', type: 'number', required: true, desc: '过期时间，Unix 秒' },
      { name: 'sig', type: 'string', required: true, desc: 'HMAC 签名' },
    ],
    response: 'HTTP/1.1 206 Partial Content\nContent-Type: video/mp4\nContent-Range: bytes 0-1048575/8421376\n\n<二进制流>',
    errors: [
      { status: 403, code: 'MEDIA_BAD_SIGNATURE', desc: '签名或参数不匹配' },
      { status: 410, code: 'MEDIA_LINK_EXPIRED', desc: '链接已过期' },
      { status: 501, code: 'MEDIA_PROXY_DISABLED', desc: '服务端未开启代理' },
    ],
    probe: { type: 'get-query', inputLabel: '媒体地址 u', placeholder: 'https://…（不带签名会返回 403）' },
  },
  {
    id: 'GET /platforms',
    method: 'GET',
    path: '/platforms',
    name: '平台清单',
    description: '返回已注册的平台、支持的域名、能力标签和签名器可用状态。',
    auth: '无',
    params: [],
    response: JSON.stringify(
      {
        success: true,
        data: [
          {
            platform: 'douyin',
            description: '抖音',
            hosts: ['v.douyin.com', 'www.douyin.com'],
            capabilities: ['video', 'album'],
            signers: [{ name: 'a-bogus', version: 'v2', available: true }],
          },
        ],
      },
      null,
      2,
    ),
    errors: [{ status: 500, code: 'INTERNAL', desc: '平台注册表读取失败' }],
    probe: { type: 'get' },
  },
  {
    id: 'GET /health',
    method: 'GET',
    path: '/health',
    name: '存活检查',
    description: '进程存活即返回 ok，带运行时长。适合负载均衡的健康检查。',
    auth: '无',
    params: [],
    response: '{"status":"ok","uptime":18432}',
    errors: [],
    probe: { type: 'get' },
  },
  {
    id: 'GET /ready',
    method: 'GET',
    path: '/ready',
    name: '就绪检查',
    description: '检查平台注册数量。为 0 时返回 503，表示实例还不能接流量。',
    auth: '无',
    params: [],
    response: '{"status":"ready","platforms":9}',
    errors: [{ status: 503, code: 'INTERNAL', desc: '没有可用平台' }],
    probe: { type: 'get' },
  },
  {
    id: 'GET /metrics',
    method: 'GET',
    path: '/metrics',
    name: '指标快照',
    description: 'Prometheus 文本格式指标（parse_total、parse_duration_ms、cache_hit_total 等）。',
    auth: '无',
    params: [],
    response: '# HELP parse_total ...\n# TYPE parse_total counter\nparse_total{platform="douyin",code="ok"} 1',
    errors: [],
    probe: { type: 'get' },
  },
  {
    id: 'GET /',
    method: 'GET',
    path: '/',
    name: '服务信息',
    description: '返回服务名称、版本与已注册平台列表。',
    auth: '无',
    params: [],
    response: `{"name":"ALLParse","version":"${__APP_VERSION__}","platforms":["douyin","kuaishou",...]}`,
    errors: [],
    probe: { type: 'get' },
  },
];
