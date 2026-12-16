// Content Scheduler — shared manual-publish handler.
//
// There are TWO authenticated entry points that publish an item on demand:
//
//   - POST /content-scheduler/items/:id/publish         (worker, x-actor-secret)
//   - POST /content-scheduler/items/:id/manual-publish  (browser, Clerk bearer)
//
// The worker path keeps its own URL, its own secret, and its caller contract
// unchanged (docs/specs/content-scheduler-auth-tech-design.md). The browser
// path exists because the browser used to call the worker-owned `/publish`
// URL, which in production demands `x-actor-secret` — a machine credential the
// browser must never hold. The design resolves that collision with a
// distinct browser command instead of widening the worker route to accept a
// Clerk token (docs/specs/content-scheduler-clerk-auth-tech-design.md,
// Risk 1 and the route matrix).
//
// Both paths run the SAME domain publish orchestration through this module,
// so the browser cannot drift from the worker: one implementation, one
// auto-post cancellation rule, one result mapping.

import { prisma } from '../lib/prisma.ts';
import { badRequest, notFound, sendError } from '../lib/http.ts';
import { getAucklandTodayParts } from './contentSchedulerPublish.ts';
import { publishContentSchedulerItem } from './contentSchedulerPublishService.ts';
import { publishThreadContentSchedulerItem } from './contentSchedulerThreadPublish.ts';
import { getJobSchedulerAdapter } from './contentSchedulerJobs.ts';

export type ManualPublishOutcome =
  | { ok: true; item: unknown; today: string }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      // Extra response fields for the failure shapes that carry data
      // (currently the thread cleanup list).
      extra?: Record<string, unknown>;
    };

/**
 * Publish (or re-publish) one item and return a structured outcome the
 * route layer maps to an HTTP response.
 *
 * The publish actor is always the domain-level `manual` publish kind. The
 * HUMAN who triggered a browser publish is NOT recorded here: the item
 * model has no `publishedBy` column and this task ships no database
 * migration (tech design: "No database migration is required"). The
 * verified principal is carried by the route, not by the domain service.
 */
export async function executeManualPublish(itemId: string): Promise<ManualPublishOutcome> {
  // Dispatch by kind: single-tweet items go through the existing publish
  // service; thread items (task 1016cbff) go through the chain orchestrator
  // so positions 1..n are posted as in_reply_to replies with full
  // compensation on partial failure.
  const existing = await prisma.contentSchedulerItem.findUnique({
    where: { id: itemId },
    select: { kind: true }
  });
  const isThread = (existing?.kind ?? 'scheduled') === 'thread';

  if (isThread) {
    const threadResult = await publishThreadContentSchedulerItem(itemId);
    if (threadResult.ok === false) {
      if (threadResult.code === 'NOT_FOUND') {
        return { ok: false, status: 404, code: 'NOT_FOUND', message: threadResult.message };
      }
      if (threadResult.code === 'NOT_THREAD') {
        return { ok: false, status: 400, code: 'NOT_THREAD', message: threadResult.message };
      }
      if (threadResult.code === 'MISSING_CREDENTIALS') {
        return { ok: false, status: 503, code: 'MISSING_CREDENTIALS', message: threadResult.message };
      }
      if (threadResult.code === 'PUBLISH_FAILED') {
        return { ok: false, status: 502, code: 'PUBLISH_FAILED', message: threadResult.message };
      }
      if (threadResult.code === 'CLEANUP_REQUIRED') {
        return { ok: false, status: 409, code: 'CLEANUP_REQUIRED', message: threadResult.message };
      }
      return { ok: false, status: 409, code: threadResult.code, message: threadResult.message };
    }
    const { date } = getAucklandTodayParts();
    const threadItem = await prisma.contentSchedulerItem.findUnique({ where: { id: itemId } });
    return { ok: true, item: threadItem, today: date };
  }

  const result = await publishContentSchedulerItem(itemId, 'manual');

  if (result.ok === false) {
    if (result.code === 'NOT_FOUND') {
      return { ok: false, status: 404, code: 'NOT_FOUND', message: result.message };
    }
    if (result.code === 'MISSING_CREDENTIALS') {
      return { ok: false, status: 503, code: 'MISSING_CREDENTIALS', message: result.message };
    }
    if (result.code === 'PUBLISH_FAILED') {
      return { ok: false, status: 502, code: 'PUBLISH_FAILED', message: result.message };
    }
    return { ok: false, status: 409, code: result.code, message: result.message };
  }

  // On successful manual publish, cancel any in-flight auto-post job and
  // bump the schedule version so a stale delayed job exits cleanly.
  if (result.item?.autoPostJobId) {
    try {
      await getJobSchedulerAdapter().cancelAutoPost(result.item.autoPostJobId);
    } catch (err) {
      // Stale-version check is the safety net.
    }
    await prisma.contentSchedulerItem.update({
      where: { id: itemId },
      data: {
        autoPostJobId: null,
        autoPostScheduleVersion: (result.item.autoPostScheduleVersion ?? 0) + 1,
        autoPostLastEnqueuedAt: new Date()
      }
    });
  }

  const { date } = getAucklandTodayParts();
  return { ok: true, item: result.item, today: date };
}

/**
 * Map a manual-publish outcome onto the HTTP response. `extra` is merged
 * into the success body (the browser route uses it to echo the verified
 * principal). Failure bodies are identical for both entry points.
 */
export function sendManualPublishOutcome(
  res: any,
  outcome: ManualPublishOutcome,
  extra: Record<string, unknown> = {}
): void {
  if (outcome.ok === false) {
    if (outcome.status === 404) return notFound(res, outcome.code, outcome.message);
    if (outcome.status === 400) return badRequest(res, outcome.code, outcome.message);
    if (outcome.extra) {
      return res.status(outcome.status).json({
        error: { code: outcome.code, message: outcome.message, ...outcome.extra }
      });
    }
    return sendError(res, outcome.status, outcome.code, outcome.message);
  }
  return res.json({ data: outcome.item, today: outcome.today, ...extra });
}
