/**
 * fly-cost-model.mjs — the Fly.io price table and the cost/eligibility
 * arithmetic built on it (task 2de2673e, "Right-size Fly infrastructure",
 * AC5).
 *
 * WHY THIS EXISTS
 *
 * AC5 asks whether the remaining topology can qualify for Fly's free tier.
 * Answering it needs two things this repository did not have: the actual
 * price of the shapes the organisation runs, and the allowance the free
 * tier includes. Both are facts about Fly, not facts about the repository,
 * so they live here as facts with a source and a read date, and the code
 * refuses to invent a number it does not have.
 *
 * THE RULES THIS FILE ENFORCES
 *
 *   1. NO INVENTED PRICES. Every price comes from FLY_PRICING_FACTS. A
 *      Machine whose shape is not in the table is UNRESOLVED, not free.
 *   2. A FLOOR IS NOT A TOTAL. The invoice is the only source of
 *      extensions, data transfer, certificates and support, so the estimate
 *      is a floor and names every section it could not read.
 *   3. COMPUTE ELIGIBILITY IS NOT ACCOUNT ELIGIBILITY. A topology can fit
 *      the free compute allowance and still be ineligible overall because
 *      the account carries resources the allowance does not cover.
 *   4. THE ALLOWANCE IS READ, NOT ASSUMED. Which plan the organisation is
 *      on is not exposed by the API, so the verdict is computed against
 *      the free-tier allowance and says so.
 *
 * The facts below were read from https://docs.fly.io/about/pricing on the
 * read date. Fly changes prices; a stale table is a stale number, so the
 * read date is part of the facts and the reconciliation record carries it.
 */

/**
 * The published Fly.io prices this model is built on.
 *
 * `readAt` is not decoration: a price table without a date cannot be
 * checked against the invoice it is supposed to predict.
 */
export const FLY_PRICING_FACTS = Object.freeze({
  source: 'https://docs.fly.io/about/pricing',
  readAt: '2026-12-08',
  currency: 'USD',
  /**
   * The published Machine prices. `includedMemoryMb` is the RAM the CPU
   * preset includes; RAM above it is billed at the additional-RAM rate.
   */
  machinePresets: Object.freeze([
    { cpuKind: 'shared', cpus: 1, memoryMb: 256, includedMemoryMb: 256, priceUsdPerMonth: 2.19 },
    { cpuKind: 'shared', cpus: 1, memoryMb: 512, includedMemoryMb: 256, priceUsdPerMonth: 3.69 },
    { cpuKind: 'shared', cpus: 1, memoryMb: 1024, includedMemoryMb: 256, priceUsdPerMonth: 6.7 },
    { cpuKind: 'shared', cpus: 2, memoryMb: 2048, includedMemoryMb: 2048, priceUsdPerMonth: 13.39 },
    { cpuKind: 'performance', cpus: 1, memoryMb: 2048, includedMemoryMb: 2048, priceUsdPerMonth: 33.0 },
    { cpuKind: 'performance', cpus: 2, memoryMb: 4096, includedMemoryMb: 4096, priceUsdPerMonth: 66.0 },
  ]),
  additionalRamUsdPerGbPerMonth: 6.0,
  stoppedMachineUsdPerGbRootfsPerMonth: 0.15,
  staticEgressIpUsdPerMonth: 3.6,
  dedicatedIpv4UsdPerMonth: 2.0,
  /**
   * The free plan: "$5 of usage every month" for Machines, volumes, data
   * transfer, Sprites and the Managed Postgres Developer plan, with a
   * limit of up to 3 Machines. Static egress IPs and extensions are NOT
   * in that list, so they are billed outside the credit.
   */
  freePlan: Object.freeze({
    monthlyCreditUsd: 5,
    machineLimit: 3,
    creditCovers: Object.freeze(['machines', 'volumes', 'data-transfer', 'sprites', 'managed-postgres-developer']),
    creditExcludes: Object.freeze(['static-egress-ip', 'dedicated-ipv4', 'extensions', 'support-plans', 'ssl-certificates']),
  }),
});

