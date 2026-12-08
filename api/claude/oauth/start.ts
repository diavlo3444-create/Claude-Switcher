import type { ServerResponse } from 'http';
import {
  handleOAuthStart,
  sendJson,
  type NodeApiRequest,
} from '../../../server/handlers.ts';

export default async function handler(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  await handleOAuthStart(req, res);
}
