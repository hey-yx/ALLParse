import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createApp } from '@/bootstrap/app';
import { resetAdminAuthForTests } from '@/services/admin-auth';
import { resetStatusMonitorForTests } from '@/infra/status-monitor';
import { settingsStore } from '@/infra/settings';

const app = createApp();
const prevRequireAdmin = process.env.REQUIRE_ADMIN_AUTH;
const prevRequireKey = process.env.REQUIRE_API_KEY;
const prevPreviewMode = process.env.PREVIEW_MODE;
const prevUnlockPass = process.env.ADMIN_UNLOCK_PASSWORD;
const prevAppVersion = process.env.APP_VERSION;

beforeEach(() => {
  resetAdminAuthForTests();
  resetStatusMonitorForTests();
  settingsStore.resetForTests();
  process.env.REQUIRE_ADMIN_AUTH = 'true';
  process.env.REQUIRE_API_KEY = 'true';
  delete process.env.PREVIEW_MODE;
  delete process.env.ADMIN_UNLOCK_PASSWORD;
  delete process.env.APP_VERSION;
});

afterEach(() => {
  settingsStore.resetForTests();
  if (prevRequireAdmin === undefined) delete process.env.REQUIRE_ADMIN_AUTH;
  else process.env.REQUIRE_ADMIN_AUTH = prevRequireAdmin;
  if (prevRequireKey === undefined) delete process.env.REQUIRE_API_KEY;
  else process.env.REQUIRE_API_KEY = prevRequireKey;
  if (prevPreviewMode === undefined) delete process.env.PREVIEW_MODE;
  else process.env.PREVIEW_MODE = prevPreviewMode;
  if (prevUnlockPass === undefined) delete process.env.ADMIN_UNLOCK_PASSWORD;
  else process.env.ADMIN_UNLOCK_PASSWORD = prevUnlockPass;
  if (prevAppVersion === undefined) delete process.env.APP_VERSION;
  else process.env.APP_VERSION = prevAppVersion;
});