/**
 * Round to cents. Money in a record is money that will be compared with an
 * invoice, so it is never left as a repeating decimal.
 *
 * @param {number} value
 * @returns {number}
 */
export function roundUsd(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 100) / 100;
}

/**
 * Is this Machine running?
 *
 * A stopped or suspended Machine still bills its rootfs, so the two cases
 * are priced differently and must not be folded together.
 *
 * @param {unknown} state
 * @returns {boolean}
 */
export function isStartedMachineState(state) {
  return String(state ?? '').trim().toLowerCase() === 'started';
}

/**
 * Price one running Machine for a month.
 *
 * A shape that is not in the table is resolved from the CPU class base
 * price plus the additional-RAM rate, and a shape the table says nothing
 * about at all is UNRESOLVED — an unreadable price is not a zero price.
 *
 * @param {object} machine { cpuKind, cpus, memoryMb }
 * @param {object} [facts] the pricing facts
 * @returns {{ status: 'priced'|'unresolved', usd?: number, basis: string }}
 */
export function priceMachineMonth(machine, facts = FLY_PRICING_FACTS) {
  const cpuKind = String(machine?.cpuKind ?? '').trim().toLowerCase();
  const cpus = Number(machine?.cpus ?? 1);
  const memoryMb = Number(machine?.memoryMb);

  if (!cpuKind) {
    return {
      status: 'unresolved',
      basis: 'the Machine carries no CPU kind, so its price cannot be read from the price table',
    };
  }
  if (!Number.isFinite(memoryMb) || memoryMb <= 0) {
    return {
      status: 'unresolved',
      basis: 'the Machine carries no memory size, so its price cannot be read from the price table',
    };
  }

  const exact = facts.machinePresets.find(
    (preset) =>
      preset.cpuKind === cpuKind &&
      preset.cpus === cpus &&
      preset.memoryMb === memoryMb,
  );
  if (exact) {
    return {
      status: 'priced',
      usd: exact.priceUsdPerMonth,
      basis: `the published price of a ${cpuKind}-${cpus}x Machine with ${memoryMb} MB`,
    };
  }

  const base = facts.machinePresets.find(
    (preset) => preset.cpuKind === cpuKind && preset.cpus === cpus,
  );
  if (!base) {
    return {
      status: 'unresolved',
      basis: `the price table has no ${cpuKind}-${cpus}x Machine, so its price cannot be read`,
    };
  }

  const extraMb = memoryMb - base.includedMemoryMb;
  if (extraMb <= 0) {
    return {
      status: 'priced',
      usd: base.priceUsdPerMonth,
      basis: `the published price of the smallest ${cpuKind}-${cpus}x Machine; ${memoryMb} MB is below the ${base.includedMemoryMb} MB it includes`,
    };
  }

  const extraGb = extraMb / 1024;
  return {
    status: 'priced',
    usd: roundUsd(base.priceUsdPerMonth + extraGb * facts.additionalRamUsdPerGbPerMonth),
    basis: `the ${cpuKind}-${cpus}x base price plus ${roundUsd(extraGb)} GB of additional RAM at $${facts.additionalRamUsdPerGbPerMonth}/GB/month`,
  };
}

/**
 * Price the egress allocations of one app.
 *
 * A shared IPv4 and the anycast IPv6 addresses are free on every plan; a
 * static egress IP is billed hourly; a dedicated IPv4 is billed monthly.
 * An allocation type the model does not know is UNRESOLVED — an
 * unrecognised allocation is not a free one.
 *
 * @param {Array<object>} allocations [{ type }]
 * @param {object} [facts]
 * @returns {{ status: 'priced'|'unresolved', usd: number, items: Array<object>, reason?: string }}
 */
