import { createHash, createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { AppError } from '@/core/errors';

const CHALLENGE_TTL_SEC = 300;
const CAPTCHA_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const CAPTCHA_INK_PALETTE = ['#1e293b', '#1d4ed8', '#0f766e', '#4338ca', '#334155'] as const;
const CAPTCHA_LINE_PALETTE = ['#94a3b8', '#60a5fa', '#818cf8', '#5eead4'] as const;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const usedNonces = new Map<string, number>();
const revokedTokens = new Map<string, number>();
const loginFailures = new Map<string, { count: number; resetAt: number }>();

const runtimeSecret = randomBytes(32).toString('hex');

function sessionSecret(): string {
  return (process.env.ADMIN_SESSION_SECRET ?? '').trim() || runtimeSecret;
}

function configuredUsername(): string {
  return (process.env.ADMIN_USERNAME ?? '').trim() || 'admin';
}

function configuredPassword(): string {
  return (process.env.ADMIN_PASSWORD ?? '').trim() || 'allparse-admin';
}

function configuredUnlockPassword(): string {
  return (process.env.ADMIN_UNLOCK_PASSWORD ?? '').trim();
}

export function isPreviewModeEnabled(): boolean {
  const env = (process.env.PREVIEW_MODE ?? '').trim().toLowerCase();
  return env === 'true' || env === '1' || env === 'on';
}

export function isUnlockConfigured(): boolean {
  return configuredUnlockPassword().length > 0;
}

export type AdminSessionMode = 'preview' | 'full';

export interface AdminSession {
  username: string;
  expiresAt: number;
  mode: AdminSessionMode;
}

function sha256(val: string): Buffer {
  return createHash('sha256').update(val).digest();
}

function safeEqualText(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

const SCRYPT_PREFIX = 'scrypt:';
const SCRYPT_KEY_LEN = 32;

/** 生成 scrypt 哈希串（格式 scrypt:<saltHex>:<hashHex>，不含 $ 避免 .env/compose 插值） */
export function hashAdminPassword(plain: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(plain, salt, SCRYPT_KEY_LEN).toString('hex');
  return `${SCRYPT_PREFIX}${salt}:${hash}`;
}

/** 校验管理台密码：支持 scrypt:<saltHex>:<hashHex> 哈希串，同时兼容旧明文配置 */
export function verifyConfiguredSecret(input: string, configured: string): boolean {
  if (configured.startsWith(SCRYPT_PREFIX)) {
    const rest = configured.slice(SCRYPT_PREFIX.length);
    const parts = rest.split(':');
    const salt = parts[0];
    const hashHex = parts[1];
    if (parts.length !== 2 || !salt || !hashHex || !/^[0-9a-f]+$/i.test(hashHex)) return false;
    try {
      const expected = Buffer.from(hashHex, 'hex');
      if (expected.length !== SCRYPT_KEY_LEN) return false;
      const actual = scryptSync(input, salt, SCRYPT_KEY_LEN);
      return timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
  return safeEqualText(input, configured);
}

function cleanupExpired(): void {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  for (const [nonce, exp] of usedNonces) {
    if (exp <= nowSec) usedNonces.delete(nonce);
  }
  for (const [sig, exp] of revokedTokens) {
    if (exp <= now) revokedTokens.delete(sig);
  }
  for (const [ip, rec] of loginFailures) {
    if (rec.resetAt <= now) loginFailures.delete(ip);
  }
}

export interface CaptchaChallenge {
  captchaToken: string;
  image: string;
  expiresAt: number;
}

function renderCaptchaSvg(code: string): string {
  const width = 132;
  const height = 42;

  const lines = Array.from({ length: 4 }, () => {
    const x1 = randomInt(0, 28);
    const y1 = randomInt(6, height - 6);
    const cx1 = randomInt(32, 66);
    const cy1 = randomInt(2, height - 2);
    const cx2 = randomInt(66, 100);
    const cy2 = randomInt(2, height - 2);
    const x2 = randomInt(width - 28, width);
    const y2 = randomInt(6, height - 6);
    const color = CAPTCHA_LINE_PALETTE[randomInt(0, CAPTCHA_LINE_PALETTE.length)];
    return `<path d="M${x1} ${y1} C${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="1.3" opacity="0.45"/>`;
  }).join('');

  const dots = Array.from({ length: 14 }, () => {
    const cx = randomInt(6, width - 6);
    const cy = randomInt(4, height - 4);
    const r = (randomInt(8, 16) / 10).toFixed(1);
    const color = CAPTCHA_LINE_PALETTE[randomInt(0, CAPTCHA_LINE_PALETTE.length)];
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" opacity="0.38"/>`;
  }).join('');

  const chars = [...code]
    .map((ch, idx) => {
      const x = 20 + idx * 27 + randomInt(-2, 3);
      const y = 29 + randomInt(-3, 4);
      const deg = randomInt(-15, 16);
      const color = CAPTCHA_INK_PALETTE[randomInt(0, CAPTCHA_INK_PALETTE.length)];
      return `<text x="${x}" y="${y}" fill="${color}" font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" font-size="22" font-weight="700" text-anchor="middle" transform="rotate(${deg} ${x} ${y})">${ch}</text>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="图形验证码"><rect width="${width}" height="${height}" fill="#f1f5f9"/>${lines}${dots}${chars}</svg>`;
}

export function createCaptchaChallenge(): CaptchaChallenge {
  cleanupExpired();
  const id = randomBytes(16).toString('hex');
  const code = Array.from({ length: 4 }, () => CAPTCHA_ALPHABET[randomInt(0, CAPTCHA_ALPHABET.length)]).join('');
  const expiresAt = Math.floor(Date.now() / 1000) + CHALLENGE_TTL_SEC;
  const answerHash = createHmac('sha256', sessionSecret()).update(`${id}:${code}`).digest('hex');
  const payload = Buffer.from(JSON.stringify({ id, answerHash, exp: expiresAt })).toString('base64url');
  const sig = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  const svg = renderCaptchaSvg(code);

  return {
    captchaToken: `${payload}.${sig}`,
    image: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
    expiresAt,
  };
}

function verifyCaptcha(captchaToken: string, captchaCode: string): void {
  const parts = captchaToken.trim().split('.');
  const payload = parts[0];
  const sig = parts[1];
  if (parts.length !== 2 || !payload || !sig) {
    throw new AppError('INVALID_URL', '图形验证码无效，请刷新后重试');
  }
  const expectedSig = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (!safeEqualText(sig, expectedSig)) {
    throw new AppError('INVALID_URL', '图形验证码签名无效，请刷新后重试');
  }

  let parsed: { id?: string; answerHash?: string; exp?: number };
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      id?: string;
      answerHash?: string;
      exp?: number;
    };
  } catch {
    throw new AppError('INVALID_URL', '图形验证码载荷无效，请刷新后重试');
  }

  if (!parsed.id || !parsed.answerHash || typeof parsed.exp !== 'number') {
    throw new AppError('INVALID_URL', '图形验证码数据不完整，请刷新后重试');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (parsed.exp <= nowSec) {
    throw new AppError('INVALID_URL', '图形验证码已过期，请刷新后重试');
  }

  if (usedNonces.has(parsed.id)) {
    throw new AppError('INVALID_URL', '图形验证码已使用，请刷新后重试');
  }
  usedNonces.set(parsed.id, parsed.exp);

  const normalized = captchaCode.trim().toUpperCase();
  if (!normalized) {
    throw new AppError('INVALID_URL', '请输入图形验证码');
  }

  const actualHash = createHmac('sha256', sessionSecret()).update(`${parsed.id}:${normalized}`).digest('hex');
  if (!safeEqualText(actualHash, parsed.answerHash)) {
    throw new AppError('INVALID_URL', '图形验证码错误，请重新输入');
  }
}

function checkAndRecordLoginRate(ip: string, failed: boolean): void {
  const now = Date.now();
  const cur = loginFailures.get(ip);
  if (cur && cur.resetAt > now && cur.count >= 10) {
    throw new AppError('RATE_LIMITED', '登录尝试过于频繁，请 1 分钟后再试');
  }
  if (failed) {
    if (!cur || cur.resetAt <= now) {
      loginFailures.set(ip, { count: 1, resetAt: now + 60_000 });
    } else {
      cur.count += 1;
    }
  } else {
    loginFailures.delete(ip);
  }
}

function signSession(username: string, mode: AdminSessionMode): {
  token: string;
  username: string;
  expiresAt: number;
  mode: AdminSessionMode;
} {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ sub: username, mode, iat: now, exp: expiresAt }),
  ).toString('base64url');
  const sig = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return {
    token: `${payload}.${sig}`,
    username,
    expiresAt,
    mode,
  };
}

export async function loginAdmin(
  input: { username: string; password: string; captchaToken: string; captchaCode: string },
  ip: string,
): Promise<{
  token: string;
  username: string;
  expiresAt: number;
  mode: AdminSessionMode;
  previewMode: boolean;
  canUnlock: boolean;
}> {
  cleanupExpired();
  checkAndRecordLoginRate(ip, false);

  try {
    verifyCaptcha(input.captchaToken, input.captchaCode);
  } catch (err) {
    checkAndRecordLoginRate(ip, true);
    throw err;
  }

  const okUser = safeEqualText(input.username.trim(), configuredUsername());
  const okPass = verifyConfiguredSecret(input.password, configuredPassword());
  if (!okUser || !okPass) {
    checkAndRecordLoginRate(ip, true);
    throw new AppError('API_KEY_INVALID', '账号或密码错误');
  }

  const mode: AdminSessionMode = isPreviewModeEnabled() ? 'preview' : 'full';
  const session = signSession(configuredUsername(), mode);
  return {
    ...session,
    previewMode: mode === 'preview',
    canUnlock: isUnlockConfigured(),
  };
}

export function unlockFullMode(
  current: AdminSession,
  password: string,
  ip: string,
  currentToken: string | null,
): {
  token: string;
  username: string;
  expiresAt: number;
  mode: AdminSessionMode;
  previewMode: boolean;
  canUnlock: boolean;
} {
  cleanupExpired();
  checkAndRecordLoginRate(ip, false);

  const unlockPass = configuredUnlockPassword();
  if (!unlockPass) {
    throw new AppError('API_KEY_FORBIDDEN', '服务端未配置 ADMIN_UNLOCK_PASSWORD，无法解锁完整模式');
  }
  if (!verifyConfiguredSecret(password, unlockPass)) {
    checkAndRecordLoginRate(ip, true);
    throw new AppError('API_KEY_INVALID', '非预览模式密码错误');
  }

  revokeAdminToken(currentToken);
  const session = signSession(current.username, 'full');
  return {
    ...session,
    previewMode: false,
    canUnlock: true,
  };
}

export function lockPreviewMode(
  current: AdminSession,
  currentToken: string | null,
): {
  token: string;
  username: string;
  expiresAt: number;
  mode: AdminSessionMode;
  previewMode: boolean;
  canUnlock: boolean;
} {
  if (!isPreviewModeEnabled()) {
    throw new AppError('API_KEY_FORBIDDEN', '当前未启用预览模式');
  }
  revokeAdminToken(currentToken);
  const session = signSession(current.username, 'preview');
  return {
    ...session,
    previewMode: true,
    canUnlock: isUnlockConfigured(),
  };
}

export function extractAdminToken(request: Request): string | null {
  const auth = request.headers.get('authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const headerToken = request.headers.get('x-admin-token');
  if (headerToken?.trim()) return headerToken.trim();
  return null;
}

export function verifyAdminToken(token: string | null): AdminSession {
  cleanupExpired();
  if (!token) {
    throw new AppError('API_KEY_REQUIRED', '请先登录管理台');
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new AppError('API_KEY_INVALID', '会话无效，请重新登录');
  }
  const [payload, sig] = parts as [string, string];
  if (revokedTokens.has(sig)) {
    throw new AppError('API_KEY_INVALID', '会话已退出，请重新登录');
  }
  const expectedSig = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (!safeEqualText(sig, expectedSig)) {
    throw new AppError('API_KEY_INVALID', '会话签名无效，请重新登录');
  }
  let parsed: { sub?: string; exp?: number; mode?: string };
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
      mode?: string;
    };
  } catch {
    throw new AppError('API_KEY_INVALID', '会话载荷损坏，请重新登录');
  }
  if (!parsed.sub || !parsed.exp || parsed.exp <= Date.now()) {
    throw new AppError('API_KEY_INVALID', '会话已过期，请重新登录');
  }
  const mode: AdminSessionMode =
    parsed.mode === 'preview' || parsed.mode === 'full'
      ? parsed.mode
      : isPreviewModeEnabled()
        ? 'preview'
        : 'full';
  return { username: parsed.sub, expiresAt: parsed.exp, mode };
}

export function revokeAdminToken(token: string | null): void {
  if (!token) return;
  const parts = token.split('.');
  if (parts.length !== 2) return;
  revokedTokens.set(parts[1]!, Date.now() + SESSION_TTL_MS);
}

/**
 * 管理台会话强制校验：
 * - 运行环境默认开启（REQUIRE_ADMIN_AUTH !== 'false'）
 * - 测试环境默认关闭以兼容未带登录态的路由测试，除非显式设置 REQUIRE_ADMIN_AUTH=true
 */
export function isAdminAuthRequired(): boolean {
  const env = (process.env.REQUIRE_ADMIN_AUTH ?? '').trim().toLowerCase();
  if (env === 'true' || env === '1') return true;
  if (env === 'false' || env === '0') return false;
  if (isPreviewModeEnabled()) return false;
  return process.env.NODE_ENV !== 'test';
}

export function resetAdminAuthForTests(): void {
  usedNonces.clear();
  revokedTokens.clear();
  loginFailures.clear();
}
