import crypto from 'crypto';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import {
  EncryptedTokenVault,
  generatePkcePair,
  type StoredClaudeCredential,
} from './server/vault.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const vault = new EncryptedTokenVault();

interface PendingOAuthState {
  state: string;
  codeVerifier: string;
  vaultSessionId: string;
  label: string;
  emailHint: string;
  planTier: string;
  modelPreference: string;
  redirectUri: string;
  createdAt: number;
}

const pendingOAuthStates = new Map<string, PendingOAuthState>();

function pruneExpiredOAuthStates() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of pendingOAuthStates.entries()) {
    if (v.createdAt < cutoff) {
      pendingOAuthStates.delete(k);
    }
  }
}

interface StreamAccount {
  id: string;
  label: string;
  email: string;
  planTier: string;
  modelPreference: string;
  messagesRemaining: number;
  authSource?: 'oauth' | 'server_secret' | 'simulator';
  vaultAccountId?: string;
}

interface IncomingMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatStreamPayload {
  messages?: IncomingMessage[];
  activeAccount?: StreamAccount;
  fallbackAccounts?: StreamAccount[];
  simulateMidStreamFailover?: boolean;
  confirmBeforeSwitch?: boolean;
  continuationPrefix?: string;
  engineMode?: 'claude' | 'simulator';
}

function getAnthropicPool(): Record<string, string> {
  const raw = process.env.ANTHROPIC_ACCOUNTS_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, string>;
    }
  } catch {
    // Ignore malformed JSON env var
  }
  return {};
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeSse(res: express.Response, event: string, data: Record<string, unknown>) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function ensureVaultSessionId(req: express.Request, res: express.Response): string {
  const cookies = parseCookies(req.headers.cookie);
  const existing = cookies.relay_vault_sid;
  if (existing && /^[a-f0-9]{32,64}$/.test(existing)) {
    return existing;
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  res.setHeader(
    'Set-Cookie',
    `relay_vault_sid=${fresh}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=2592000`,
  );
  return fresh;
}

function isOriginAllowed(req: express.Request): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) return true;
  try {
    const originHost = new URL(originHeader).host;
    const forwardedHost = req.headers['x-forwarded-host'];
    const expectedHost = Array.isArray(forwardedHost)
      ? forwardedHost[0]
      : forwardedHost || req.headers.host;

    if (expectedHost && originHost === expectedHost) return true;
    if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
      const appHost = new URL(process.env.APP_URL).host;
      if (originHost === appHost) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getAppCallbackUrl(req: express.Request): string {
  const envAppUrl = process.env.APP_URL;
  if (envAppUrl && envAppUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(envAppUrl)) {
    const cleanBase = envAppUrl.replace(/\/+$/, '');
    return `${cleanBase}/auth/claude/callback`;
  }
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  return `${proto}://${Array.isArray(host) ? host[0] : host}/auth/claude/callback`;
}

function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function mapClaudeModel(modelPreference: string): string {
  const modelMap: Record<string, string> = {
    'Claude Opus 4.1': 'claude-opus-4-1-20250805',
    'Claude Sonnet 4.5': 'claude-sonnet-4-5-20250929',
    'Claude Haiku 4.5': 'claude-haiku-4-5-20251001',
  };
  return modelMap[modelPreference] ?? 'claude-sonnet-4-5-20250929';
}

async function refreshOAuthTokenIfNeeded(
  vaultSessionId: string,
  entry: StoredClaudeCredential,
): Promise<StoredClaudeCredential> {
  const expiresSoon = typeof entry.expiresAt === 'number' && entry.expiresAt - Date.now() < 60_000;
  if (!expiresSoon || !entry.refreshToken) {
    return entry;
  }
  const clientId = process.env.CLAUDE_OAUTH_CLIENT_ID;
  if (!clientId) return entry;

  const tokenUrl = process.env.CLAUDE_OAUTH_TOKEN_URL || 'https://auth.claude.com/v1/oauth/token';
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: entry.refreshToken,
    client_id: clientId,
  });
  if (process.env.CLAUDE_OAUTH_CLIENT_SECRET) {
    params.set('client_secret', process.env.CLAUDE_OAUTH_CLIENT_SECRET);
  }

  const refreshRes = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!refreshRes.ok) {
    return entry;
  }

  const json = (await refreshRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!json.access_token) return entry;

  const expiresAt = typeof json.expires_in === 'number'
    ? Date.now() + json.expires_in * 1000
    : undefined;

  vault.updateTokens(vaultSessionId, entry.vaultAccountId, {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? entry.refreshToken,
    expiresAt,
    verifiedAt: new Date().toISOString(),
  });

  return vault.getCredential(vaultSessionId, entry.vaultAccountId) ?? entry;
}

