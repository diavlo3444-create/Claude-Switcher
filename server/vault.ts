import crypto from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';

export interface EncryptedBlob {
  iv: string;
  authTag: string;
  ciphertext: string;
}

export interface StoredClaudeCredential {
  vaultAccountId: string;
  vaultSessionId: string;
  label: string;
  email: string;
  planTier: string;
  modelPreference: string;
  organizationId?: string;
  organizationName?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  verifiedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface SafeClaudeCredentialSummary {
  vaultAccountId: string;
  label: string;
  email: string;
  planTier: string;
  modelPreference: string;
  organizationId?: string;
  organizationName?: string;
  expiresAt?: number;
  verifiedAt: string;
  hasRefreshToken: boolean;
}

export interface OAuthStatePayload {
  state: string;
  codeVerifier: string;
  vaultSessionId: string;
  label: string;
  emailHint: string;
  planTier: string;
  modelPreference: string;
  redirectUri: string;
  exp: number;
}

export interface VaultKeyMaterial {
  key: Buffer;
  persistentKeyConfigured: boolean;
}

const SESSION_COOKIE_NAME = 'relay_vault_sid';
const OAUTH_STATE_COOKIE_NAME = 'relay_oauth_state';
const VAULT_CHUNK_PREFIX = 'relay_vault_c';
const MAX_VAULT_CHUNKS = 8;
const CHUNK_SIZE = 3200;
const DEFAULT_VAULT_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const OAUTH_STATE_TTL_SEC = 60 * 10; // 10 minutes

let ephemeralProcessKey: Buffer | null = null;

export function resetEphemeralKeyForTests(): void {
  ephemeralProcessKey = null;
}

export function resolveVaultKey(secretOverride?: string): VaultKeyMaterial {
  const configured = (secretOverride ?? process.env.TOKEN_ENCRYPTION_KEY ?? '').trim();
  if (configured.length > 0) {
    return {
      key: crypto.scryptSync(configured, 'relay-claude-token-vault-v2', 32),
      persistentKeyConfigured: true,
    };
  }
  if (!ephemeralProcessKey) {
    ephemeralProcessKey = crypto.randomBytes(32);
  }
  return {
    key: ephemeralProcessKey,
    persistentKeyConfigured: false,
  };
}

export function encryptJson<T>(payload: T, key: Buffer): EncryptedBlob {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const json = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64url'),
    authTag: authTag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  };
}

export function decryptJson<T>(blob: EncryptedBlob, key: Buffer): T {
  const iv = Buffer.from(blob.iv, 'base64url');
  const authTag = Buffer.from(blob.authTag, 'base64url');
  const ciphertext = Buffer.from(blob.ciphertext, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}

export function serializeEncryptedToken<T>(payload: T, key: Buffer): string {
  const blob = encryptJson(payload, key);
  return `${blob.iv}.${blob.authTag}.${blob.ciphertext}`;
}

export function deserializeEncryptedToken<T>(token: string, key: Buffer): T | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [iv, authTag, ciphertext] = parts;
  if (!iv || !authTag || !ciphertext) return null;
  try {
    return decryptJson<T>({ iv, authTag, ciphertext }, key);
  } catch {
    return null;
  }
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string; state: string } {
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('hex');
  return { codeVerifier, codeChallenge, state };
}

export function toSafeSummary(entry: StoredClaudeCredential): SafeClaudeCredentialSummary {
  return {
    vaultAccountId: entry.vaultAccountId,
    label: entry.label,
    email: entry.email,
    planTier: entry.planTier,
    modelPreference: entry.modelPreference,
    organizationId: entry.organizationId,
    organizationName: entry.organizationName,
    expiresAt: entry.expiresAt,
    verifiedAt: entry.verifiedAt,
    hasRefreshToken: Boolean(entry.refreshToken),
  };
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function appendSetCookie(res: ServerResponse, cookieValue: string): void {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) {
    res.setHeader('Set-Cookie', [cookieValue]);
    return;
  }
  if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing.map(String), cookieValue]);
    return;
  }
  res.setHeader('Set-Cookie', [String(existing), cookieValue]);
}

