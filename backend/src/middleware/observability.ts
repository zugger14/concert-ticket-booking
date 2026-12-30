import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * Observability middleware:
 * - Propagates or generates an `X-Request-Id` correlation header on every request/response
 *   for distributed tracing across load balancers, API pods, and payment webhooks.
 * - Measures end-to-end request duration with monotonic high-resolution timers (`hrtime`)
 *   and emits structured JSON access logs (for p95 < 500ms SLO monitoring & alerting).
 */
export function observabilityMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incomingId = req.header('X-Request-Id')?.trim();
  const requestId =
    incomingId && incomingId.length <= 128 ? incomingId : crypto.randomUUID();

  res.setHeader('X-Request-Id', requestId);
  const startNs = process.hrtime.bigint();

  res.on('finish', () => {
    // Keep automated Vitest output clean while logging in dev/production
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      return;
    }

    const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const entry = {
      level: res.statusCode >= 500 ? 'error' : 'info',
      timestamp: new Date().toISOString(),
      requestId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Number(durationMs.toFixed(2)),
    };
    console.log(JSON.stringify(entry));
  });

  next();
}