export function priceEgressAllocations(allocations, facts = FLY_PRICING_FACTS) {
  const items = [];
  let unresolved = 0;
  let total = 0;

  for (const allocation of Array.isArray(allocations) ? allocations : []) {
    const type = String(allocation?.type ?? '').trim().toLowerCase();
    if (type === 'egress_v4' || type === 'egress_v6') {
      total += facts.staticEgressIpUsdPerMonth;
      items.push({ type, usd: facts.staticEgressIpUsdPerMonth, basis: 'a static egress IP' });
    } else if (type === 'dedicated_v4') {
      total += facts.dedicatedIpv4UsdPerMonth;
      items.push({ type, usd: facts.dedicatedIpv4UsdPerMonth, basis: 'a dedicated IPv4 address' });
    } else if (type === 'shared_v4' || type === 'v6') {
      items.push({ type, usd: 0, basis: 'a shared IPv4 or anycast IPv6 address, which every plan includes' });
    } else {
      unresolved += 1;
      items.push({
        type: type || 'unknown',
        usd: null,
        basis: 'the allocation type is not one the price table names, so its price cannot be read',
      });
    }
  }

  if (unresolved > 0) {
    return {
      status: 'unresolved',
      usd: roundUsd(total),
      items,
      reason: `${unresolved} allocation(s) carry a type the price table does not name`,
    };
  }
  return { status: 'priced', usd: roundUsd(total), items };
}

/**
 * Estimate the monthly cost of a live topology.
 *
 * The estimate is a FLOOR. Sections the provider does not expose — the
 * rootfs size of a stopped Machine, extensions, data transfer, certificates
 * and the support plan — are named as unresolved instead of being
 * estimated, because an estimate that invents those numbers cannot be
 * compared with an invoice.
 *
 * @param {object} input
 * @param {Array<object>} input.machines [{ id, app, state, cpuKind, cpus, memoryMb }]
 * @param {Array<object>} [input.allocations] [{ type }]
 * @param {object} [input.facts]
 * @returns {object} the cost record
 */
export function estimateMonthlyCost({ machines, allocations, facts = FLY_PRICING_FACTS } = {}) {
  const list = Array.isArray(machines) ? machines : [];
  const computeItems = [];
  const stopped = [];
  let computeUsd = 0;
  let unresolvedCompute = 0;

  for (const machine of list) {
    if (isStartedMachineState(machine?.state)) {
      const price = priceMachineMonth(machine, facts);
      if (price.status === 'priced') {
        computeUsd += price.usd;
        computeItems.push({
          machineId: machine?.id ?? null,
          app: machine?.app ?? null,
          cpuKind: machine?.cpuKind ?? null,
          cpus: machine?.cpus ?? null,
          memoryMb: machine?.memoryMb ?? null,
          usd: price.usd,
          basis: price.basis,
        });
      } else {
        unresolvedCompute += 1;
        computeItems.push({
          machineId: machine?.id ?? null,
          app: machine?.app ?? null,
          cpuKind: machine?.cpuKind ?? null,
          cpus: machine?.cpus ?? null,
          memoryMb: machine?.memoryMb ?? null,
          usd: null,
          basis: price.basis,
        });
      }
    } else {
      stopped.push(machine);
    }
  }

  const egress = priceEgressAllocations(allocations, facts);
  const computeStatus = unresolvedCompute > 0 ? 'unresolved' : 'priced';

  return {
    facts: {
      source: facts.source,
      readAt: facts.readAt,
      currency: facts.currency,
    },
    compute: {
      status: computeStatus,
      usd: roundUsd(computeUsd),
      startedMachineCount: computeItems.length,
      items: computeItems,
    },
    egress,
    stoppedMachines: {
      status: 'unresolved',
      count: stopped.length,
      usd: null,
      basis: `the provider does not expose the rootfs size of a stopped Machine, so its $${facts.stoppedMachineUsdPerGbRootfsPerMonth}/GB/month charge cannot be read`,
    },
    extensions: {
      status: 'unresolved',
      usd: null,
      basis: 'Fly bills extensions such as Upstash at the provider list price; only the invoice says what they cost',
    },
    dataTransfer: {
      status: 'unresolved',
      usd: null,
      basis: 'outbound data volume is only visible on the invoice',
    },
    certificates: {
      status: 'unresolved',
      usd: null,
      basis: 'the certificate count is not exposed by the Machine inventory',
    },
    support: {
      status: 'unresolved',
      usd: null,
      basis: 'the organisation support plan is not exposed by the API',
    },
    floorUsd: roundUsd(computeUsd + egress.usd),
    floorMeans: 'the compute and egress charges that could be read from the live topology; every other section is named as unresolved above',
  };
}