interface ResolvedAnthropicAuth {
  kind: 'oauth' | 'server_secret';
  headers: Record<string, string>;
  includeBillingPolicy: boolean;
}

async function resolveAccountAuth(
  vaultSessionId: string,
  account: StreamAccount,
): Promise<ResolvedAnthropicAuth | null> {
  if (account.vaultAccountId) {
    const entry = vault.getCredential(vaultSessionId, account.vaultAccountId);
    if (entry) {
      const fresh = await refreshOAuthTokenIfNeeded(vaultSessionId, entry);
      return {
        kind: 'oauth',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${fresh.accessToken}`,
          'anthropic-version': '2023-06-01',
        },
        includeBillingPolicy: true,
      };
    }
  }

  const pool = getAnthropicPool();
  const apiKey = pool[account.email];
  if (apiKey) {
    return {
      kind: 'server_secret',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      includeBillingPolicy: false,
    };
  }

  return null;
}

function buildContextualSimulatorReply(userPrompt: string, historyCount: number): string {
  const normalized = userPrompt.trim();
  const shortTopic = normalized.length > 72 ? `${normalized.slice(0, 72)}...` : normalized;

  if (/code|typescript|react|api|function|bug|refactor|express|node/i.test(normalized)) {
    return [
      `Simulator preview for "${shortTopic}" (${historyCount} turns in context):`,
      '',
      '1. **Checkpointed execution**: Partial tokens stay buffered on the client so switching accounts resumes without losing context.',
      '2. **Rate-limit confirmation**: When a 429 or cap triggers, Relay pauses cleanly and lets you approve the standby account before continuing.',
      '',
      '```ts',
      'export async function resumeAfterSwitch(partialPrefix: string, nextAccountId: string) {',
      '  return fetch("/api/chat/stream", {',
      '    method: "POST",',
      '    headers: { "Content-Type": "application/json" },',
      '    body: JSON.stringify({ continuationPrefix: partialPrefix, accountId: nextAccountId }),',
      '  });',
      '}',
      '```',
      '',
      '3. **Ready for live Claude**: Sign in with a real Claude OAuth account or configure `ANTHROPIC_ACCOUNTS_JSON` in Secrets to route real Anthropic requests.',
    ].join('\n');
  }

  return [
    `Simulator response for "${shortTopic}" with ${historyCount} prior context messages loaded.`,
    '',
    '### Failover Walkthrough',
    '- **Checkpoint preservation**: Any tokens already generated remain visible in the transcript when a window limit or 429 triggers.',
    '- **Human-confirmed handoff**: Relay pauses cleanly and asks before billing or sending traffic to your standby account.',
    '- **Zero-loss continuation**: Confirming the switch passes the exact partial prefix to the standby account so the reply finishes smoothly.',
  ].join('\n');
}

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Enforce same-origin checks on mutating API routes
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isOriginAllowed(req)) {
      res.status(403).json({ error: 'Cross-origin mutation rejected.' });
      return;
    }
    next();
  });

  app.get('/api/health', (req, res) => {
    const anthropicPool = getAnthropicPool();
    const vaultSessionId = ensureVaultSessionId(req, res);
    res.json({
      ok: true,
      oauthConfigured: Boolean(process.env.CLAUDE_OAUTH_CLIENT_ID),
      hasServerAnthropicPool: Object.keys(anthropicPool).length > 0,
      vaultPersisted: vault.isPersisted,
      oauthAccountCount: vault.listSafeAccounts(vaultSessionId).length,
      callbackUrl: getAppCallbackUrl(req),
    });
  });

  app.get('/api/claude/oauth/config', (req, res) => {
    const anthropicPool = getAnthropicPool();
    const vaultSessionId = ensureVaultSessionId(req, res);
    res.json({
      oauthConfigured: Boolean(process.env.CLAUDE_OAUTH_CLIENT_ID),
      callbackUrl: getAppCallbackUrl(req),
      hasServerSecrets: Object.keys(anthropicPool).length > 0,
      vaultPersisted: vault.isPersisted,
      oauthAccounts: vault.listSafeAccounts(vaultSessionId),
    });
  });

  app.get('/api/configured-accounts', (_req, res) => {
    const anthropicPool = getAnthropicPool();
    const emails = Object.keys(anthropicPool).filter((email) => Boolean(anthropicPool[email]));
    res.json({
      accounts: emails.map((email, idx) => ({
        email,
        label: email.split('@')[0] || `Claude Secret ${idx + 1}`,
        authSource: 'server_secret' as const,
      })),
    });
  });

  app.get('/api/claude/accounts', (req, res) => {
    const vaultSessionId = ensureVaultSessionId(req, res);
    res.json({
      accounts: vault.listSafeAccounts(vaultSessionId),
    });
  });

  app.post('/api/claude/oauth/start', async (req, res) => {
    const vaultSessionId = ensureVaultSessionId(req, res);
    const body = (req.body ?? {}) as {
      label?: string;
      emailHint?: string;
      planTier?: string;
      modelPreference?: string;
    };

    const label = (body.label ?? '').trim();
    if (!label || label.length > 80) {
      res.status(400).json({ error: 'Account label must be between 1 and 80 characters.' });
      return;
    }

    const clientId = (process.env.CLAUDE_OAUTH_CLIENT_ID ?? '').trim();
    const callbackUrl = getAppCallbackUrl(req);
    if (!clientId) {
      res.status(412).json({
        error: 'Claude Platform OAuth is not configured yet. Add CLAUDE_OAUTH_CLIENT_ID in Settings > Secrets first.',
        setupRequired: true,
        callbackUrl,
      });
      return;
    }

    pruneExpiredOAuthStates();
    const { codeVerifier, codeChallenge, state } = generatePkcePair();

    pendingOAuthStates.set(state, {
      state,
      codeVerifier,
      vaultSessionId,
      label,
      emailHint: (body.emailHint ?? '').trim(),
      planTier: (body.planTier ?? 'Pro').trim() || 'Pro',
      modelPreference: (body.modelPreference ?? 'Claude Sonnet 4.5').trim() || 'Claude Sonnet 4.5',
      redirectUri: callbackUrl,
      createdAt: Date.now(),
    });

    const scope = (process.env.CLAUDE_OAUTH_SCOPES ?? 'user:profile user:inference org:create_api_key').trim();
    const authorizeBase = process.env.CLAUDE_OAUTH_AUTH_URL || 'https://auth.claude.com/oauth/authorize';
    const parUrl = process.env.CLAUDE_OAUTH_PAR_URL || 'https://auth.claude.com/v1/oauth/par';

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    if (process.env.CLAUDE_OAUTH_USE_PAR !== 'false') {
      try {
        const parParams = new URLSearchParams(params);
        if (process.env.CLAUDE_OAUTH_CLIENT_SECRET) {
          parParams.set('client_secret', process.env.CLAUDE_OAUTH_CLIENT_SECRET);
        }
        const parRes = await fetch(parUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: parParams.toString(),
        });
        if (parRes.ok) {
          const parData = (await parRes.json()) as { request_uri?: string };
          if (parData.request_uri) {
            const parRedirect = new URLSearchParams({
              client_id: clientId,
              request_uri: parData.request_uri,
            });
            res.json({
              url: `${authorizeBase}?${parRedirect.toString()}`,
              state,
              callbackUrl,
            });
            return;
          }
        }
      } catch {
        // Fall back to standard PKCE authorize URL below
      }
    }

    res.json({
      url: `${authorizeBase}?${params.toString()}`,
      state,
      callbackUrl,
    });
  });

  const handleClaudeCallback = async (req: express.Request, res: express.Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    const oauthErrorDesc =
      typeof req.query.error_description === 'string' ? req.query.error_description : '';

    const renderCallbackPage = (payload: Record<string, unknown>, message: string) => {
      const safeJson = escapeJsonForScript(payload);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Relay Claude Sign-In</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 32px; color: #0f172a; background: #f8fafc;">
    <p>${message.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
    <script>
      (function () {
        var data = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(data, '*');
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
  </body>
</html>`);
    };

    if (oauthError) {
      renderCallbackPage(
        {
          type: 'OAUTH_CLAUDE_ERROR',
          error: oauthErrorDesc || `Claude authorization failed (${oauthError}).`,
        },
        'Claude authorization was cancelled or denied. You may close this window.',
      );
      return;
    }

    const pending = pendingOAuthStates.get(state);
    if (!pending || !code) {
      renderCallbackPage(
        {
          type: 'OAUTH_CLAUDE_ERROR',
          error: 'Invalid or expired OAuth sign-in state. Please try connecting again.',
        },
        'Sign-in session expired. Please close this window and retry.',
      );
      return;
    }
    pendingOAuthStates.delete(state);

    const clientId = (process.env.CLAUDE_OAUTH_CLIENT_ID ?? '').trim();
    const tokenUrl = process.env.CLAUDE_OAUTH_TOKEN_URL || 'https://auth.claude.com/v1/oauth/token';

    try {
      const tokenParams = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        client_id: clientId,
        code_verifier: pending.codeVerifier,
      });
      if (process.env.CLAUDE_OAUTH_CLIENT_SECRET) {
        tokenParams.set('client_secret', process.env.CLAUDE_OAUTH_CLIENT_SECRET);
      }

      const tokenRes = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenParams.toString(),
      });

      const tokenBody = (await tokenRes.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
        account?: { email_address?: string; uuid?: string };
        organization?: { name?: string; uuid?: string };
      };

      if (!tokenRes.ok || !tokenBody.access_token) {
        renderCallbackPage(
          {
            type: 'OAUTH_CLAUDE_ERROR',
            error:
              tokenBody.error_description ||
              tokenBody.error ||
              `Claude token exchange failed (HTTP ${tokenRes.status}).`,
          },
          'Unable to complete Claude sign-in. You may close this window.',
        );
        return;
      }

      const nowIso = new Date().toISOString();
      const vaultAccountId = `va_${crypto.randomBytes(10).toString('hex')}`;
      const email =
        tokenBody.account?.email_address ||
        pending.emailHint ||
        `claude-${vaultAccountId.slice(3, 9)}@oauth.local`;

      const summary = vault.saveCredential({
        vaultAccountId,
        vaultSessionId: pending.vaultSessionId,
        label: pending.label,
        email,
        planTier: pending.planTier,
        modelPreference: pending.modelPreference,
        organizationId: tokenBody.organization?.uuid,
        organizationName: tokenBody.organization?.name,
        accessToken: tokenBody.access_token,
        refreshToken: tokenBody.refresh_token,
        expiresAt:
          typeof tokenBody.expires_in === 'number'
            ? Date.now() + tokenBody.expires_in * 1000
            : undefined,
        verifiedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      renderCallbackPage(
        {
          type: 'OAUTH_CLAUDE_SUCCESS',
          account: summary,
        },
        'Claude account connected. Returning to Relay…',
      );
    } catch {
      renderCallbackPage(
        {
          type: 'OAUTH_CLAUDE_ERROR',
          error: 'Network error while exchanging Claude authorization code.',
        },
        'Connection error. You may close this window and retry.',
      );
    }
  };

  app.get(['/auth/claude/callback', '/auth/claude/callback/'], handleClaudeCallback);

  app.post('/api/claude/accounts/:id/verify', async (req, res) => {
    const vaultSessionId = ensureVaultSessionId(req, res);
    const body = (req.body ?? {}) as {
      email?: string;
      vaultAccountId?: string;
      authSource?: 'oauth' | 'server_secret' | 'simulator';
    };

    const targetAccount: StreamAccount = {
      id: req.params.id,
      label: '',
      email: (body.email ?? '').trim(),
      planTier: 'Pro',
      modelPreference: 'Claude Sonnet 4.5',
      messagesRemaining: 1,
      authSource: body.authSource,
      vaultAccountId: body.vaultAccountId || req.params.id,
    };

    const auth = await resolveAccountAuth(vaultSessionId, targetAccount);
    if (!auth) {
      res.status(404).json({
        ok: false,
        message: 'No active OAuth token or server secret found for this account.',
      });
      return;
    }

    try {
      const modelsRes = await fetch('https://api.anthropic.com/v1/models', {
        method: 'GET',
        headers: auth.headers,
      });

      if (!modelsRes.ok) {
        res.status(modelsRes.status).json({
          ok: false,
          status: modelsRes.status,
          message:
            modelsRes.status === 401
              ? 'Credential expired or unauthorized (401). Please re-authenticate.'
              : modelsRes.status === 429
                ? 'Account currently rate-limited (429).'
                : `Anthropic API check returned HTTP ${modelsRes.status}.`,
        });
        return;
      }

      const data = (await modelsRes.json()) as { data?: unknown[] };
      const verifiedAt = new Date().toISOString();
      if (auth.kind === 'oauth' && targetAccount.vaultAccountId) {
        const entry = vault.getCredential(vaultSessionId, targetAccount.vaultAccountId);
        if (entry) {
          vault.updateTokens(vaultSessionId, entry.vaultAccountId, {
            accessToken: entry.accessToken,
            verifiedAt,
          });
        }
      }

      res.json({
        ok: true,
        authKind: auth.kind,
        modelsCount: Array.isArray(data.data) ? data.data.length : 0,
        verifiedAt,
        message: 'Connected and verified against Anthropic API.',
      });
    } catch {
      res.status(502).json({
        ok: false,
        message: 'Unable to reach Anthropic API from the server.',
      });
    }
  });

  app.delete('/api/claude/accounts/:vaultAccountId', (req, res) => {
    const vaultSessionId = ensureVaultSessionId(req, res);
    const removed = vault.deleteCredential(vaultSessionId, req.params.vaultAccountId);
    res.json({ ok: true, removed });
  });

  app.post('/api/chat/stream', async (req, res) => {
    const vaultSessionId = ensureVaultSessionId(req, res);
    const body = req.body as ChatStreamPayload;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const activeAccount = body.activeAccount;
    const fallbackAccounts = Array.isArray(body.fallbackAccounts) ? body.fallbackAccounts : [];
    const simulateMidStreamFailover = Boolean(body.simulateMidStreamFailover);
    const confirmBeforeSwitch = body.confirmBeforeSwitch !== false;
    const continuationPrefix =
      typeof body.continuationPrefix === 'string' ? body.continuationPrefix : '';
    const engineMode = body.engineMode ?? 'claude';

    if (!activeAccount || !activeAccount.id) {
      res.status(400).json({ error: 'An active Claude account is required.' });
      return;
    }

    if (messages.length === 0) {
      res.status(400).json({ error: 'At least one message is required.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
      }
    });

    const priorTokenEstimate = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);

    try {
      if (engineMode === 'simulator') {
        const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
        const fullText = buildContextualSimulatorReply(lastUserMsg, messages.length);
        const remainingSlice =
          continuationPrefix && fullText.startsWith(continuationPrefix)
            ? fullText.slice(continuationPrefix.length)
            : continuationPrefix
              ? `\n\n${fullText}`
              : fullText;

        const tokens = remainingSlice.split(/(\s+)/);
        const shouldPauseOrSwitch =
          !continuationPrefix && simulateMidStreamFailover && fallbackAccounts.length > 0;
        const splitPoint = Math.max(1, Math.floor(tokens.length * 0.42));

        let currentAccount = activeAccount;
        let switched = false;
        let emittedText = '';

        for (let i = 0; i < tokens.length; i++) {
          if (closed) break;
          const piece = tokens[i];
          emittedText += piece;

          writeSse(res, 'delta', {
            text: piece,
            accountId: currentAccount.id,
            accountLabel: currentAccount.label,
          });

          if (shouldPauseOrSwitch && !switched && i === splitPoint) {
            const nextAcc = fallbackAccounts[0];
            if (confirmBeforeSwitch) {
              writeSse(res, 'rate_limit_pause', {
                fromAccountId: activeAccount.id,
                fromAccountLabel: activeAccount.label,
                reason: 'rate_limit',
                httpStatus: 429,
                retryAfterSec: 300,
                suggestedAccountId: nextAcc.id,
                suggestedAccountLabel: nextAcc.label,
                partialContent: emittedText,
                preservedTokens: priorTokenEstimate + estimateTokens(emittedText),
              });
              res.end();
              return;
            }

            const switchStart = Date.now();
            await sleep(160);
            switched = true;
            writeSse(res, 'handoff', {
              fromAccountId: activeAccount.id,
              fromAccountLabel: activeAccount.label,
              toAccountId: nextAcc.id,
              toAccountLabel: nextAcc.label,
              trigger: 'rate_limit',
              preservedTokens: priorTokenEstimate + estimateTokens(emittedText),
              switchLatencyMs: Math.max(110, Date.now() - switchStart),
            });
            currentAccount = nextAcc;
          } else {
            await sleep(14);
          }
        }

        if (!closed) {
          writeSse(res, 'done', {
            finalAccountId: currentAccount.id,
            finalAccountLabel: currentAccount.label,
            switched,
            tokenCount: estimateTokens(emittedText),
          });
        }
        res.end();
        return;
      }

      // Real Claude Account Execution Path (OAuth Vault or Server Secret)
      const auth = await resolveAccountAuth(vaultSessionId, activeAccount);
      if (!auth) {
        writeSse(res, 'error', {
          requiresRealAuth: true,
          message: `"${activeAccount.label}" is not signed into a real Claude OAuth session or server secret yet. Connect with Claude OAuth, add ANTHROPIC_ACCOUNTS_JSON in Secrets, or switch to Simulator mode.`,
        });
        res.end();
        return;
      }

      const model = mapClaudeModel(activeAccount.modelPreference);
      const formattedMessages = [...messages];
      if (continuationPrefix.trim().length > 0) {
        formattedMessages.push({
          role: 'user',
          content: `Here is the exact partial response generated before an account rate-limit pause. Continue seamlessly from the very next character without repeating prior words or adding meta commentary:\n\n${continuationPrefix}`,
        });
      }

      const requestBody: Record<string, unknown> = {
        model,
        max_tokens: 2048,
        stream: true,
        messages: formattedMessages.map((m) => ({ role: m.role, content: m.content })),
      };
      if (auth.includeBillingPolicy && process.env.CLAUDE_OAUTH_LINKED_BILLING === 'true') {
        requestBody.billing_policy = { bill_to: 'user_profile' };
      }

      let activeTurnAccount = activeAccount;
      let upstream = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: auth.headers,
        body: JSON.stringify(requestBody),
      });

      if (upstream.status === 429 || upstream.status === 529) {
        const retryAfterHeader = upstream.headers.get('retry-after');
        const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) || 60 : 60;
        const nextAcc = fallbackAccounts[0];

        if (confirmBeforeSwitch || !nextAcc) {
          writeSse(res, 'rate_limit_pause', {
            fromAccountId: activeTurnAccount.id,
            fromAccountLabel: activeTurnAccount.label,
            reason: upstream.status === 529 ? 'overloaded' : 'rate_limit',
            httpStatus: upstream.status,
            retryAfterSec,
            suggestedAccountId: nextAcc?.id ?? null,
            suggestedAccountLabel: nextAcc?.label ?? null,
            partialContent: continuationPrefix,
            preservedTokens: priorTokenEstimate + estimateTokens(continuationPrefix),
          });
          res.end();
          return;
        }

        const standbyAuth = await resolveAccountAuth(vaultSessionId, nextAcc);
        if (!standbyAuth) {
          writeSse(res, 'rate_limit_pause', {
            fromAccountId: activeTurnAccount.id,
            fromAccountLabel: activeTurnAccount.label,
            reason: upstream.status === 529 ? 'overloaded' : 'rate_limit',
            httpStatus: upstream.status,
            retryAfterSec,
            suggestedAccountId: nextAcc.id,
            suggestedAccountLabel: nextAcc.label,
            partialContent: continuationPrefix,
            preservedTokens: priorTokenEstimate + estimateTokens(continuationPrefix),
          });
          res.end();
          return;
        }

        const t0 = Date.now();
        writeSse(res, 'handoff', {
          fromAccountId: activeTurnAccount.id,
          fromAccountLabel: activeTurnAccount.label,
          toAccountId: nextAcc.id,
          toAccountLabel: nextAcc.label,
          trigger: 'rate_limit',
          preservedTokens: priorTokenEstimate + estimateTokens(continuationPrefix),
          switchLatencyMs: Math.max(40, Date.now() - t0),
        });
        activeTurnAccount = nextAcc;
        upstream = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: standbyAuth.headers,
          body: JSON.stringify(requestBody),
        });
      }

      if (!upstream.ok || !upstream.body) {
        const errText = await upstream.text().catch(() => '');
        let detail = `Anthropic API returned HTTP ${upstream.status}.`;
        try {
          const parsed = JSON.parse(errText) as { error?: { message?: string } };
          if (parsed.error?.message) detail = parsed.error.message;
        } catch {
          // Keep default status message
        }
        writeSse(res, 'error', {
          requiresRealAuth: upstream.status === 401 || upstream.status === 403,
          message: detail,
        });
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';
      let accumulated = '';
      const currentAccount = activeTurnAccount;

      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });

        const lines = sseBuffer.split('\n');
        sseBuffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (!raw || raw === '[DONE]') continue;

          try {
            const parsed = JSON.parse(raw) as {
              type?: string;
              delta?: { text?: string };
              error?: { type?: string; message?: string };
            };

            if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
              accumulated += parsed.delta.text;
              writeSse(res, 'delta', {
                text: parsed.delta.text,
                accountId: currentAccount.id,
                accountLabel: currentAccount.label,
              });
            } else if (parsed.type === 'error' && parsed.error) {
              const isRateLimit = /rate_limit|overloaded/i.test(parsed.error.type ?? '');
              if (isRateLimit) {
                const nextAcc = fallbackAccounts[0];
                writeSse(res, 'rate_limit_pause', {
                  fromAccountId: currentAccount.id,
                  fromAccountLabel: currentAccount.label,
                  reason: parsed.error.type === 'overloaded_error' ? 'overloaded' : 'rate_limit',
                  httpStatus: parsed.error.type === 'overloaded_error' ? 529 : 429,
                  retryAfterSec: 60,
                  suggestedAccountId: nextAcc?.id ?? null,
                  suggestedAccountLabel: nextAcc?.label ?? null,
                  partialContent: accumulated,
                  preservedTokens: priorTokenEstimate + estimateTokens(accumulated),
                });
                res.end();
                return;
              }
              throw new Error(parsed.error.message || 'Anthropic stream failed.');
            }
          } catch (innerErr) {
            if (innerErr instanceof Error && innerErr.message && !/JSON/.test(innerErr.message)) {
              throw innerErr;
            }
          }
        }
      }

      if (!closed) {
        writeSse(res, 'done', {
          finalAccountId: currentAccount.id,
          finalAccountLabel: currentAccount.label,
          switched: false,
          tokenCount: estimateTokens(accumulated),
        });
      }
      res.end();
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Streaming failed unexpectedly.';
      if (!closed) {
        writeSse(res, 'error', { message: msg });
        res.end();
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Relay server listening on http://0.0.0.0:${port}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
