import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { AppError } from '@/core/errors';
import { settingsStore } from '@/infra/settings';
import { isPreviewModeEnabled } from '@/services/admin-auth';

export interface ApiKeyRecord {
  id: string;
  name: string;
  prefix: string;
  secretHash: string;
  previewSecret?: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  calls: number;
  maxCalls?: number | null;
  status: 'active' | 'revoked';
}

export type PublicApiKey = Omit<ApiKeyRecord, 'secretHash' | 'previewSecret'> & {
  secret?: string;
};

const PREVIEW_KEY_COUNT = 3;
const DEFAULT_PREVIEW_KEY_MAX_CALLS = 100;

function previewKeyMaxCalls(): number {
  const raw = Number(process.env.PREVIEW_KEY_MAX_CALLS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_PREVIEW_KEY_MAX_CALLS;
}

const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test';
}

function defaultKeysFile(): string | null {
  if (process.env.API_KEYS_FILE) return resolve(process.env.API_KEYS_FILE);
  if (isTestEnv()) return null;
  return resolve(process.cwd(), 'data/api-keys.json');
}

function sha256(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function generateSecret(): { secret: string; prefix: string } {
  const bytes = randomBytes(24);
  let body = '';
  for (let i = 0; i < bytes.length; i++) {
    body += ALPHABET[bytes[i]! % ALPHABET.length];
  }
  const secret = `ak_live_${body}`;
  return { secret, prefix: secret.slice(0, 12) };
}

function toPublic(row: ApiKeyRecord): PublicApiKey {
  const { secretHash: _secretHash, previewSecret, ...rest } = row;
  if (previewSecret && row.status === 'active' && isPreviewModeEnabled()) {
    return { ...rest, secret: previewSecret };
  }
  return rest;
}

class ApiKeyStore {
  private loaded = false;
  private rows: ApiKeyRecord[] = [];
  private fileOverride: string | null | undefined = undefined;

  private get filePath(): string | null {
    return this.fileOverride !== undefined ? this.fileOverride : defaultKeysFile();
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      this.loaded = true;
      const file = this.filePath;
      if (!file || !existsSync(file)) {
        this.rows = [];
      } else {
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8'));
          this.rows = Array.isArray(parsed) ? (parsed as ApiKeyRecord[]) : [];
        } catch {
          this.rows = [];
        }
      }
    }
    if (isPreviewModeEnabled()) {
      this.ensurePreviewKeys();
    }
  }

  private ensurePreviewKeys(): void {
    const existingPreviewCount = this.rows.filter((r) => Boolean(r.previewSecret)).length;
    if (existingPreviewCount >= PREVIEW_KEY_COUNT) return;

    const maxCalls = previewKeyMaxCalls();
    const toAdd = PREVIEW_KEY_COUNT - existingPreviewCount;
    for (let i = 0; i < toAdd; i++) {
      const index = existingPreviewCount + i + 1;
      const { secret, prefix } = generateSecret();
      this.rows.push({
        id: `key_preview_${index}_${randomBytes(4).toString('hex')}`,
        name: `预览体验密钥 #${index}`,
        prefix,
        secretHash: sha256(secret),
        previewSecret: secret,
        scopes: ['parse:read', 'media:proxy'],
        createdAt: Date.now(),
        lastUsedAt: null,
        calls: 0,
        maxCalls,
        status: 'active',
      });
    }
    this.persist();
  }

  private persist(): void {
    const file = this.filePath;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(this.rows, null, 2), 'utf8');
  }

  list(): PublicApiKey[] {
    this.ensureLoaded();
    return this.rows.map(toPublic);
  }

  create(
    name: string,
    scopes: string[],
    options?: { maxCalls?: number | null },
  ): { key: PublicApiKey; secret: string } {
    this.ensureLoaded();
    const cleanName = name.trim();
    if (!cleanName) {
      throw new AppError('INVALID_URL', '密钥名称不能为空');
    }
    const cleanScopes = scopes.filter((s) => s === 'parse:read' || s === 'media:proxy');
    if (cleanScopes.length === 0) {
      throw new AppError('INVALID_URL', '至少需要选择一个权限范围');
    }
    const rawMaxCalls = options?.maxCalls;
    const maxCalls =
      typeof rawMaxCalls === 'number' && Number.isFinite(rawMaxCalls) && rawMaxCalls > 0
        ? Math.floor(rawMaxCalls)
        : null;

    const { secret, prefix } = generateSecret();
    const record: ApiKeyRecord = {
      id: `key_${randomBytes(6).toString('hex')}`,
      name: cleanName,
      prefix,
      secretHash: sha256(secret),
      ...(isPreviewModeEnabled() || maxCalls !== null ? { previewSecret: secret } : {}),
      scopes: cleanScopes,
      createdAt: Date.now(),
      lastUsedAt: null,
      calls: 0,
      ...(maxCalls !== null ? { maxCalls } : {}),
      status: 'active',
    };
    this.rows.unshift(record);
    this.persist();
    return { key: toPublic(record), secret };
  }

  revoke(id: string): PublicApiKey {
    this.ensureLoaded();
    const target = this.rows.find((r) => r.id === id);
    if (!target) {
      throw new AppError('CONTENT_NOT_FOUND', '密钥不存在');
    }
    target.status = 'revoked';
    this.persist();
    return toPublic(target);
  }

  verifyAndTouch(secret: string | null, requiredScope: string): PublicApiKey {
    this.ensureLoaded();
    if (!secret) {
      throw new AppError(
        'API_KEY_REQUIRED',
        '缺少 API 密钥，请在请求头传入 Authorization: Bearer <key> 或 X-API-Key；可直接前往 https://hey-yx.com/allparse 获取共享密钥调用',
      );
    }
    const hash = sha256(secret.trim());
    const found = this.rows.find((r) => r.secretHash === hash);
    if (!found || found.status !== 'active') {
      throw new AppError(
        'API_KEY_INVALID',
        'API 密钥无效或已吊销；可直接前往 https://hey-yx.com/allparse 获取最新共享密钥调用',
      );
    }
    if (!found.scopes.includes(requiredScope)) {
      throw new AppError('API_KEY_FORBIDDEN', `当前密钥缺少 ${requiredScope} 权限`, { scope: requiredScope });
    }
    if (typeof found.maxCalls === 'number' && found.maxCalls > 0 && found.calls >= found.maxCalls) {
      throw new AppError(
        'RATE_LIMITED',
        `API 密钥调用次数已达上限 (${found.calls}/${found.maxCalls})，请更换其他可用密钥`,
        { keyId: found.id, calls: found.calls, maxCalls: found.maxCalls },
      );
    }
    found.calls += 1;
    found.lastUsedAt = Date.now();
    this.persist();
    return toPublic(found);
  }

  resetForTests(filePath: string | null = null): void {
    this.fileOverride = filePath;
    this.loaded = false;
    this.rows = [];
  }
}

export const apiKeyStore = new ApiKeyStore();

/**
 * 是否强制校验 API 密钥：
 * - 运行环境默认开启（REQUIRE_API_KEY !== 'false'）
 * - 测试环境（NODE_ENV === 'test'）默认关闭以兼容既有路由回归测试，除非显式设置 REQUIRE_API_KEY=true
 */
export function isApiKeyRequired(): boolean {
  const override = settingsStore.isApiKeyRequiredOverride();
  if (override !== undefined) return override;
  return !isTestEnv();
}

export function extractApiKey(request: Request): string | null {
  const auth = request.headers.get('authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  const headerKey = request.headers.get('x-api-key');
  if (headerKey?.trim()) return headerKey.trim();
  try {
    const url = new URL(request.url);
    const queryKey = url.searchParams.get('api_key');
    if (queryKey?.trim()) return queryKey.trim();
  } catch {
    // ignore malformed URL
  }
  return null;
}
