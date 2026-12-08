import type { ServerResponse } from 'http';
import {
  getQueryParam,
  handleDeleteAccount,
  sendJson,
  type NodeApiRequest,
} from '../../../../server/handlers.ts';

export default async function handler(req: NodeApiRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'DELETE') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }
  const id = (req.params?.id ?? getQueryParam(req, 'id')).trim();
  if (!id) {
    sendJson(res, 400, { error: 'Account ID is required.' });
    return;
  }
  await handleDeleteAccount(req, res, id);
}
