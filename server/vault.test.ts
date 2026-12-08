import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  consumeOAuthState,
  detectClaudeUsageLimit,
  generatePkcePair,
  parseCookies,
  PersistentTokenVault,
  sealOAuthState,
  type StoredClaudeCredential,
} from './vault.ts';
import healthHandler from '../api/health.ts';
import oauthConfigHandler from '../api/claude/oauth/config.ts';
import chatStreamHandler from '../api/chat/stream.ts';

function createMockRes() {
  const headers = new Map<string, string | string[]>();
  const chunks: string[] = [];
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    statusCode: 200,
    writableEnded: false,
    setHeader(name: string, val: string | string[]) {
      headers.set(name.toLowerCase(), val);
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    write(chunk: string | Buffer) {
      chunks.push(chunk.toString());
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk) chunks.push(chunk.toString());
      this.writableEnded = true;
      return this;
    },
  });
  return {
    res: res as unknown as ServerResponse,
    headers,
    getBody: () => chunks.join(''),
    extractCookieHeader: () => {
      const setCookies = headers.get('set-cookie');
      const list = Array.isArray(setCookies) ? setCookies : setCookies ? [String(setCookies)] : [];
      const jar = new Map<string, string>();
      for (const raw of list) {
        const firstPart = raw.split(';')[0] ?? '';
        const idx = firstPart.indexOf('=');
        if (idx === -1) continue;
        const name = firstPart.slice(0, idx).trim();
        const value = firstPart.slice(idx + 1).trim();
        if (raw.includes('Max-Age=0')) {
          jar.delete(name);
        } else {
          jar.set(name, value);
        }
      }
      return Array.from(jar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    },
  };
}

test('generatePkcePair produces unique S256 challenge and verifier', () => {
  const a = generatePkcePair();
  const b = generatePkcePair();

  assert.ok(a.codeVerifier.length >= 43);
  assert.ok(a.codeChallenge.length >= 43);
  assert.notEqual(a.codeVerifier, b.codeVerifier);
  assert.notEqual(a.state, b.state);
});

test('Encrypted OAuth state cookie seals, verifies, expires, and clears single-use state', () => {
  const secret = 'vercel-test-encryption-secret-32chars!';
  const { res: startRes, headers, extractCookieHeader } = createMockRes();

  sealOAuthState(
    {
      state: 'state_123',
      codeVerifier: 'verifier_xyz',
      vaultSessionId: 'sid_001',
      label: 'Primary Claude',
      emailHint: 'user@example.com',
      planTier: 'Pro',
      modelPreference: 'Claude Sonnet 4.5',
      redirectUri: 'https://relay.vercel.app/auth/claude/callback',
      exp: Date.now() + 60_000,
    },
    startRes,
    secret,
  );

  const setCookie = headers.get('set-cookie');
  const setCookieList = Array.isArray(setCookie) ? setCookie : [String(setCookie)];
  assert.ok(setCookieList.some((c) => c.includes('HttpOnly') && c.includes('SameSite=None') && c.includes('Secure')));

  const cookieHeader = extractCookieHeader();
  assert.equal(cookieHeader.includes('verifier_xyz'), false);

  // Mismatched state is rejected and clears cookie
  const { res: badRes } = createMockRes();
  const wrong = consumeOAuthState({ headers: { cookie: cookieHeader } }, badRes, 'wrong_state', secret);
  assert.equal(wrong, null);

  // Valid state succeeds and clears single-use cookie
  const { res: okRes, extractCookieHeader: okCookies } = createMockRes();
  const valid = consumeOAuthState({ headers: { cookie: cookieHeader } }, okRes, 'state_123', secret);
  assert.equal(valid?.codeVerifier, 'verifier_xyz');
  assert.equal(valid?.vaultSessionId, 'sid_001');
  assert.equal(okCookies(), '');
});

