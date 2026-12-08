import crypto from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  consumeOAuthState,
  detectClaudeUsageLimit,
  ensureVaultSessionId,
  generatePkcePair,
  PersistentTokenVault,
  sealOAuthState,
  type StoredClaudeCredential,
} from './vault.ts';

export type NodeApiRequest = IncomingMessage & {
  body?: unknown;
  query?: Record<string, unknown>;
  params?: Record<string, string | undefined>;
};

export interface StreamAccountInput {
  id: string;
  label: string;
  email: string;
  planTier: string;
  modelPreference: string;
  messagesRemaining: number;
  authSource?: 'oauth' | 'server_secret' | 'simulator';
  vaultAccountId?: string;
}

export interface IncomingChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatStreamPayload {
  messages?: IncomingChatMessage[];
  activeAccount?: StreamAccountInput;
  fallbackAccounts?: StreamAccountInput[];
  simulateMidStreamFailover?: boolean;
  continuationPrefix?: string;
  engineMode?: 'claude' | 'simulator';
}

const vault = new PersistentTokenVault();

export function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

export async function readJsonBody<T = Record<string, unknown>>(req: NodeApiRequest): Promise<T> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      try {
        return JSON.parse(req.body) as T;
      } catch {
        return {} as T;
      }
    }
    return req.body as T;
  }

  return new Promise<T>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 2 * 1024 * 1024;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BYTES) {
        settled = true;
        resolve({} as T);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        resolve({} as T);
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({} as T);
    });
  });
}

export function getQueryParam(req: NodeApiRequest, key: string): string {
  if (req.query && key in req.query) {
    const val = req.query[key];
    if (Array.isArray(val)) return String(val[0] ?? '');
    if (typeof val === 'string') return val;
  }
  const urlStr = req.url ?? '/';
  try {
    const parsed = new URL(urlStr, 'http://localhost');
    return parsed.searchParams.get(key) ?? '';
  } catch {
    return '';
  }
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeSse(res: ServerResponse, event: string, data: Record<string, unknown>): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function normalizeHeaderHost(val: string | string[] | undefined): string {
  const raw = Array.isArray(val) ? val[0] : val;
  return (raw ?? '').split(',')[0].trim();
}

export function isOriginAllowed(req: IncomingMessage): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) return true;
  try {
    const originHost = new URL(originHeader).host;
    const expectedHost =
      normalizeHeaderHost(req.headers['x-forwarded-host']) ||
      normalizeHeaderHost(req.headers.host);

    if (expectedHost && originHost === expectedHost) return true;

    const candidateUrls = [
      process.env.APP_URL,
      process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined,
      process.env.VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
        : undefined,
    ];

    for (const candidate of candidateUrls) {
      if (!candidate || candidate === 'MY_APP_URL') continue;
      try {
        if (new URL(candidate).host === originHost) return true;
      } catch {
        // Ignore invalid URL env vars
      }
    }

    return false;
  } catch {
    return false;
  }
}

export function requireSameOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD' && !isOriginAllowed(req)) {
    sendJson(res, 403, { error: 'Cross-origin mutation rejected.' });
    return false;
  }
  return true;
}

export function getAppCallbackUrl(req: IncomingMessage): string {
  const envAppUrl = (process.env.APP_URL ?? '').trim();
  if (envAppUrl && envAppUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(envAppUrl)) {
    return `${envAppUrl.replace(/\/+$/, '')}/auth/claude/callback`;
  }

  const forwardedHost = normalizeHeaderHost(req.headers['x-forwarded-host']);
  const host = forwardedHost || normalizeHeaderHost(req.headers.host) || 'localhost:3000';
  const forwardedProto = normalizeHeaderHost(req.headers['x-forwarded-proto']);
  const proto = forwardedProto === 'https' || host.endsWith('.vercel.app') || host.endsWith('.run.app')
    ? 'https'
    : 'http';

  return `${proto}://${host}/auth/claude/callback`;
}

function escapeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function mapClaudeModel(modelPreference: string): string {
  const modelMap: Record<string, string> = {
    'Claude Opus 4.1': 'claude-opus-4-1-20250805',
    'Claude Sonnet 4.5': 'claude-sonnet-4-5-20250929',
    'Claude Haiku 4.5': 'claude-haiku-4-5-20251001',
  };
  return modelMap[modelPreference] ?? 'claude-sonnet-4-5-20250929';
}

