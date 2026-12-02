/**
 * Shared Cortex route helpers — extracted verbatim from vite.config.ts
 * (ELITE_AUDIT_2026-12 Phase 3). Used by the extracted route modules in
 * this directory; vite.config.ts keeps thin wrappers for inline routes.
 */

export function makeSetCortexCors(isAllowedOrigin: (origin: string | undefined, hostHeader: string | undefined) => boolean) {
  return (req: any, res: any): boolean => {
    const origin = req.headers?.origin;
    if (!origin) return true;
    if (isAllowedOrigin(origin, req.headers?.host)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-cortex-key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      return true;
    }
    return false;
  };
}

export function jsonRes(res: any, code: number, obj: any) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

export function readBody(req: any): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => resolve(body));
  });
}
