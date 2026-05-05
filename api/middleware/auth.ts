import { IncomingMessage, ServerResponse } from 'node:http';
import { TokenManager } from '../../auth/TokenManager';

export function authMiddleware(
  tokenManager: TokenManager,
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  const token = tokenManager.extractFromHeader(req.headers.authorization);
  if (!token || !tokenManager.validate(token)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return false;
  }
  return true;
}
