import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Platform } from '@/types/platform';

export interface RuntimeSettings {
  httpsProxy?: string;
  proxyYoutube?: string;
  proxyInstagram?: string;
  proxyTiktok?: string;
  proxyTwitter?: string;
  proxyXhs?: string;
  proxyXhsApi?: string;
  proxyXhsAuth?: string;
  mediaProxyEnabled?: boolean;
  mediaProxyConcurrency?: number;
  proxySecret?: string;
  requireApiKey?: boolean;
  browserFallback?: boolean;
  igGraphqlDocId?: string;
  douyinUifid?: string;
  douyinTtwid?: string;
}

export type SettingSource = 'panel' | 'env' | 'default';

export interface SettingsSnapshot {
  settings: {
    httpsProxy: string;
    proxyYoutube: string;
    proxyInstagram: string;
    proxyTiktok: string;
    proxyTwitter: string;
    proxyXhs: string;
    proxyXhsApi: string;
    proxyXhsAuth: string;
    mediaProxyEnabled: boolean;
    mediaProxyConcurrency: number;
    proxySecret: string;
    requireApiKey: boolean;
    browserFallback: boolean;
    igGraphqlDocId: string;
    douyinUifid: string;
    douyinTtwid: string;
  };
  sources: Record<keyof RuntimeSettings, SettingSource>;
  envDefaults: {
    httpsProxy: string;
    proxyYoutube: string;
    proxyInstagram: string;
    proxyTiktok: string;
    proxyTwitter: string;
    proxyXhs: string;
    hasProxyXhsApiEnv: boolean;
    hasProxyXhsAuthEnv: boolean;
    mediaProxyEnabled: boolean;
    mediaProxyConcurrency: number;
    hasProxySecretEnv: boolean;
    requireApiKey: boolean;
    browserFallback: boolean;
    igGraphqlDocId: string;
    hasDouyinUifidEnv: boolean;
    hasDouyinTtwidEnv: boolean;
  };
}

function isTestEnv(): boolean {
  return process.env.NODE_ENV === 'test';
}

function defaultSettingsFile(): string | null {
  if (process.env.SETTINGS_FILE) return resolve(process.env.SETTINGS_FILE);
  if (isTestEnv()) return null;
  return resolve(process.cwd(), 'data/settings.json');
}

function cleanStr(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampConcurrency(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
  return Math.max(1, Math.min(20, Math.round(val)));
}

function parseBoolEnv(raw: string | undefined): boolean | undefined {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'off') return false;
  return undefined;
}

