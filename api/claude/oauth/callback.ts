import type { ServerResponse } from 'http';
import {
  handleOAuthCallback,
  sendJson,
  type NodeApiRequest,
} from '../../../server/handlers.ts';

export default async function handler(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  await handleOAuthCallback(req, res);
}