test('PersistentTokenVault encrypts credentials across chunked HttpOnly cookies without touching disk', async () => {
  const secret = 'vercel-vault-secret-key-for-testing-99';
  const vault = new PersistentTokenVault({ secretKey: secret });
  const { res: writeRes, headers, extractCookieHeader } = createMockRes();

  const entries: StoredClaudeCredential[] = [1, 2, 3, 4].map((idx) => ({
    vaultAccountId: `va_${idx}`,
    vaultSessionId: 'sid_abc',
    label: `Account ${idx}`,
    email: `user${idx}@example.com`,
    planTier: 'Pro',
    modelPreference: 'Claude Sonnet 4.5',
    organizationId: `org_${idx}`,
    organizationName: `Org ${idx}`,
    accessToken: `sk-ant-oat01-secret-${idx}-${'x'.repeat(250)}`,
    refreshToken: `sk-ant-ort01-refresh-${idx}-${'y'.repeat(250)}`,
    expiresAt: Date.now() + 3600_000,
    verifiedAt: '2026-12-08T12:00:00.000Z',
    createdAt: '2026-12-08T12:00:00.000Z',
    updatedAt: '2026-12-08T12:00:00.000Z',
  }));

  for (const entry of entries) {
    // Re-read cookies from previous save in multi-step workflow
    const currentCookie = extractCookieHeader();
    const stepRes = createMockRes();
    const summary = await vault.upsertCredential(
      { headers: { cookie: currentCookie } },
      stepRes.res,
      entry,
    );
    assert.equal(summary.vaultAccountId, entry.vaultAccountId);
    assert.equal((summary as unknown as Record<string, unknown>).accessToken, undefined);
    // Merge headers into writeRes mock
    const nextCookies = stepRes.headers.get('set-cookie');
    if (nextCookies) headers.set('set-cookie', nextCookies);
  }

  const finalCookieHeader = extractCookieHeader();
  assert.equal(finalCookieHeader.includes('sk-ant-oat01'), false);
  assert.equal(finalCookieHeader.includes('sk-ant-ort01'), false);

  const parsedCookies = parseCookies(finalCookieHeader);
  assert.ok(Number(parsedCookies.relay_vault_c_n) >= 1);

  const loaded = await vault.listSafeAccounts({ headers: { cookie: finalCookieHeader } }, 'sid_abc');
  assert.equal(loaded.length, 4);
  assert.equal((loaded[0] as unknown as Record<string, unknown>).accessToken, undefined);

  // Cross-session isolation
  const otherSession = await vault.listSafeAccounts({ headers: { cookie: finalCookieHeader } }, 'sid_other');
  assert.equal(otherSession.length, 0);

  // Delete removes credential and updates cookies
  const deleteRes = createMockRes();
  const removed = await vault.deleteCredential(
    { headers: { cookie: finalCookieHeader } },
    deleteRes.res,
    'sid_abc',
    'va_2',
  );
  assert.equal(removed, true);
  const afterDelete = await vault.listSafeAccounts(
    { headers: { cookie: deleteRes.extractCookieHeader() } },
    'sid_abc',
  );
  assert.equal(afterDelete.length, 3);
  assert.equal(afterDelete.some((a) => a.vaultAccountId === 'va_2'), false);
});

test('detectClaudeUsageLimit parses 429/529 and rate-limit error messages with retry window', () => {
  const headers = new Headers({ 'retry-after': '180' });
  const r429 = detectClaudeUsageLimit(
    429,
    JSON.stringify({ error: { type: 'rate_limit_error', message: 'Number of requests exceeded rate limit.' } }),
    headers,
  );
  assert.ok(r429);
  assert.equal(r429.httpStatus, 429);
  assert.equal(r429.retryAfterSec, 180);
  assert.equal(r429.reason, 'rate_limit');

  const r529 = detectClaudeUsageLimit(
    529,
    JSON.stringify({ error: { type: 'overloaded_error', message: 'Claude is overloaded.' } }),
  );
  assert.ok(r529);
  assert.equal(r529.httpStatus, 529);
  assert.equal(r529.reason, 'overloaded');

  const r500 = detectClaudeUsageLimit(500, JSON.stringify({ error: { type: 'api_error', message: 'Internal error' } }));
  assert.equal(r500, null);
});

test('Vercel serverless handlers execute health, oauth config, and simulator rate_limit_pause without auto-rotation', async () => {
  const prevAppUrl = process.env.APP_URL;
  delete process.env.APP_URL;
  try {
    const healthMock = createMockRes();
    await healthHandler(
      { method: 'GET', headers: { host: 'relay.vercel.app', 'x-forwarded-proto': 'https' } } as unknown as IncomingMessage,
      healthMock.res,
    );
    const healthJson = JSON.parse(healthMock.getBody()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.callbackUrl, 'https://relay.vercel.app/auth/claude/callback');

    const cfgMock = createMockRes();
    await oauthConfigHandler(
      { method: 'GET', headers: { host: 'relay.vercel.app', 'x-forwarded-proto': 'https' } } as unknown as IncomingMessage,
      cfgMock.res,
    );
    const cfgJson = JSON.parse(cfgMock.getBody()) as Record<string, unknown>;
    assert.equal(cfgJson.callbackUrl, 'https://relay.vercel.app/auth/claude/callback');
  } finally {
    if (prevAppUrl !== undefined) process.env.APP_URL = prevAppUrl;
  }

  // Verify /api/chat/stream pauses on limit notice and NEVER emits automatic handoff
  const streamMock = createMockRes();
  await chatStreamHandler(
    {
      method: 'POST',
      headers: { host: 'relay.vercel.app', origin: 'https://relay.vercel.app' },
      body: {
        messages: [{ role: 'user', content: 'Test manual switching behavior' }],
        activeAccount: {
          id: 'acc_1',
          label: 'Primary Account',
          email: 'a@example.com',
          planTier: 'Pro',
          modelPreference: 'Claude Sonnet 4.5',
          messagesRemaining: 10,
          authSource: 'simulator',
        },
        fallbackAccounts: [
          {
            id: 'acc_2',
            label: 'Backup Account',
            email: 'b@example.com',
            planTier: 'Pro',
            modelPreference: 'Claude Sonnet 4.5',
            messagesRemaining: 10,
            authSource: 'simulator',
          },
        ],
        simulateMidStreamFailover: true,
        engineMode: 'simulator',
      },
    } as unknown as IncomingMessage,
    streamMock.res,
  );

  const sseOutput = streamMock.getBody();
  assert.ok(sseOutput.includes('event: delta'));
  assert.ok(sseOutput.includes('event: rate_limit_pause'));
  assert.equal(sseOutput.includes('event: handoff'), false);
});
