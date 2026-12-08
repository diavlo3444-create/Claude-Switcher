import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  EncryptedTokenVault,
  generatePkcePair,
  type StoredClaudeCredential,
} from './vault.ts';

test('generatePkcePair produces unique S256 challenge and verifier', () => {
  const a = generatePkcePair();
  const b = generatePkcePair();

  assert.ok(a.codeVerifier.length >= 43);
  assert.ok(a.codeChallenge.length >= 43);
  assert.notEqual(a.codeVerifier, b.codeVerifier);
  assert.notEqual(a.state, b.state);
});

test('EncryptedTokenVault encrypts credentials at rest and scopes access by vaultSessionId', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-vault-test-'));
  try {
    const vault = new EncryptedTokenVault({
      secretKey: 'test-encryption-passphrase-for-unit-test',
      vaultDir: tempDir,
    });

    const entry: StoredClaudeCredential = {
      vaultAccountId: 'va_123',
      vaultSessionId: 'sid_abc',
      label: 'Primary Org',
      email: 'ops@acme.io',
      planTier: 'Pro',
      modelPreference: 'Claude Sonnet 4.5',
      organizationId: 'org_999',
      organizationName: 'Acme Engineering',
      accessToken: 'sk-ant-oat01-super-secret-access',
      refreshToken: 'sk-ant-ort01-super-secret-refresh',
      expiresAt: Date.now() + 3600_000,
      verifiedAt: '2026-12-08T10:00:00.000Z',
      createdAt: '2026-12-08T10:00:00.000Z',
      updatedAt: '2026-12-08T10:00:00.000Z',
    };

    const summary = vault.saveCredential(entry);
    assert.equal(summary.vaultAccountId, 'va_123');
    assert.equal(summary.hasRefreshToken, true);
    assert.equal((summary as unknown as Record<string, unknown>).accessToken, undefined);
    assert.equal((summary as unknown as Record<string, unknown>).refreshToken, undefined);

    // Raw file on disk must never contain plaintext tokens
    const rawFile = fs.readFileSync(path.join(tempDir, 'vault.enc.json'), 'utf8');
    assert.equal(rawFile.includes('sk-ant-oat01-super-secret-access'), false);
    assert.equal(rawFile.includes('sk-ant-ort01-super-secret-refresh'), false);

    // Reload from disk using same key
    const reloaded = new EncryptedTokenVault({
      secretKey: 'test-encryption-passphrase-for-unit-test',
      vaultDir: tempDir,
    });

    const decrypted = reloaded.getCredential('sid_abc', 'va_123');
    assert.equal(decrypted?.accessToken, 'sk-ant-oat01-super-secret-access');
    assert.equal(decrypted?.organizationName, 'Acme Engineering');

    // Cross-session isolation
    assert.equal(reloaded.getCredential('sid_other', 'va_123'), null);
    assert.equal(reloaded.listSafeAccounts('sid_other').length, 0);
    assert.equal(reloaded.listSafeAccounts('sid_abc').length, 1);

    // Delete works
    assert.equal(reloaded.deleteCredential('sid_abc', 'va_123'), true);
    assert.equal(reloaded.getCredential('sid_abc', 'va_123'), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