class SettingsStore {
  private loaded = false;
  private data: RuntimeSettings = {};

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const file = defaultSettingsFile();
    if (!file || !existsSync(file)) {
      this.data = {};
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.data = raw as RuntimeSettings;
      }
    } catch {
      this.data = {};
    }
  }

  private persist(): void {
    const file = defaultSettingsFile();
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(this.data, null, 2), 'utf8');
  }

  getRaw(): RuntimeSettings {
    this.ensureLoaded();
    return { ...this.data };
  }

  update(patch: Partial<RuntimeSettings>): SettingsSnapshot {
    this.ensureLoaded();
    const next: RuntimeSettings = { ...this.data };

    const strFields = [
      'httpsProxy',
      'proxyYoutube',
      'proxyInstagram',
      'proxyTiktok',
      'proxyTwitter',
      'proxyXhs',
      'proxyXhsApi',
      'proxyXhsAuth',
      'proxySecret',
      'igGraphqlDocId',
      'douyinUifid',
      'douyinTtwid',
    ] as const;

    for (const key of strFields) {
      if (patch[key] !== undefined) {
        const cleaned = cleanStr(patch[key]);
        if (cleaned) next[key] = cleaned;
        else delete next[key];
      }
    }

    if (patch.mediaProxyEnabled !== undefined) {
      next.mediaProxyEnabled = Boolean(patch.mediaProxyEnabled);
    }
    if (patch.requireApiKey !== undefined) {
      next.requireApiKey = Boolean(patch.requireApiKey);
    }
    if (patch.browserFallback !== undefined) {
      next.browserFallback = Boolean(patch.browserFallback);
    }
    if (patch.mediaProxyConcurrency !== undefined) {
      const clamped = clampConcurrency(patch.mediaProxyConcurrency);
      if (clamped !== undefined) next.mediaProxyConcurrency = clamped;
      else delete next.mediaProxyConcurrency;
    }

    this.data = next;
    this.persist();
    return this.snapshot();
  }

  resetForTests(): void {
    this.loaded = true;
    this.data = {};
  }

  getPlatformProxyRaw(platform: Platform): string {
    this.ensureLoaded();
    const panelPlatformKey: Partial<Record<Platform, keyof RuntimeSettings>> = {
      youtube: 'proxyYoutube',
      instagram: 'proxyInstagram',
      tiktok: 'proxyTiktok',
      twitter: 'proxyTwitter',
      xhs: 'proxyXhs',
    };
    const pKey = panelPlatformKey[platform];
    const panelPlatform = pKey ? cleanStr(this.data[pKey]) : undefined;
    const envPlatform = cleanStr(process.env[`PROXY_${platform.toUpperCase()}`]);
    if (panelPlatform || envPlatform) return panelPlatform ?? envPlatform ?? '';

    // 国内平台不吃全局海外 HTTPS_PROXY，仅在显式配置 PROXY_<PLATFORM> 时走代理
    if (platform === 'douyin' || platform === 'kuaishou' || platform === 'bilibili' || platform === 'weibo' || platform === 'xhs') {
      return '';
    }

    const panelGlobal = cleanStr(this.data.httpsProxy);
    const envGlobal = cleanStr(process.env.HTTPS_PROXY);
    return panelGlobal ?? envGlobal ?? '';
  }

  getDynamicProxyConfig(platform: Platform): { apiUrl?: string; auth?: string } {
    this.ensureLoaded();
    if (platform === 'xhs') {
      return {
        apiUrl: cleanStr(this.data.proxyXhsApi) ?? cleanStr(process.env.PROXY_XHS_API),
        auth: cleanStr(this.data.proxyXhsAuth) ?? cleanStr(process.env.PROXY_XHS_AUTH),
      };
    }
    const ownApi = cleanStr(process.env[`PROXY_${platform.toUpperCase()}_API`]);
    if (ownApi) {
      return {
        apiUrl: ownApi,
        auth: cleanStr(process.env[`PROXY_${platform.toUpperCase()}_AUTH`]),
      };
    }
    // 国内其他平台（快手/B站/微博）默认共用小红书的动态提取配置（管理台 / PROXY_XHS_API）；
    // 抖音阿里云直连仅 ~0.4s 且无风控，不默认继承，避免被慢代理拖成 11s+；
    // 需要单独计费或单独线路时再配 PROXY_<PLATFORM>_API 覆盖
    if (platform === 'kuaishou' || platform === 'bilibili' || platform === 'weibo') {
      return {
        apiUrl: cleanStr(this.data.proxyXhsApi) ?? cleanStr(process.env.PROXY_XHS_API),
        auth: cleanStr(this.data.proxyXhsAuth) ?? cleanStr(process.env.PROXY_XHS_AUTH),
      };
    }
    return { apiUrl: ownApi, auth: cleanStr(process.env[`PROXY_${platform.toUpperCase()}_AUTH`]) };
  }

  isMediaProxyEnabled(): boolean {
    this.ensureLoaded();
    if (this.data.mediaProxyEnabled !== undefined) return this.data.mediaProxyEnabled;
    const envVal = parseBoolEnv(process.env.MEDIA_PROXY);
    if (envVal !== undefined) return envVal;
    return true;
  }

  getMediaProxyConcurrency(): number {
    this.ensureLoaded();
    if (this.data.mediaProxyConcurrency !== undefined) return this.data.mediaProxyConcurrency;
    const envNum = Number(process.env.MEDIA_PROXY_CONCURRENCY);
    return clampConcurrency(envNum) ?? 2;
  }

  getProxySecretOverride(): string | undefined {
    this.ensureLoaded();
    return cleanStr(this.data.proxySecret) ?? cleanStr(process.env.PROXY_SECRET);
  }

  isApiKeyRequiredOverride(): boolean | undefined {
    this.ensureLoaded();
    if (this.data.requireApiKey !== undefined) return this.data.requireApiKey;
    return parseBoolEnv(process.env.REQUIRE_API_KEY);
  }

  isBrowserFallbackEnabled(): boolean {
    this.ensureLoaded();
    if (this.data.browserFallback !== undefined) return this.data.browserFallback;
    return (process.env.BROWSER_FALLBACK ?? '').trim().toLowerCase() !== 'off';
  }

  getInstagramDocId(): string | undefined {
    this.ensureLoaded();
    return cleanStr(this.data.igGraphqlDocId) ?? cleanStr(process.env.IG_GRAPHQL_DOC_ID);
  }

  getDouyinUifid(): string | undefined {
    this.ensureLoaded();
    return cleanStr(this.data.douyinUifid) ?? cleanStr(process.env.DOUYIN_UIFID);
  }

  getDouyinTtwid(): string | undefined {
    this.ensureLoaded();
    return cleanStr(this.data.douyinTtwid) ?? cleanStr(process.env.DOUYIN_TTWID);
  }

  snapshot(): SettingsSnapshot {
    this.ensureLoaded();
    const envMediaEnabled = parseBoolEnv(process.env.MEDIA_PROXY);
    const envConcurrency = clampConcurrency(Number(process.env.MEDIA_PROXY_CONCURRENCY));
    const envRequireKey = parseBoolEnv(process.env.REQUIRE_API_KEY);
    const envBrowser = (process.env.BROWSER_FALLBACK ?? '').trim().toLowerCase() === 'off' ? false : undefined;

    const strVal = (panelVal: string | undefined, envVal: string | undefined): [string, SettingSource] => {
      const p = cleanStr(panelVal);
      if (p) return [p, 'panel'];
      const e = cleanStr(envVal);
      if (e) return [e, 'env'];
      return ['', 'default'];
    };

    const boolVal = (
      panelVal: boolean | undefined,
      envVal: boolean | undefined,
      def: boolean,
    ): [boolean, SettingSource] => {
      if (panelVal !== undefined) return [panelVal, 'panel'];
      if (envVal !== undefined) return [envVal, 'env'];
      return [def, 'default'];
    };

    const [httpsProxy, sHttpsProxy] = strVal(this.data.httpsProxy, process.env.HTTPS_PROXY);
    const [proxyYoutube, sYoutube] = strVal(this.data.proxyYoutube, process.env.PROXY_YOUTUBE);
    const [proxyInstagram, sInstagram] = strVal(this.data.proxyInstagram, process.env.PROXY_INSTAGRAM);
    const [proxyTiktok, sTiktok] = strVal(this.data.proxyTiktok, process.env.PROXY_TIKTOK);
    const [proxyTwitter, sTwitter] = strVal(this.data.proxyTwitter, process.env.PROXY_TWITTER);
    const [proxyXhs, sXhs] = strVal(this.data.proxyXhs, process.env.PROXY_XHS);
    const [proxyXhsApi, sXhsApi] = strVal(this.data.proxyXhsApi, process.env.PROXY_XHS_API);
    const [proxyXhsAuth, sXhsAuth] = strVal(this.data.proxyXhsAuth, process.env.PROXY_XHS_AUTH);
    const [proxySecret, sProxySecret] = strVal(this.data.proxySecret, process.env.PROXY_SECRET);
    const [igGraphqlDocId, sIgDoc] = strVal(this.data.igGraphqlDocId, process.env.IG_GRAPHQL_DOC_ID);
    const [douyinUifid, sUifid] = strVal(this.data.douyinUifid, process.env.DOUYIN_UIFID);
    const [douyinTtwid, sTtwid] = strVal(this.data.douyinTtwid, process.env.DOUYIN_TTWID);

    const [mediaProxyEnabled, sMediaEnabled] = boolVal(this.data.mediaProxyEnabled, envMediaEnabled, true);
    const [requireApiKey, sRequireKey] = boolVal(this.data.requireApiKey, envRequireKey, !isTestEnv());
    const [browserFallback, sBrowser] = boolVal(this.data.browserFallback, envBrowser, true);

    const mediaProxyConcurrency = this.data.mediaProxyConcurrency ?? envConcurrency ?? 2;
    const sConcurrency: SettingSource =
      this.data.mediaProxyConcurrency !== undefined ? 'panel' : envConcurrency !== undefined ? 'env' : 'default';

    return {
      settings: {
        httpsProxy,
        proxyYoutube,
        proxyInstagram,
        proxyTiktok,
        proxyTwitter,
        proxyXhs,
        proxyXhsApi,
        proxyXhsAuth,
        mediaProxyEnabled,
        mediaProxyConcurrency,
        proxySecret,
        requireApiKey,
        browserFallback,
        igGraphqlDocId,
        douyinUifid,
        douyinTtwid,
      },
      sources: {
        httpsProxy: sHttpsProxy,
        proxyYoutube: sYoutube,
        proxyInstagram: sInstagram,
        proxyTiktok: sTiktok,
        proxyTwitter: sTwitter,
        proxyXhs: sXhs,
        proxyXhsApi: sXhsApi,
        proxyXhsAuth: sXhsAuth,
        mediaProxyEnabled: sMediaEnabled,
        mediaProxyConcurrency: sConcurrency,
        proxySecret: sProxySecret,
        requireApiKey: sRequireKey,
        browserFallback: sBrowser,
        igGraphqlDocId: sIgDoc,
        douyinUifid: sUifid,
        douyinTtwid: sTtwid,
      },
      envDefaults: {
        httpsProxy: cleanStr(process.env.HTTPS_PROXY) ?? '',
        proxyYoutube: cleanStr(process.env.PROXY_YOUTUBE) ?? '',
        proxyInstagram: cleanStr(process.env.PROXY_INSTAGRAM) ?? '',
        proxyTiktok: cleanStr(process.env.PROXY_TIKTOK) ?? '',
        proxyTwitter: cleanStr(process.env.PROXY_TWITTER) ?? '',
        proxyXhs: cleanStr(process.env.PROXY_XHS) ?? '',
        hasProxyXhsApiEnv: Boolean(cleanStr(process.env.PROXY_XHS_API)),
        hasProxyXhsAuthEnv: Boolean(cleanStr(process.env.PROXY_XHS_AUTH)),
        mediaProxyEnabled: envMediaEnabled ?? true,
        mediaProxyConcurrency: envConcurrency ?? 2,
        hasProxySecretEnv: Boolean(cleanStr(process.env.PROXY_SECRET)),
        requireApiKey: envRequireKey ?? !isTestEnv(),
        browserFallback: envBrowser ?? true,
        igGraphqlDocId: cleanStr(process.env.IG_GRAPHQL_DOC_ID) ?? '',
        hasDouyinUifidEnv: Boolean(cleanStr(process.env.DOUYIN_UIFID)),
        hasDouyinTtwidEnv: Boolean(cleanStr(process.env.DOUYIN_TTWID)),
      },
    };
  }
}

