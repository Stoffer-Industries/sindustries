import request from 'supertest';
import { describe, expect, it } from 'vitest';

// Task 1cbf0b19 (AC3): the zod-based request-body schema is pinned to
// zod >=4.6.6, and a large constrained payload must not exhaust memory
// before it is ever handed to a schema. The app's global
// express.json({ limit: '1mb' }) (src/app.ts) rejects an oversized body
// with 413 before any route handler or zod parse runs, so this asserts
// the guard at the HTTP boundary — the same contract the sibling
// tasks-api suite covers in test/body-limit.test.ts.
//
// No Prisma mock is needed: the body-parser limit middleware is
// registered ahead of every route in src/app.ts, so an oversized request
// never reaches a route handler or the database.
describe('JSON body limit', () => {
  it('returns 413 for an oversized JSON request', async () => {
    const { createApp } = await import('../src/app.ts');
    const response = await request(createApp())
      .post('/api/v1/content-scheduler/items')
      .set('Content-Type', 'application/json')
      .send({ value: 'x'.repeat(2 * 1024 * 1024) });

    expect(response.status).toBe(413);
  });

  it('does not reject a small JSON request on size grounds', async () => {
    const { createApp } = await import('../src/app.ts');
    const response = await request(createApp())
      .post('/api/v1/content-scheduler/items')
      .set('Content-Type', 'application/json')
      .send({ value: 'x' });

    expect(response.status).not.toBe(413);
  });
});
