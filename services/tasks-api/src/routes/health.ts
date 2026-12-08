import type { RequestHandler } from 'express';
import { Router } from 'express';

type CheckDatabase = () => Promise<void>;
type HealthMetadata = () => Record<string, unknown>;

export function createHealthHandler(
  checkDatabase: CheckDatabase,
  metadata: HealthMetadata
): RequestHandler {
  return async (_req, res) => {
    const base = metadata();

    try {
      await checkDatabase();
      return res.status(200).json({
        status: 'ok',
        ...base,
        dependencies: { database: 'ok' }
      });
    } catch (error) {
      // Keep provider details and query text out of the public health body.
      // The full error remains in service logs for incident diagnosis.
      console.error('[tasks-api] database health check failed', error);
      return res.status(503).json({
        status: 'error',
        ...base,
        dependencies: { database: 'unavailable' }
      });
    }
  };
}

export function createHealthRouter(checkDatabase: CheckDatabase): Router {
  const router = Router();
  router.get('/health', createHealthHandler(checkDatabase, () => ({ version: 'v1' })));
  return router;
}