/**
 * Can this topology qualify for Fly's free tier?
 *
 * Compute eligibility and account eligibility are reported separately,
 * because they answer different questions: the first asks whether the
 * running Machines fit the allowance, the second asks whether the
 * ACCOUNT can be free, which also depends on the resources the allowance
 * does not cover.
 *
 * @param {object} input
 * @param {object} input.cost the record from estimateMonthlyCost
 * @param {Array<object>} input.machines the live Machines
 * @param {object} [input.facts]
 * @returns {object} the eligibility record
 */
export function evaluateFreePlanEligibility({ cost, machines, facts = FLY_PRICING_FACTS } = {}) {
  const list = Array.isArray(machines) ? machines : [];
  const started = list.filter((machine) => isStartedMachineState(machine?.state));
  const credit = facts.freePlan.monthlyCreditUsd;
  const limit = facts.freePlan.machineLimit;

  const computeReasons = [];
  let computeStatus = 'eligible';

  if (cost?.compute?.status !== 'priced') {
    computeStatus = 'unresolved';
    computeReasons.push('the price of at least one running Machine could not be read, so the compute cost is unknown');
  } else if (cost.compute.usd > credit) {
    computeStatus = 'ineligible';
    computeReasons.push(
      `the live compute costs $${cost.compute.usd}/month, above the $${credit}/month the free plan includes`,
    );
  }
  if (started.length > limit) {
    computeStatus = 'ineligible';
    computeReasons.push(
      `${started.length} running Machines are above the free plan limit of ${limit} Machines`,
    );
  }

  const accountReasons = [...computeReasons];
  let accountStatus = computeStatus === 'ineligible' ? 'ineligible' : 'unresolved';

  const staticEgress = (cost?.egress?.items ?? []).filter(
    (item) => item.type === 'egress_v4' || item.type === 'egress_v6',
  );
  if (staticEgress.length > 0) {
    accountStatus = 'ineligible';
    accountReasons.push(
      `${staticEgress.length} static egress IPs cost $${cost.egress.usd}/month and the free plan credit does not cover static egress IPs`,
    );
  }
  if (cost?.egress?.status === 'unresolved' && accountStatus !== 'ineligible') {
    accountStatus = 'unresolved';
    accountReasons.push(cost.egress.reason);
  }
  if (accountStatus === 'unresolved') {
    accountReasons.push(
      'the extensions, certificates and support plan the account carries are not readable from the API, so the account cannot be shown to be free',
    );
  }

  return {
    plan: 'free',
    allowance: {
      monthlyCreditUsd: credit,
      machineLimit: limit,
      creditCovers: facts.freePlan.creditCovers,
      creditExcludes: facts.freePlan.creditExcludes,
      source: facts.source,
      readAt: facts.readAt,
    },
    compute: {
      status: computeStatus,
      runningMachineCount: started.length,
      monthlyComputeUsd: cost?.compute?.usd ?? null,
      reasons: computeReasons,
    },
    account: {
      status: accountStatus,
      reasons: accountReasons,
    },
  };
}