export const settingsStore = new SettingsStore();

function maskProxyUrlList(raw: string): string {
  if (!raw) return '';
  return raw
    .split(',')
    .map((part) => part.trim().replace(/(https?:\/\/)[^/@\s]+@/gi, '$1***@'))
    .join(', ');
}

/** 预览模式下脱敏代理凭据与密钥字段，避免只读访客读取敏感凭据 */
export function maskSettingsForPreview(snapshot: SettingsSnapshot): SettingsSnapshot {
  const maskSecret = (val: string) => (val ? '••••••••' : '');
  return {
    ...snapshot,
    settings: {
      ...snapshot.settings,
      httpsProxy: maskSecret(snapshot.settings.httpsProxy),
      proxyYoutube: maskSecret(snapshot.settings.proxyYoutube),
      proxyInstagram: maskSecret(snapshot.settings.proxyInstagram),
      proxyTiktok: maskSecret(snapshot.settings.proxyTiktok),
      proxyTwitter: maskSecret(snapshot.settings.proxyTwitter),
      proxyXhs: maskSecret(snapshot.settings.proxyXhs),
      proxyXhsApi: maskSecret(snapshot.settings.proxyXhsApi),
      proxyXhsAuth: maskSecret(snapshot.settings.proxyXhsAuth),
      proxySecret: maskSecret(snapshot.settings.proxySecret),
      douyinUifid: maskSecret(snapshot.settings.douyinUifid),
      douyinTtwid: maskSecret(snapshot.settings.douyinTtwid),
    },
    envDefaults: {
      ...snapshot.envDefaults,
      httpsProxy: maskProxyUrlList(snapshot.envDefaults.httpsProxy),
      proxyYoutube: maskProxyUrlList(snapshot.envDefaults.proxyYoutube),
      proxyInstagram: maskProxyUrlList(snapshot.envDefaults.proxyInstagram),
      proxyTiktok: maskProxyUrlList(snapshot.envDefaults.proxyTiktok),
      proxyTwitter: maskProxyUrlList(snapshot.envDefaults.proxyTwitter),
    },
  };
}
