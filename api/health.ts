import {
  handleHealth,
  sendJson,
  type NodeApiRequest,
} from '../server/handlers.ts';
import type { ServerResponse } from 'http';

export default async function handler(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  await handleHealth(req, res);
}
