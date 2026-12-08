import type { ServerResponse } from 'http';
import {
  getQueryParam,
  handleVerifyAccount,
  sendJson,
  type NodeApiRequest,
} from '../../../../server/handlers.ts';

export default async function handler(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  const id = (req.params?.id ?? getQueryParam(req, 'id')).trim();
  if (!id) {
    sendJson(res, 400, { error: 'Account ID is required.' });
    return;
  }
  await handleVerifyAccount(req, res, id);
}
