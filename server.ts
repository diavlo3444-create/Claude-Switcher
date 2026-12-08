import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import {
  handleChatStream,
  handleDeleteAccount,
  handleHealth,
  handleListAccounts,
  handleOAuthCallback,
  handleOAuthConfig,
  handleOAuthStart,
  handleVerifyAccount,
} from './server/handlers.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function createServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (req, res) => {
    void handleHealth(req, res);
  });

  app.get('/api/claude/oauth/config', (req, res) => {
    void handleOAuthConfig(req, res);
  });

  app.post('/api/claude/oauth/start', (req, res) => {
    void handleOAuthStart(req, res);
  });

  app.get(['/auth/claude/callback', '/auth/claude/callback/', '/api/claude/oauth/callback'], (req, res) => {
    void handleOAuthCallback(req, res);
  });

  app.get('/api/claude/accounts', (req, res) => {
    void handleListAccounts(req, res);
  });

  app.post('/api/claude/accounts/:id/verify', (req, res) => {
    void handleVerifyAccount(req, res, req.params.id);
  });

  app.delete('/api/claude/accounts/:vaultAccountId', (req, res) => {
    void handleDeleteAccount(req, res, req.params.vaultAccountId);
  });

  app.post('/api/chat/stream', (req, res) => {
    void handleChatStream(req, res);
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
