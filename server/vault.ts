import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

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

export interface VaultOptions {
  secretKey?: string;
  vaultDir?: string;
}

function deriveEncryptionKey(secret?: string): { key: Buffer; persisted: boolean } {
  const trimmed = (secret ?? '').trim();
  if (trimmed.length > 0) {
    // Derive a deterministic 32-byte key from configured server secret
    const key = crypto.scryptSync(trimmed, 'relay-claude-token-vault-v1', 32);
    return { key, persisted: true };
  }
  return { key: crypto.randomBytes(32), persisted: false };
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

export class EncryptedTokenVault {
  private readonly key: Buffer;
  public readonly isPersisted: boolean;
  private readonly vaultFile: string | null;
  private entries = new Map<string, EncryptedBlob>();

  constructor(options: VaultOptions = {}) {
    const derived = deriveEncryptionKey(options.secretKey ?? process.env.TOKEN_ENCRYPTION_KEY);
    this.key = derived.key;
    this.isPersisted = derived.persisted;

    if (this.isPersisted) {
      const baseDir = path.resolve(options.vaultDir ?? path.join(process.cwd(), '.relay-vault'));
      const resolvedFile = path.resolve(baseDir, 'vault.enc.json');
      if (!resolvedFile.startsWith(baseDir + path.sep)) {
        throw new Error('Invalid vault storage path');
      }
      this.vaultFile = resolvedFile;
      this.loadFromDisk();
    } else {
      this.vaultFile = null;
    }
  }

  private loadFromDisk(): void {
    if (!this.vaultFile || !fs.existsSync(this.vaultFile)) return;
    try {
      const raw = fs.readFileSync(this.vaultFile, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, EncryptedBlob>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v.iv === 'string' && typeof v.authTag === 'string' && typeof v.ciphertext === 'string') {
            this.entries.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt vault file and keep clean state
    }
  }

  private flushToDisk(): void {
    if (!this.vaultFile) return;
    const dir = path.dirname(this.vaultFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const obj: Record<string, EncryptedBlob> = {};
    for (const [k, v] of this.entries.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(this.vaultFile, JSON.stringify(obj, null, 2), { mode: 0o600 });
  }

  private compositeKey(vaultSessionId: string, vaultAccountId: string): string {
    return `${vaultSessionId}:${vaultAccountId}`;
  }

  public saveCredential(entry: StoredClaudeCredential): SafeClaudeCredentialSummary {
    const blob = encryptJson(entry, this.key);
    this.entries.set(this.compositeKey(entry.vaultSessionId, entry.vaultAccountId), blob);
    this.flushToDisk();
    return toSafeSummary(entry);
  }

  public getCredential(vaultSessionId: string, vaultAccountId: string): StoredClaudeCredential | null {
    const blob = this.entries.get(this.compositeKey(vaultSessionId, vaultAccountId));
    if (!blob) return null;
    try {
      const entry = decryptJson<StoredClaudeCredential>(blob, this.key);
      if (entry.vaultSessionId !== vaultSessionId || entry.vaultAccountId !== vaultAccountId) {
        return null;
      }
      return entry;
    } catch {
      return null;
    }
  }

  public updateTokens(
    vaultSessionId: string,
    vaultAccountId: string,
    tokens: { accessToken: string; refreshToken?: string; expiresAt?: number; verifiedAt?: string },
  ): SafeClaudeCredentialSummary | null {
    const existing = this.getCredential(vaultSessionId, vaultAccountId);
    if (!existing) return null;
    const updated: StoredClaudeCredential = {
      ...existing,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? existing.refreshToken,
      expiresAt: tokens.expiresAt ?? existing.expiresAt,
      verifiedAt: tokens.verifiedAt ?? existing.verifiedAt,
      updatedAt: new Date().toISOString(),
    };
    return this.saveCredential(updated);
  }

  public listSafeAccounts(vaultSessionId: string): SafeClaudeCredentialSummary[] {
    const prefix = `${vaultSessionId}:`;
    const list: SafeClaudeCredentialSummary[] = [];
    for (const [composite, blob] of this.entries.entries()) {
      if (!composite.startsWith(prefix)) continue;
      try {
        const entry = decryptJson<StoredClaudeCredential>(blob, this.key);
        if (entry.vaultSessionId === vaultSessionId) {
          list.push(toSafeSummary(entry));
        }
      } catch {
        // Skip entries failing decryption
      }
    }
    return list;
  }

  public deleteCredential(vaultSessionId: string, vaultAccountId: string): boolean {
    const deleted = this.entries.delete(this.compositeKey(vaultSessionId, vaultAccountId));
    if (deleted) {
      this.flushToDisk();
    }
    return deleted;
  }
}
