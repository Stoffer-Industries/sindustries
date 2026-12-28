import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { jsonError } from '../lib/http';
import { asyncHandler } from '../lib/asyncHandler';
import { getCardById, getMonthlyBudget, upsertMonthlyBudget } from '../repos/cardsRepo';

export const cardsRouter = Router();

// All routes here run behind requireSession (see app.ts) so userId is read
// from req.session.userId rather than from a query/body parameter.
function sessionUserId(req: { session?: { userId: string } }): string {
  return req.session!.userId;
}

cardsRouter.get(
  '/cards/balance-history',
  asyncHandler(async (req, res) => {
    const userId = sessionUserId(req);

    const now = new Date();
    const defaultFrom = new Date(now.valueOf() - 30 * 24 * 60 * 60 * 1000);
    const fromDate = parseQueryDate(req.query.from, defaultFrom);
    const toDate = parseQueryDate(req.query.to, now);
    if (!fromDate || !toDate) {
      return jsonError(res, 400, 'BAD_REQUEST', 'from/to must be ISO dates');
    }
    if (fromDate > toDate) {
      return jsonError(res, 400, 'BAD_REQUEST', 'from must be before to');
    }

    const [cards, snapshots] = await Promise.all([
      prisma.linkedCard.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          displayName: true,
          provider: true,
          providerCardId: true,
          currentBalanceCents: true,
          availableBalanceCents: true,
          balanceCurrency: true,
          balanceOverdrawn: true,
          balanceUpdatedAt: true
        }
      }),
      prisma.accountBalanceSnapshot.findMany({
        where: {
          userId,
          capturedAt: { gte: fromDate, lte: toDate }
        },
        orderBy: { capturedAt: 'asc' },
        select: {
          cardId: true,
          capturedAt: true,
          currentBalanceCents: true,
          availableBalanceCents: true,
          currency: true,
          overdrawn: true
        }
      })
    ]);

    const series: Record<
      string,
      {
        capturedAt: Date;
        currentBalanceCents: number | null;
        availableBalanceCents: number | null;
        currency: string | null;
        overdrawn: boolean | null;
      }[]
    > = {};
    const totalsByCapturedAt = new Map<string, number>();

    for (const snapshot of snapshots) {
      series[snapshot.cardId] ??= [];
      series[snapshot.cardId].push(snapshot);

      const totalValue = snapshot.currentBalanceCents ?? snapshot.availableBalanceCents;
      if (totalValue !== null) {
        const key = snapshot.capturedAt.toISOString();
        totalsByCapturedAt.set(key, (totalsByCapturedAt.get(key) ?? 0) + totalValue);
      }
    }

    const totalSeries = Array.from(totalsByCapturedAt.entries())
      .map(([capturedAt, currentBalanceCents]) => ({
        capturedAt,
        currentBalanceCents
      }))
      .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));

    res.status(200).json({
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      accounts: cards,
      series,
      totalSeries
    });
  })
);

cardsRouter.delete(
  '/cards/:cardId',
  asyncHandler(async (req, res) => {
    const { cardId } = req.params;

    const card = await getCardById(cardId);
    if (!card) return jsonError(res, 404, 'NOT_FOUND', 'Card not found');

    // Ownership check: only the card's owner can delete it. The delete is
    // destructive, so an unknown card and someone else's card answer the
    // same way — a caller must not be able to probe for card ids.
    if (card.userId !== req.session!.userId) {
      return jsonError(res, 404, 'NOT_FOUND', 'Card not found');
    }

    // `Transaction`, `AccountBalanceSnapshot`, `CardMonthlyBudget` and
    // `BalanceAlertConfig` all cascade from `LinkedCard`, so the card's
    // history goes with it — that is the point of the route (self-service
    // removal of an account the provider superseded). No extra cascade
    // logic is needed.
    await prisma.linkedCard.delete({ where: { id: cardId } });

    res.status(200).json({ deleted: true, cardId });
  })
);

cardsRouter.post(
  '/cards/:cardId/budget',
  asyncHandler(async (req, res) => {
    const { cardId } = req.params;
    const monthlyLimitCents =
      typeof req.body?.monthlyLimitCents === 'number'
        ? req.body.monthlyLimitCents
        : null;

    if (!monthlyLimitCents || monthlyLimitCents <= 0) {
      return jsonError(res, 400, 'BAD_REQUEST', 'monthlyLimitCents must be > 0');
    }

    const card = await getCardById(cardId);
    if (!card) return jsonError(res, 404, 'NOT_FOUND', 'Card not found');

    // Ownership check: only the card's owner can set its budget.
    if (card.userId !== req.session!.userId) {
      return jsonError(res, 404, 'NOT_FOUND', 'Card not found');
    }

    const budget = await upsertMonthlyBudget({
      cardId,
      userId: card.userId,
      month: currentMonthKey(),
      monthlyLimitCents
    });

    res.status(200).json({ budget });
  })
);

cardsRouter.get(
  '/cards/:cardId/spend-summary',
  asyncHandler(async (req, res) => {
    const { cardId } = req.params;
    const month = typeof req.query.month === 'string' ? req.query.month : null;
    if (!month) return jsonError(res, 400, 'BAD_REQUEST', 'month is required');

    const [y, m] = month.split('-').map((s) => Number(s));
    if (!y || !m || m < 1 || m > 12) {
      return jsonError(res, 400, 'BAD_REQUEST', 'month must be YYYY-MM');
    }

    const card = await getCardById(cardId);
    if (!card) return jsonError(res, 404, 'NOT_FOUND', 'Card not found');
    // Ownership check: only the card's owner can read its spend summary.
    if (card.userId !== req.session!.userId) {
      return jsonError(res, 404, 'NOT_FOUND', 'Card not found');
    }

    const from = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
    const to = new Date(Date.UTC(y, m, 1, 0, 0, 0));

    const txns = await prisma.transaction.findMany({
      where: {
        cardId,
        userId: req.session!.userId,
        occurredAt: { gte: from, lt: to },
        direction: 'debit'
      },
      select: { amountCents: true }
    });

    const spendCents = txns.reduce((acc, t) => acc + t.amountCents, 0);

    const budget = await getMonthlyBudget(cardId, month);

    res.status(200).json({
      cardId,
      month,
      spendCents,
      monthlyLimitCents: budget?.monthlyLimitCents ?? null
    });
  })
);

function currentMonthKey() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function parseQueryDate(value: unknown, fallback: Date) {
  if (typeof value !== 'string') return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? null : parsed;
}