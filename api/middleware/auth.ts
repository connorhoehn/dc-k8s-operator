import { IncomingMessage, ServerResponse } from 'node:http';
import { TokenManager, TokenScope } from '../../auth/TokenManager';

export function authMiddleware(
  tokenManager: TokenManager,
  req: IncomingMessage,
  res: ServerResponse,
  requiredScope: TokenScope = 'read',
): boolean {
  const token = tokenManager.extractFromHeader(req.headers.authorization);
  if (!token || !tokenManager.validate(token)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return false;
  }

  const scope = tokenManager.getScope(token);
  if (requiredScope === 'admin' && scope !== 'admin') {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden: admin token required' }));
    return false;
  }

  return true;
}
