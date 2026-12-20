import { Elysia, t } from 'elysia';
import { AppError } from '@/core/errors';
import { ok } from '@/core/envelope';
import {
  createCaptchaChallenge,
  extractAdminToken,
  isAdminAuthRequired,
  isPreviewModeEnabled,
  isUnlockConfigured,
  lockPreviewMode,
  loginAdmin,
  revokeAdminToken,
  unlockFullMode,
  verifyAdminToken,
  type AdminSession,
} from '@/services/admin-auth';
import { apiKeyStore } from '@/services/api-keys';
import { historyStore, type RangeKey } from '@/infra/history';
import { getStatusSnapshot, runStatusProbeCycle } from '@/infra/status-monitor';
import { maskSettingsForPreview, settingsStore } from '@/infra/settings';
import { buildSignedMediaUrl, isProxyConfigured } from '@/services/media-proxy';
import { publicBaseUrl } from '@/routes/parse.routes';
import { clientIp } from '@/services/limiter';

function requireAdmin(request: Request): AdminSession {
  const token = extractAdminToken(request);
  if (token) {
    try {
      return verifyAdminToken(token);
    } catch (err) {
      if (isAdminAuthRequired()) throw err;
    }
  }
  if (!isAdminAuthRequired()) {
    return {
      username: 'admin',
      expiresAt: Date.now() + 86400_000,
      mode: isPreviewModeEnabled() ? 'preview' : 'full',
    };
  }
  return verifyAdminToken(token);
}

function requireFullAdmin(request: Request): AdminSession {
  const session = requireAdmin(request);
  if (session.mode === 'preview') {
    throw new AppError(
      'API_KEY_FORBIDDEN',
      '当前处于生产预览模式，禁止修改密钥或系统设置；请输入非预览模式密码解锁',
    );
  }
  return session;
}

export const adminRoutes = new Elysia({ prefix: '/admin' })
  .get('/captcha', () => ok(createCaptchaChallenge()))
  .post(
    '/login',
    async ({ body, request, server }) => {
      const ip = clientIp(request.headers, request, server);
      return ok(await loginAdmin(body, ip));
    },
    {
      body: t.Object({
        username: t.String({ minLength: 1 }),
        password: t.String({ minLength: 1 }),
        captchaToken: t.String({ minLength: 1 }),
        captchaCode: t.String({ minLength: 1 }),
      }),
    },
  )
  .post('/logout', ({ request }) => {
    revokeAdminToken(extractAdminToken(request));
    return ok({ loggedOut: true });
  })
  .get('/me', ({ request }) => {
    const session = requireAdmin(request);
    return ok({
      ...session,
      previewMode: session.mode === 'preview',
      canUnlock: isUnlockConfigured(),
      previewEnvEnabled: isPreviewModeEnabled(),
      authRequired: isAdminAuthRequired(),
    });
  })
  .post(
    '/unlock',
    ({ body, request, server }) => {
      const session = requireAdmin(request);
      const ip = clientIp(request.headers, request, server);
      return ok(unlockFullMode(session, body.password, ip, extractAdminToken(request)));
    },
    {
      body: t.Object({
        password: t.String({ minLength: 1 }),
      }),
    },
  )
  .post('/lock', ({ request }) => {
    const session = requireAdmin(request);
    return ok(lockPreviewMode(session, extractAdminToken(request)));
  })
  .get('/keys', ({ request }) => {
    requireAdmin(request);
    return ok(apiKeyStore.list());
  })
  .post(
    '/keys',
    ({ body, request }) => {
      requireFullAdmin(request);
      const created = apiKeyStore.create(body.name, body.scopes, { maxCalls: body.maxCalls });
      return ok(created);
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1 }),
        scopes: t.Array(t.String(), { minItems: 1 }),
        maxCalls: t.Optional(t.Nullable(t.Number({ minimum: 1 }))),
      }),
    },
  )
  .post('/keys/:id/revoke', ({ params, request }) => {
    requireFullAdmin(request);
    return ok(apiKeyStore.revoke(params.id));
  })
  .get('/tasks', ({ query, request }) => {
    requireAdmin(request);
    const rawLimit = Number(query.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
    return ok(historyStore.listTasks(limit));
  })
  .get('/metrics', ({ query, request }) => {
    requireAdmin(request);
    const raw = query.range;
    const range: RangeKey = raw === '7d' || raw === '30d' ? raw : '24h';
    return ok(historyStore.buildMetrics(range));
  })
  .get('/status', async ({ request }) => {
    requireAdmin(request);
    const current = getStatusSnapshot();
    if (current.every((item) => item.lastCheckedAt === null)) {
      return ok(await runStatusProbeCycle());
    }
    return ok(current);
  })
  .post('/status/probe', async ({ request }) => {
    requireAdmin(request);
    return ok(await runStatusProbeCycle(true));
  })
  .get('/settings', ({ request }) => {
    const session = requireAdmin(request);
    const snap = settingsStore.snapshot();
    return ok(session.mode === 'preview' ? maskSettingsForPreview(snap) : snap);
  })
  .put(
    '/settings',
    ({ body, request }) => {
      requireFullAdmin(request);
      return ok(settingsStore.update(body));
    },
    {
      body: t.Object({
        httpsProxy: t.Optional(t.String()),
        proxyYoutube: t.Optional(t.String()),
        proxyInstagram: t.Optional(t.String()),
        proxyTiktok: t.Optional(t.String()),
        proxyTwitter: t.Optional(t.String()),
        proxyXhs: t.Optional(t.String()),
        proxyXhsApi: t.Optional(t.String()),
        proxyXhsAuth: t.Optional(t.String()),
        mediaProxyEnabled: t.Optional(t.Boolean()),
        mediaProxyConcurrency: t.Optional(t.Number()),
        proxySecret: t.Optional(t.String()),
        requireApiKey: t.Optional(t.Boolean()),
        browserFallback: t.Optional(t.Boolean()),
        igGraphqlDocId: t.Optional(t.String()),
        douyinUifid: t.Optional(t.String()),
        douyinTtwid: t.Optional(t.String()),
      }),
    },
  )
  .post(
    '/media-sign',
    ({ body, request }) => {
      requireAdmin(request);
      let targetUrl = body.url;
      try {
        const parsed = new URL(targetUrl, 'http://localhost');
        const encoded = parsed.searchParams.get('u');
        if (parsed.pathname.endsWith('/media') && encoded) {
          targetUrl = Buffer.from(encoded, 'base64url').toString('utf8');
        }
      } catch {
        // keep original body.url
      }
      if (!isProxyConfigured()) {
        return ok({ url: targetUrl, proxied: false });
      }
      return ok({
        url: buildSignedMediaUrl(targetUrl, publicBaseUrl(request), body.title),
        proxied: true,
      });
    },
    {
      body: t.Object({
        url: t.String({ minLength: 8 }),
        title: t.Optional(t.String()),
      }),
    },
  );