function formatCookie(name: string, value: string, maxAgeSec: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${maxAgeSec}`;
}

export function ensureVaultSessionId(
  req: Pick<IncomingMessage, 'headers'>,
  res?: ServerResponse,
): string {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies[SESSION_COOKIE_NAME];
  if (existing && /^[a-f0-9]{32,64}$/.test(existing)) {
    return existing;
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  if (res) {
    appendSetCookie(res, formatCookie(SESSION_COOKIE_NAME, fresh, DEFAULT_VAULT_TTL_SEC));
  }
  return fresh;
}

export function sealOAuthState(
  payload: OAuthStatePayload,
  res: ServerResponse,
  secretOverride?: string,
): string {
  const { key } = resolveVaultKey(secretOverride);
  const token = serializeEncryptedToken(payload, key);
  appendSetCookie(res, formatCookie(OAUTH_STATE_COOKIE_NAME, token, OAUTH_STATE_TTL_SEC));
  return token;
}

export function consumeOAuthState(
  req: Pick<IncomingMessage, 'headers'>,
  res: ServerResponse,
  expectedState: string,
  secretOverride?: string,
): OAuthStatePayload | null {
  const cookies = parseCookies(req.headers.cookie);
  const raw = cookies[OAUTH_STATE_COOKIE_NAME];
  // Always clear the single-use OAuth state cookie immediately
  appendSetCookie(res, formatCookie(OAUTH_STATE_COOKIE_NAME, '', 0));

  if (!raw || !expectedState) return null;
  const { key } = resolveVaultKey(secretOverride);
  const parsed = deserializeEncryptedToken<OAuthStatePayload>(raw, key);
  if (!parsed) return null;
  if (parsed.state !== expectedState) return null;
  if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;
  if (!parsed.codeVerifier || !parsed.redirectUri || !parsed.vaultSessionId) return null;
  return parsed;
}

interface KvConfig {
  url: string;
  token: string;
}

export function getKvConfig(): KvConfig | null {
  const url = (process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL ?? '').trim();
  const token = (process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
  if (url && token && /^https:\/\//i.test(url)) {
    return { url: url.replace(/\/+$/, ''), token };
  }
  return null;
}

async function kvGet(kv: KvConfig, key: string): Promise<string | null> {
  try {
    const res = await fetch(`${kv.url}/get/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${kv.token}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: unknown };
    return typeof data.result === 'string' ? data.result : null;
  } catch {
    return null;
  }
}