async function refreshOAuthToken(
  req: NodeApiRequest,
  res: ServerResponse,
  vaultSessionId: string,
  entry: StoredClaudeCredential,
  forceRefresh = false,
): Promise<StoredClaudeCredential> {
  const expiresSoon = typeof entry.expiresAt === 'number' && entry.expiresAt - Date.now() < 60_000;
  if ((!expiresSoon && !forceRefresh) || !entry.refreshToken) {
    return entry;
  }
  const clientId = (process.env.CLAUDE_OAUTH_CLIENT_ID ?? '').trim();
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

  try {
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

    await vault.updateTokens(req, res, vaultSessionId, entry.vaultAccountId, {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? entry.refreshToken,
      expiresAt,
      verifiedAt: new Date().toISOString(),
    });

    return (await vault.getCredential(req, vaultSessionId, entry.vaultAccountId)) ?? {
      ...entry,
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? entry.refreshToken,
      expiresAt,
    };
  } catch {
    return entry;
  }
}

async function resolveOAuthCredential(
  req: NodeApiRequest,
  res: ServerResponse,
  vaultSessionId: string,
  account: StreamAccountInput,
): Promise<StoredClaudeCredential | null> {
  if (!account.vaultAccountId) return null;
  const entry = await vault.getCredential(req, vaultSessionId, account.vaultAccountId);
  if (!entry) return null;
  return refreshOAuthToken(req, res, vaultSessionId, entry, false);
}

function buildContextualSimulatorReply(userPrompt: string, historyCount: number): string {
  const normalized = userPrompt.trim();
  const shortTopic = normalized.length > 72 ? `${normalized.slice(0, 72)}...` : normalized;

  if (/code|typescript|react|api|function|bug|refactor|express|node/i.test(normalized)) {
    return [
      `Simulator preview for "${shortTopic}" (${historyCount} turns in context):`,
      '',
      '1. **Context preservation**: Partial tokens and message history stay intact if Claude reports a usage limit.',
      '2. **Manual account selection**: Relay stops on 429/usage-limit responses and lets you choose which authenticated account to continue on.',
      '',
      '```ts',
      'export async function resumeOnSelectedAccount(partialPrefix: string, accountId: string) {',
      '  return fetch("/api/chat/stream", {',
      '    method: "POST",',
      '    headers: { "Content-Type": "application/json" },',
      '    body: JSON.stringify({ continuationPrefix: partialPrefix, activeAccount: { id: accountId } }),',
      '  });',
      '}',
      '```',
      '',
      '3. **Ready for live Claude**: Connect Claude accounts via OAuth to route live chats through your authenticated sessions.',
    ].join('\n');
  }

  return [
    `Simulator response for "${shortTopic}" with ${historyCount} prior context messages loaded.`,
    '',
    '### Usage-Limit & Continuity Flow',
    '- **Clear limit detection**: If Claude returns an HTTP 429 or usage-limit notice, Relay pauses cleanly and surfaces the exact status and reset window.',
    '- **Manual account switching**: No automatic rotation occurs—you decide if and which connected account to switch to.',
    '- **Preserved conversation context**: Confirming a switch passes your conversation history and any partial output to the selected account.',
  ].join('\n');
}

export async function handleHealth(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  const vaultSessionId = ensureVaultSessionId(req, res);
  const accounts = await vault.listSafeAccounts(req, vaultSessionId);
  sendJson(res, 200, {
    ok: true,
    oauthConfigured: Boolean((process.env.CLAUDE_OAUTH_CLIENT_ID ?? '').trim()),
    vaultBackend: vault.storageBackend,
    vaultPersisted: vault.isPersistentAcrossColdStarts,
    oauthAccountCount: accounts.length,
    callbackUrl: getAppCallbackUrl(req),
  });
}

export async function handleOAuthConfig(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  const vaultSessionId = ensureVaultSessionId(req, res);
  const accounts = await vault.listSafeAccounts(req, vaultSessionId);
  sendJson(res, 200, {
    oauthConfigured: Boolean((process.env.CLAUDE_OAUTH_CLIENT_ID ?? '').trim()),
    callbackUrl: getAppCallbackUrl(req),
    vaultBackend: vault.storageBackend,
    vaultPersisted: vault.isPersistentAcrossColdStarts,
    oauthAccounts: accounts,
  });
}

export async function handleListAccounts(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  const vaultSessionId = ensureVaultSessionId(req, res);
  const accounts = await vault.listSafeAccounts(req, vaultSessionId);
  sendJson(res, 200, { accounts });
}