async function fetchCaptchaFromApi(): Promise<{ captchaToken: string; captchaCode: string }> {
  const res = await app.handle(new Request('http://localhost/admin/captcha'));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    success: boolean;
    data: { captchaToken: string; image: string; expiresAt: number };
  };
  expect(body.success).toBe(true);
  expect(body.data.image.startsWith('data:image/svg+xml;base64,')).toBe(true);
  const svg = Buffer.from(body.data.image.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf8');
  const chars = [...svg.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map((m) => m[1]);
  expect(chars.length).toBe(4);
  return {
    captchaToken: body.data.captchaToken,
    captchaCode: chars.join(''),
  };
}

describe('管理台图形验证码认证、安全头与 Gatus 状态拨测', () => {
  test('未登录访问管理端接口一律返回 401，且响应带安全头', async () => {
    for (const path of ['/admin/me', '/admin/keys', '/admin/tasks', '/admin/metrics', '/admin/status']) {
      const res = await app.handle(new Request(`http://localhost${path}`));
      expect(res.status).toBe(401);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  test('图形验证码 + 账号密码登录 → 防重放 → 跑通全套 Gatus 状态拨测 → 退出登录失效', async () => {
    // 1. 伪造图形验证码被拒
    const badRes = await app.handle(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.8.0.1' },
        body: JSON.stringify({
          username: 'admin',
          password: 'allparse-admin',
          captchaToken: 'invalid-token',
          captchaCode: 'ABCD',
        }),
      }),
    );
    expect(badRes.status).toBe(400);

    // 2. 获取并输入真实图形验证码后登录成功（不区分大小写）
    const captcha = await fetchCaptchaFromApi();
    const loginRes = await app.handle(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.8.0.2' },
        body: JSON.stringify({
          username: 'admin',
          password: 'allparse-admin',
          captchaToken: captcha.captchaToken,
          captchaCode: captcha.captchaCode.toLowerCase(),
        }),
      }),
    );
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { token: string; username: string } };
    expect(loginBody.data.username).toBe('admin');

    // 3. 同一图形验证码载荷重放被拒
    const replayRes = await app.handle(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.8.0.2' },
        body: JSON.stringify({
          username: 'admin',
          password: 'allparse-admin',
          captchaToken: captcha.captchaToken,
          captchaCode: captcha.captchaCode,
        }),
      }),
    );
    expect(replayRes.status).toBe(400);

    const authHeaders = { authorization: `Bearer ${loginBody.data.token}` };

    // 4. 验证 /admin/me
    const meRes = await app.handle(new Request('http://localhost/admin/me', { headers: authHeaders }));
    expect(meRes.status).toBe(200);

    // 5. 运行并验证所有 Gatus 迁移端点拨测全部健康
    const statusRes = await app.handle(
      new Request('http://localhost/admin/status', { headers: authHeaders }),
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      data: Array<{ id: string; healthy: boolean; history: unknown[] }>;
    };
    expect(statusBody.data.length).toBe(7);
    for (const ep of statusBody.data) {
      expect(ep.healthy).toBe(true);
      expect(ep.history.length).toBe(1);
    }

    // 6. 退出登录后原 token 失效
    const logoutRes = await app.handle(
      new Request('http://localhost/admin/logout', { method: 'POST', headers: authHeaders }),
    );
    expect(logoutRes.status).toBe(200);

    const afterLogout = await app.handle(new Request('http://localhost/admin/me', { headers: authHeaders }));
    expect(afterLogout.status).toBe(401);
  });

  test('关闭 REQUIRE_API_KEY 时，parse-auth 状态探针仍健康通过', async () => {
    process.env.REQUIRE_API_KEY = 'false';
    const captcha = await fetchCaptchaFromApi();
    const loginRes = await app.handle(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.8.0.3' },
        body: JSON.stringify({
          username: 'admin',
          password: 'allparse-admin',
          captchaToken: captcha.captchaToken,
          captchaCode: captcha.captchaCode,
        }),
      }),
    );
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { token: string } };
    const statusRes = await app.handle(
      new Request('http://localhost/admin/status/probe', {
        method: 'POST',
        headers: { authorization: `Bearer ${loginBody.data.token}` },
      }),
    );
    expect(statusRes.status).toBe(200);
    const body = (await statusRes.json()) as {
      data: Array<{ id: string; healthy: boolean }>;
    };
    const parseAuth = body.data.find((ep) => ep.id === 'parse-auth');
    expect(parseAuth?.healthy).toBe(true);
  });

  test('生产预览模式：禁止写操作并脱敏设置，输入非预览密码可解锁与切回', async () => {
    process.env.PREVIEW_MODE = 'true';
    process.env.ADMIN_UNLOCK_PASSWORD = 'super-secret-unlock';
    settingsStore.update({
      httpsProxy: 'http://alice:s3cr3t@proxy.local:8080',
      proxySecret: 'top-secret-proxy-key',
    });

    const captcha = await fetchCaptchaFromApi();
    const loginRes = await app.handle(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.8.0.4' },
        body: JSON.stringify({
          username: 'admin',
          password: 'allparse-admin',
          captchaToken: captcha.captchaToken,
          captchaCode: captcha.captchaCode,
        }),
      }),
    );
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      data: { token: string; previewMode: boolean; canUnlock: boolean; mode: string };
    };
    expect(loginBody.data.previewMode).toBe(true);
    expect(loginBody.data.canUnlock).toBe(true);
    expect(loginBody.data.mode).toBe('preview');

    const previewHeaders = { authorization: `Bearer ${loginBody.data.token}` };

    // 预览模式下禁止创建密钥与修改设置
    const createKeyRes = await app.handle(
      new Request('http://localhost/admin/keys', {
        method: 'POST',
        headers: { ...previewHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'test', scopes: ['parse:read'] }),
      }),
    );
    expect(createKeyRes.status).toBe(403);

    const putSettingsRes = await app.handle(
      new Request('http://localhost/admin/settings', {
        method: 'PUT',
        headers: { ...previewHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ requireApiKey: false }),
      }),
    );
    expect(putSettingsRes.status).toBe(403);

    // 预览模式下读取设置应脱敏凭据
    const getSettingsRes = await app.handle(
      new Request('http://localhost/admin/settings', { headers: previewHeaders }),
    );
    expect(getSettingsRes.status).toBe(200);
    const maskedBody = (await getSettingsRes.json()) as {
      data: { settings: { httpsProxy: string; proxySecret: string } };
    };
    expect(maskedBody.data.settings.httpsProxy).toBe('••••••••');
    expect(maskedBody.data.settings.proxySecret).toBe('••••••••');

    // 错误密码无法解锁
    const badUnlock = await app.handle(
      new Request('http://localhost/admin/unlock', {
        method: 'POST',
        headers: { ...previewHeaders, 'content-type': 'application/json', 'x-real-ip': '10.8.0.4' },
        body: JSON.stringify({ password: 'wrong-password' }),
      }),
    );
    expect(badUnlock.status).toBe(401);

    // 正确密码解锁为完整模式，原预览 token 失效，新 token 可写且可看明文设置
    const goodUnlock = await app.handle(
      new Request('http://localhost/admin/unlock', {
        method: 'POST',
        headers: { ...previewHeaders, 'content-type': 'application/json', 'x-real-ip': '10.8.0.4' },
        body: JSON.stringify({ password: 'super-secret-unlock' }),
      }),
    );
    expect(goodUnlock.status).toBe(200);
    const unlockBody = (await goodUnlock.json()) as {
      data: { token: string; previewMode: boolean; mode: string };
    };
    expect(unlockBody.data.previewMode).toBe(false);
    expect(unlockBody.data.mode).toBe('full');

    const fullHeaders = { authorization: `Bearer ${unlockBody.data.token}` };
    const fullSettingsRes = await app.handle(
      new Request('http://localhost/admin/settings', { headers: fullHeaders }),
    );
    expect(fullSettingsRes.status).toBe(200);
    const fullBody = (await fullSettingsRes.json()) as {
      data: { settings: { httpsProxy: string; proxySecret: string } };
    };
    expect(fullBody.data.settings.httpsProxy).toBe('http://alice:s3cr3t@proxy.local:8080');
    expect(fullBody.data.settings.proxySecret).toBe('top-secret-proxy-key');

    // 切回预览模式
    const lockRes = await app.handle(
      new Request('http://localhost/admin/lock', { method: 'POST', headers: fullHeaders }),
    );
    expect(lockRes.status).toBe(200);
    const lockBody = (await lockRes.json()) as { data: { previewMode: boolean } };
    expect(lockBody.data.previewMode).toBe(true);
  });

  test('PREVIEW_MODE=true 且未强制 REQUIRE_ADMIN_AUTH 时免登录直进预览，仍可凭解锁密码切换完整模式', async () => {
    delete process.env.REQUIRE_ADMIN_AUTH;
    process.env.PREVIEW_MODE = 'true';
    process.env.ADMIN_UNLOCK_PASSWORD = 'super-secret-unlock';

    // 无需登录即可读取 /admin/me，进入只读预览模式
    const meRes = await app.handle(new Request('http://localhost/admin/me'));
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      data: { mode: string; previewMode: boolean; authRequired: boolean; canUnlock: boolean };
    };
    expect(meBody.data.mode).toBe('preview');
    expect(meBody.data.previewMode).toBe(true);
    expect(meBody.data.authRequired).toBe(false);
    expect(meBody.data.canUnlock).toBe(true);

    // 写操作依然拦截
    const createKeyRes = await app.handle(
      new Request('http://localhost/admin/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'anon-preview-try', scopes: ['parse:read'] }),
      }),
    );
    expect(createKeyRes.status).toBe(403);

    // 免登录状态下直接解锁完整模式
    const unlockRes = await app.handle(
      new Request('http://localhost/admin/unlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-real-ip': '10.8.0.5' },
        body: JSON.stringify({ password: 'super-secret-unlock' }),
      }),
    );
    expect(unlockRes.status).toBe(200);
    const unlockBody = (await unlockRes.json()) as {
      data: { token: string; mode: string; previewMode: boolean };
    };
    expect(unlockBody.data.mode).toBe('full');
    expect(unlockBody.data.previewMode).toBe(false);

    // 携带解锁后的 token，/admin/me 与写操作均恢复完整权限
    const fullHeaders = { authorization: `Bearer ${unlockBody.data.token}` };
    const fullMeRes = await app.handle(new Request('http://localhost/admin/me', { headers: fullHeaders }));
    expect(fullMeRes.status).toBe(200);
    const fullMeBody = (await fullMeRes.json()) as { data: { mode: string; previewMode: boolean } };
    expect(fullMeBody.data.mode).toBe('full');
    expect(fullMeBody.data.previewMode).toBe(false);
  });

  test('APP_VERSION 环境变量覆盖 / 与 /ready 版本号', async () => {
    process.env.APP_VERSION = 'v2.1.0';
    const rootRes = await app.handle(new Request('http://localhost/'));
    expect(rootRes.status).toBe(200);
    const rootBody = (await rootRes.json()) as { version: string };
    expect(rootBody.version).toBe('2.1.0');

    const readyRes = await app.handle(new Request('http://localhost/ready'));
    expect(readyRes.status).toBe(200);
    const readyBody = (await readyRes.json()) as { version: string };
    expect(readyBody.version).toBe('2.1.0');
  });
});