async function kvSetEx(kv: KvConfig, key: string, ttlSec: number, value: string): Promise<boolean> {
  try {
    const res = await fetch(`${kv.url}/set/${encodeURIComponent(key)}/${encodeURIComponent(value)}/EX/${ttlSec}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${kv.token}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function readEncryptedVaultCookie(
  cookies: Record<string, string>,
  vaultSessionId: string,
  secretOverride?: string,
): StoredClaudeCredential[] {
  const countRaw = cookies[`${VAULT_CHUNK_PREFIX}_n`];
  const chunkCount = countRaw ? Number(countRaw) : 0;
  if (!Number.isInteger(chunkCount) || chunkCount <= 0 || chunkCount > MAX_VAULT_CHUNKS) {
    return [];
  }

  let combined = '';
  for (let i = 0; i < chunkCount; i++) {
    const part = cookies[`${VAULT_CHUNK_PREFIX}_${i}`];
    if (typeof part !== 'string' || !part) {
      return [];
    }
    combined += part;
  }

  const { key } = resolveVaultKey(secretOverride);
  const parsed = deserializeEncryptedToken<{ sid: string; accounts: StoredClaudeCredential[] }>(
    combined,
    key,
  );
  if (!parsed || parsed.sid !== vaultSessionId || !Array.isArray(parsed.accounts)) {
    return [];
  }
  return parsed.accounts.filter(
    (entry) =>
      entry &&
      typeof entry.vaultAccountId === 'string' &&
      entry.vaultSessionId === vaultSessionId &&
      typeof entry.accessToken === 'string',
  );
}

export function writeEncryptedVaultCookie(
  res: ServerResponse,
  vaultSessionId: string,
  accounts: StoredClaudeCredential[],
  secretOverride?: string,
): void {
  if (accounts.length === 0) {
    appendSetCookie(res, formatCookie(`${VAULT_CHUNK_PREFIX}_n`, '0', 0));
    for (let i = 0; i < MAX_VAULT_CHUNKS; i++) {
      appendSetCookie(res, formatCookie(`${VAULT_CHUNK_PREFIX}_${i}`, '', 0));
    }
    return;
  }

  const { key } = resolveVaultKey(secretOverride);
  const sealed = serializeEncryptedToken({ sid: vaultSessionId, accounts }, key);
  const chunks: string[] = [];
  for (let offset = 0; offset < sealed.length; offset += CHUNK_SIZE) {
    chunks.push(sealed.slice(offset, offset + CHUNK_SIZE));
  }

  if (chunks.length > MAX_VAULT_CHUNKS) {
    throw new Error('Encrypted credential cookie capacity exceeded. Configure KV_REST_API_URL for larger account pools.');
  }

  appendSetCookie(res, formatCookie(`${VAULT_CHUNK_PREFIX}_n`, String(chunks.length), DEFAULT_VAULT_TTL_SEC));
  for (let i = 0; i < MAX_VAULT_CHUNKS; i++) {
    if (i < chunks.length) {
      appendSetCookie(res, formatCookie(`${VAULT_CHUNK_PREFIX}_${i}`, chunks[i], DEFAULT_VAULT_TTL_SEC));
    } else {
      appendSetCookie(res, formatCookie(`${VAULT_CHUNK_PREFIX}_${i}`, '', 0));
    }
  }
}

export class PersistentTokenVault {
  private readonly secretOverride?: string;

  constructor(options?: { secretKey?: string }) {
    this.secretOverride = options?.secretKey;
  }

  public get storageBackend(): 'vercel_kv' | 'encrypted_http_only_cookie' {
    return getKvConfig() ? 'vercel_kv' : 'encrypted_http_only_cookie';
  }

  public get isPersistentAcrossColdStarts(): boolean {
    const kv = getKvConfig();
    const { persistentKeyConfigured } = resolveVaultKey(this.secretOverride);
    return Boolean(kv) || persistentKeyConfigured;
  }

  public async loadAccounts(
    req: Pick<IncomingMessage, 'headers'>,
    vaultSessionId: string,
  ): Promise<StoredClaudeCredential[]> {
    const kv = getKvConfig();
    if (kv) {
      const raw = await kvGet(kv, `relay:vault:${vaultSessionId}`);
      if (raw) {
        const { key } = resolveVaultKey(this.secretOverride);
        const parsed = deserializeEncryptedToken<{ sid: string; accounts: StoredClaudeCredential[] }>(
          raw,
          key,
        );
        if (parsed && parsed.sid === vaultSessionId && Array.isArray(parsed.accounts)) {
          return parsed.accounts.filter((a) => a.vaultSessionId === vaultSessionId);
        }
      }
      return [];
    }

    const cookies = parseCookies(req.headers.cookie);
    return readEncryptedVaultCookie(cookies, vaultSessionId, this.secretOverride);
  }

  public async saveAccounts(
    res: ServerResponse,
    vaultSessionId: string,
    accounts: StoredClaudeCredential[],
  ): Promise<void> {
    const scoped = accounts.filter((a) => a.vaultSessionId === vaultSessionId);
    const kv = getKvConfig();
    if (kv) {
      const { key } = resolveVaultKey(this.secretOverride);
      const sealed = serializeEncryptedToken({ sid: vaultSessionId, accounts: scoped }, key);
      const savedToKv = await kvSetEx(kv, `relay:vault:${vaultSessionId}`, DEFAULT_VAULT_TTL_SEC, sealed);
      if (savedToKv) {
        return;
      }
    }

    writeEncryptedVaultCookie(res, vaultSessionId, scoped, this.secretOverride);
  }

  public async upsertCredential(
    req: Pick<IncomingMessage, 'headers'>,
    res: ServerResponse,
    entry: StoredClaudeCredential,
  ): Promise<SafeClaudeCredentialSummary> {
    const existing = await this.loadAccounts(req, entry.vaultSessionId);
    const next = existing.filter((a) => a.vaultAccountId !== entry.vaultAccountId);
    next.push(entry);
    await this.saveAccounts(res, entry.vaultSessionId, next);
    return toSafeSummary(entry);
  }

  public async getCredential(
    req: Pick<IncomingMessage, 'headers'>,
    vaultSessionId: string,
    vaultAccountId: string,
  ): Promise<StoredClaudeCredential | null> {
    const accounts = await this.loadAccounts(req, vaultSessionId);
    return (
      accounts.find(
        (a) => a.vaultSessionId === vaultSessionId && a.vaultAccountId === vaultAccountId,
      ) ?? null
    );
  }

  public async updateTokens(
    req: Pick<IncomingMessage, 'headers'>,
    res: ServerResponse,
    vaultSessionId: string,
    vaultAccountId: string,
    tokens: { accessToken: string; refreshToken?: string; expiresAt?: number; verifiedAt?: string },
  ): Promise<SafeClaudeCredentialSummary | null> {
    const accounts = await this.loadAccounts(req, vaultSessionId);
    const idx = accounts.findIndex(
      (a) => a.vaultSessionId === vaultSessionId && a.vaultAccountId === vaultAccountId,
    );
    if (idx === -1) return null;

    const current = accounts[idx];
    const updated: StoredClaudeCredential = {
      ...current,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? current.refreshToken,
      expiresAt: tokens.expiresAt ?? current.expiresAt,
      verifiedAt: tokens.verifiedAt ?? current.verifiedAt,
      updatedAt: new Date().toISOString(),
    };

    const next = [...accounts];
    next[idx] = updated;
    await this.saveAccounts(res, vaultSessionId, next);
    return toSafeSummary(updated);
  }

  public async listSafeAccounts(
    req: Pick<IncomingMessage, 'headers'>,
    vaultSessionId: string,
  ): Promise<SafeClaudeCredentialSummary[]> {
    const accounts = await this.loadAccounts(req, vaultSessionId);
    return accounts.map(toSafeSummary);
  }

  public async deleteCredential(
    req: Pick<IncomingMessage, 'headers'>,
    res: ServerResponse,
    vaultSessionId: string,
    vaultAccountId: string,
  ): Promise<boolean> {
    const accounts = await this.loadAccounts(req, vaultSessionId);
    const next = accounts.filter((a) => a.vaultAccountId !== vaultAccountId);
    if (next.length === accounts.length) return false;
    await this.saveAccounts(res, vaultSessionId, next);
    return true;
  }
}

export interface UsageLimitDetectionResult {
  isUsageLimit: boolean;
  reason: 'rate_limit' | 'overloaded' | 'quota';
  httpStatus: number;
  retryAfterSec: number;
  resetAtIso?: string;
  detailMessage: string;
}

export function parseRetryAfterSeconds(headers: Headers): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const numeric = Number(retryAfter);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.min(86400, Math.round(numeric));
    }
    const parsedDate = Date.parse(retryAfter);
    if (!Number.isNaN(parsedDate)) {
      const diff = Math.ceil((parsedDate - Date.now()) / 1000);
      if (diff > 0) return Math.min(86400, diff);
    }
  }

  const resetHeader =
    headers.get('anthropic-ratelimit-unified-reset') ??
    headers.get('anthropic-ratelimit-requests-reset') ??
    headers.get('anthropic-ratelimit-tokens-reset');
  if (resetHeader) {
    const numeric = Number(resetHeader);
    if (Number.isFinite(numeric) && numeric > 1_000_000_000) {
      const diff = Math.ceil(numeric - Date.now() / 1000);
      if (diff > 0) return Math.min(86400, diff);
    }
    const parsedDate = Date.parse(resetHeader);
    if (!Number.isNaN(parsedDate)) {
      const diff = Math.ceil((parsedDate - Date.now()) / 1000);
      if (diff > 0) return Math.min(86400, diff);
    }
  }

  return 60;
}

export function detectClaudeUsageLimit(
  status: number,
  bodyText: string,
  headers?: Headers,
): UsageLimitDetectionResult | null {
  let errorType = '';
  let errorMessage = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { type?: string; message?: string } };
    errorType = parsed.error?.type ?? '';
    errorMessage = parsed.error?.message ?? '';
  } catch {
    errorMessage = bodyText;
  }

  const combined = `${errorType} ${errorMessage}`.toLowerCase();
  const isOverloaded = status === 529 || /overloaded/.test(combined);
  const isRateOrQuota =
    status === 429 ||
    /rate_limit|rate limit|usage limit|quota|too many requests|limit reached|exceeded your.*limit|credit balance/.test(
      combined,
    );

  if (!isOverloaded && !isRateOrQuota) {
    return null;
  }

  const retryAfterSec = headers ? parseRetryAfterSeconds(headers) : 60;
  const resetAtIso = new Date(Date.now() + retryAfterSec * 1000).toISOString();
  const reason: UsageLimitDetectionResult['reason'] = isOverloaded
    ? 'overloaded'
    : /quota|usage limit|credit/.test(combined)
      ? 'quota'
      : 'rate_limit';

  return {
    isUsageLimit: true,
    reason,
    httpStatus: status,
    retryAfterSec,
    resetAtIso,
    detailMessage:
      errorMessage ||
      (isOverloaded
        ? 'Claude is temporarily overloaded (HTTP 529).'
        : 'Claude usage or rate limit reached (HTTP 429).'),
  };
}