export async function handleOAuthStart(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (!requireSameOrigin(req, res)) return;
  const vaultSessionId = ensureVaultSessionId(req, res);
  const body = await readJsonBody<{
    label?: string;
    emailHint?: string;
    planTier?: string;
    modelPreference?: string;
  }>(req);

  const label = (body.label ?? '').trim();
  if (!label || label.length > 80) {
    sendJson(res, 400, { error: 'Account label must be between 1 and 80 characters.' });
    return;
  }

  const clientId = (process.env.CLAUDE_OAUTH_CLIENT_ID ?? '').trim();
  const callbackUrl = getAppCallbackUrl(req);
  if (!clientId) {
    sendJson(res, 412, {
      error:
        'Claude Platform OAuth is not configured yet. Add CLAUDE_OAUTH_CLIENT_ID (and CLAUDE_OAUTH_CLIENT_SECRET) in your environment variables.',
      setupRequired: true,
      callbackUrl,
    });
    return;
  }

  const { codeVerifier, codeChallenge, state } = generatePkcePair();
  sealOAuthState(
    {
      state,
      codeVerifier,
      vaultSessionId,
      label,
      emailHint: (body.emailHint ?? '').trim(),
      planTier: (body.planTier ?? 'Pro').trim() || 'Pro',
      modelPreference: (body.modelPreference ?? 'Claude Sonnet 4.5').trim() || 'Claude Sonnet 4.5',
      redirectUri: callbackUrl,
      exp: Date.now() + 10 * 60 * 1000,
    },
    res,
  );

  const scope = (process.env.CLAUDE_OAUTH_SCOPES ?? 'user:profile user:inference').trim();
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
          sendJson(res, 200, {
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

  sendJson(res, 200, {
    url: `${authorizeBase}?${params.toString()}`,
    state,
    callbackUrl,
  });
}

export async function handleOAuthCallback(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  const code = getQueryParam(req, 'code');
  const state = getQueryParam(req, 'state');
  const oauthError = getQueryParam(req, 'error');
  const oauthErrorDesc = getQueryParam(req, 'error_description');

  const renderCallbackPage = (payload: Record<string, unknown>, message: string) => {
    const safeJson = escapeJsonForScript(payload);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Relay Claude Sign-In</title></head>
  <body style="font-family: system-ui, sans-serif; padding: 32px; color: #0f172a; background: #f8fafc;">
    <p>${message.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
    <script>
      (function () {
        var data = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(data, window.location.origin);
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
    consumeOAuthState(req, res, state);
    renderCallbackPage(
      {
        type: 'OAUTH_CLAUDE_ERROR',
        error: oauthErrorDesc || `Claude authorization failed (${oauthError}).`,
      },
      'Claude authorization was cancelled or denied. You may close this window.',
    );
    return;
  }

  const pending = consumeOAuthState(req, res, state);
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

    const summary = await vault.upsertCredential(req, res, {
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
}

export async function handleVerifyAccount(
  req: NodeApiRequest,
  res: ServerResponse,
  accountId: string,
): Promise<void> {
  if (!requireSameOrigin(req, res)) return;
  const vaultSessionId = ensureVaultSessionId(req, res);
  const body = await readJsonBody<{
    email?: string;
    vaultAccountId?: string;
    authSource?: 'oauth' | 'server_secret' | 'simulator';
  }>(req);

  const targetAccount: StreamAccountInput = {
    id: accountId,
    label: '',
    email: (body.email ?? '').trim(),
    planTier: 'Pro',
    modelPreference: 'Claude Sonnet 4.5',
    messagesRemaining: 1,
    authSource: body.authSource,
    vaultAccountId: body.vaultAccountId || accountId,
  };

  let cred = await resolveOAuthCredential(req, res, vaultSessionId, targetAccount);
  if (!cred) {
    sendJson(res, 404, {
      ok: false,
      message: 'No active Claude OAuth session found for this account. Please sign in again.',
    });
    return;
  }

  try {
    let modelsRes = await fetch('https://api.anthropic.com/v1/models', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cred.accessToken}`,
        'anthropic-version': '2023-06-01',
      },
    });

    if (modelsRes.status === 401 && cred.refreshToken) {
      cred = await refreshOAuthToken(req, res, vaultSessionId, cred, true);
      modelsRes = await fetch('https://api.anthropic.com/v1/models', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cred.accessToken}`,
          'anthropic-version': '2023-06-01',
        },
      });
    }

    if (!modelsRes.ok) {
      const errText = await modelsRes.text().catch(() => '');
      const limitInfo = detectClaudeUsageLimit(modelsRes.status, errText, modelsRes.headers);
      sendJson(res, modelsRes.status, {
        ok: false,
        status: modelsRes.status,
        message: limitInfo
          ? limitInfo.detailMessage
          : modelsRes.status === 401
            ? 'Claude session expired or unauthorized (401). Please sign in again.'
            : `Claude returned HTTP ${modelsRes.status}.`,
      });
      return;
    }

    const data = (await modelsRes.json()) as { data?: unknown[] };
    const verifiedAt = new Date().toISOString();
    await vault.updateTokens(req, res, vaultSessionId, cred.vaultAccountId, {
      accessToken: cred.accessToken,
      verifiedAt,
    });

    sendJson(res, 200, {
      ok: true,
      authKind: 'oauth',
      modelsCount: Array.isArray(data.data) ? data.data.length : 0,
      verifiedAt,
      message: 'Connected and verified with Claude.',
    });
  } catch {
    sendJson(res, 502, {
      ok: false,
      message: 'Unable to reach Claude authentication service from the server.',
    });
  }
}

export async function handleDeleteAccount(
  req: NodeApiRequest,
  res: ServerResponse,
  vaultAccountId: string,
): Promise<void> {
  if (!requireSameOrigin(req, res)) return;
  const vaultSessionId = ensureVaultSessionId(req, res);
  const removed = await vault.deleteCredential(req, res, vaultSessionId, vaultAccountId);
  sendJson(res, 200, { ok: true, removed });
}

export async function handleChatStream(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (!requireSameOrigin(req, res)) return;
  const vaultSessionId = ensureVaultSessionId(req, res);
  const body = await readJsonBody<ChatStreamPayload>(req);

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const activeAccount = body.activeAccount;
  const fallbackAccounts = Array.isArray(body.fallbackAccounts) ? body.fallbackAccounts : [];
  const simulateLimitNotice = Boolean(body.simulateMidStreamFailover);
  const continuationPrefix =
    typeof body.continuationPrefix === 'string' ? body.continuationPrefix : '';
  const engineMode = body.engineMode ?? 'claude';

  if (!activeAccount || !activeAccount.id) {
    sendJson(res, 400, { error: 'An active Claude account is required.' });
    return;
  }

  if (messages.length === 0) {
    sendJson(res, 400, { error: 'At least one message is required.' });
    return;
  }

  // Resolve and optionally refresh OAuth tokens BEFORE starting SSE headers so Set-Cookie headers commit safely
  let oauthCred: StoredClaudeCredential | null = null;
  let preResolvedUpstream: Response | null = null;
  let formattedRequestBody: Record<string, unknown> | null = null;

  if (engineMode === 'claude') {
    oauthCred = await resolveOAuthCredential(req, res, vaultSessionId, activeAccount);

    if (oauthCred) {
      const model = mapClaudeModel(activeAccount.modelPreference);
      const formattedMessages = [...messages];
      if (continuationPrefix.trim().length > 0) {
        formattedMessages.push({
          role: 'user',
          content: `Here is the exact partial response generated before an account switch. Continue seamlessly from the very next character without repeating prior words or adding meta commentary:\n\n${continuationPrefix}`,
        });
      }

      formattedRequestBody = {
        model,
        max_tokens: 2048,
        stream: true,
        messages: formattedMessages.map((m) => ({ role: m.role, content: m.content })),
      };

      preResolvedUpstream = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${oauthCred.accessToken}`,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(formattedRequestBody),
      });

      if (preResolvedUpstream.status === 401 && oauthCred.refreshToken) {
        oauthCred = await refreshOAuthToken(req, res, vaultSessionId, oauthCred, true);
        preResolvedUpstream = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${oauthCred.accessToken}`,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(formattedRequestBody),
        });
      }
    }
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  (res as ServerResponse & { flushHeaders?: () => void }).flushHeaders?.();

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
      const shouldPauseOnLimit = !continuationPrefix && simulateLimitNotice;
      const splitPoint = Math.max(1, Math.floor(tokens.length * 0.42));

      let emittedText = '';
      for (let i = 0; i < tokens.length; i++) {
        if (closed) break;
        const piece = tokens[i];
        emittedText += piece;

        writeSse(res, 'delta', {
          text: piece,
          accountId: activeAccount.id,
          accountLabel: activeAccount.label,
        });

        // Never auto-rotate: pause and inform the user so they can manually choose another account
        if (shouldPauseOnLimit && i === splitPoint) {
          const suggested = fallbackAccounts[0];
          const retryAfterSec = 300;
          writeSse(res, 'rate_limit_pause', {
            fromAccountId: activeAccount.id,
            fromAccountLabel: activeAccount.label,
            reason: 'rate_limit',
            httpStatus: 429,
            retryAfterSec,
            resetAtIso: new Date(Date.now() + retryAfterSec * 1000).toISOString(),
            detailMessage: `${activeAccount.label} reached a simulated Claude usage limit (HTTP 429). Choose another account manually to continue.`,
            suggestedAccountId: suggested?.id ?? null,
            suggestedAccountLabel: suggested?.label ?? null,
            partialContent: emittedText,
            preservedTokens: priorTokenEstimate + estimateTokens(emittedText),
          });
          res.end();
          return;
        }

        await sleep(12);
      }

      if (!closed) {
        writeSse(res, 'done', {
          finalAccountId: activeAccount.id,
          finalAccountLabel: activeAccount.label,
          switched: false,
          tokenCount: estimateTokens(emittedText),
        });
      }
      res.end();
      return;
    }

    if (!oauthCred || !preResolvedUpstream) {
      writeSse(res, 'error', {
        requiresRealAuth: true,
        message: `"${activeAccount.label}" does not have an active Claude OAuth session. Sign in with Claude OAuth or switch to Simulator mode.`,
      });
      res.end();
      return;
    }

    if (!preResolvedUpstream.ok || !preResolvedUpstream.body) {
      const errText = await preResolvedUpstream.text().catch(() => '');
      const limitInfo = detectClaudeUsageLimit(
        preResolvedUpstream.status,
        errText,
        preResolvedUpstream.headers,
      );

      if (limitInfo) {
        const suggested = fallbackAccounts[0];
        writeSse(res, 'rate_limit_pause', {
          fromAccountId: activeAccount.id,
          fromAccountLabel: activeAccount.label,
          reason: limitInfo.reason,
          httpStatus: limitInfo.httpStatus,
          retryAfterSec: limitInfo.retryAfterSec,
          resetAtIso: limitInfo.resetAtIso,
          detailMessage: limitInfo.detailMessage,
          suggestedAccountId: suggested?.id ?? null,
          suggestedAccountLabel: suggested?.label ?? null,
          partialContent: continuationPrefix,
          preservedTokens: priorTokenEstimate + estimateTokens(continuationPrefix),
        });
        res.end();
        return;
      }

      let detail = `Claude returned HTTP ${preResolvedUpstream.status}.`;
      try {
        const parsed = JSON.parse(errText) as { error?: { message?: string } };
        if (parsed.error?.message) detail = parsed.error.message;
      } catch {
        // Keep default status message
      }
      writeSse(res, 'error', {
        requiresRealAuth: preResolvedUpstream.status === 401 || preResolvedUpstream.status === 403,
        message: detail,
      });
      res.end();
      return;
    }

    const reader = preResolvedUpstream.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let accumulated = '';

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
              accountId: activeAccount.id,
              accountLabel: activeAccount.label,
            });
          } else if (parsed.type === 'error' && parsed.error) {
            const limitInfo = detectClaudeUsageLimit(
              parsed.error.type === 'overloaded_error' ? 529 : 429,
              JSON.stringify(parsed),
            );
            if (limitInfo) {
              const suggested = fallbackAccounts[0];
              const fullPartial = continuationPrefix + accumulated;
              writeSse(res, 'rate_limit_pause', {
                fromAccountId: activeAccount.id,
                fromAccountLabel: activeAccount.label,
                reason: limitInfo.reason,
                httpStatus: limitInfo.httpStatus,
                retryAfterSec: limitInfo.retryAfterSec,
                resetAtIso: limitInfo.resetAtIso,
                detailMessage: limitInfo.detailMessage,
                suggestedAccountId: suggested?.id ?? null,
                suggestedAccountLabel: suggested?.label ?? null,
                partialContent: fullPartial,
                preservedTokens: priorTokenEstimate + estimateTokens(fullPartial),
              });
              res.end();
              return;
            }
            throw new Error(parsed.error.message || 'Claude stream failed.');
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
        finalAccountId: activeAccount.id,
        finalAccountLabel: activeAccount.label,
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
}
