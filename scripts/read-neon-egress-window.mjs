#!/usr/bin/env node
// read-neon-egress-window.mjs
//
// Reads ONE closed production egress window from Neon's hourly consumption
// series and asserts the shape of the read before it reports a number.
//
// The hourly series is the only route that can produce a window measurement.
// The cumulative counter route (`/projects/{id}/consumption`) has no timeline
// and its refresh cadence / metering offset are unmodelled, so it can only
// ever be a coarse sanity band -- it is read here with `--counter` and is
// never used as the window.
//
// Usage:
//   NEON_API_KEY=... node scripts/read-neon-egress-window.mjs \
//     --from 2026-12-10T08:00:00Z --to 2026-12-11T08:00:00Z \
//     [--expect-buckets 24] [--counter] [--json]
//
//   NEON_API_KEY=... node scripts/read-neon-egress-window.mjs \
//     --doc docs/ops/tasks-neon-egress-measurement.md \
//     --ruled-window feb028e2-after [--counter] [--json]
//
// The second form reads the window from the measurement record's OWN ruled
// window block instead of the command line, and refuses a command-line
// window that disagrees with it. A window taken from the command line is a
// window nobody checked: the record's block is the authority, and a read
// that does not cover exactly that window must be refused by a tool, not by
// the operator's memory. The derivation mirrors scripts/fill_record.py's
// `derived_window` (floor the deploy instant to the hour, then +offset,
// then +length), so the read and the fill agree on one window.
//
// The API key is read from the environment and is never printed, logged or
// written to stdout/stderr.
//
// Exit codes:
//   0 -- window read and every assertion passed
//   1 -- usage error, or an assertion failed (the window is NOT trustworthy)
//   2 -- the API call failed (HTTP/network/parse); nothing was measured
//
// Why the assertions matter: the API returns the in-progress hour when `to`
// is in the future, so a naive read can silently sum 25 buckets with a
// partial tail and look like a 24-hour window. This script refuses to report
// a number unless the bucket count, the boundaries and the contiguity all
// match exactly what was asked for.
//
// The per-bucket series is carried in the result (`series`), not only its
// count. The window's history expires (the v2 history's lower bound rolls at
// 7 days and is floored by the billing period), so a window that is read once
// can never be re-read later: the series that came with THAT read is the only
// surviving witness of it. A total alone cannot be re-derived into buckets,
// which is why the series is emitted rather than summarised.

import process from "node:process";
import { readFileSync } from "node:fs";

const NEON_API_BASE = "https://console.neon.tech/api/v2";
const PROJECT_ID = "odd-breeze-32823209";
const ORG_ID = "org-dry-grass-92330972";
const METRICS = "public_network_transfer_bytes,private_network_transfer_bytes";
const HOUR_MS = 3600_000;

// The derivation's CONSTANTS are fixed by the measurement record's rules and
// are enforced here exactly as scripts/fill_record.py enforces them
// (AFTER_WINDOW_ALIGN / AFTER_WINDOW_START_OFFSET_HOURS /
// AFTER_WINDOW_LENGTH_HOURS). The block STATES the derivation; it is not a
// place to re-choose the window after the fact. Without this check the read
// side would happily derive a DIFFERENT window from an edited block than the
// fill side would accept -- and a window the fill refuses outright can never
// be filled, which is exactly what the ruled-window design exists to
// prevent.
const AFTER_WINDOW_ALIGN = "hour";
const AFTER_WINDOW_START_OFFSET_HOURS = 24;
const AFTER_WINDOW_LENGTH_HOURS = 24;

function usage(message) {
  if (message) console.error(`ERROR: ${message}`);
  console.error(
    [
      "Usage:",
      "  NEON_API_KEY=... node scripts/read-neon-egress-window.mjs \\",
      "    --from <ISO-UTC> --to <ISO-UTC> [--expect-buckets 24] [--counter] [--json]",
      "",
      "  NEON_API_KEY=... node scripts/read-neon-egress-window.mjs \\",
      "    --doc <record.md> --ruled-window <name> [--counter] [--json]",
      "",
      "  --from/--to          the closed window boundaries (UTC ISO-8601)",
      "  --doc                the measurement record that carries the ruled window",
      "  --ruled-window       the ruled-window block's name in that record",
      "                       (e.g. feb028e2-after); the window is DERIVED from",
      "                       the block, and a --from/--to that disagrees with",
      "                       it is refused",
      "  --expect-buckets     required bucket count (default 24; a ruled-window",
      "                       block that states 'buckets' supplies it)",
      "  --counter            also read the cumulative counter as a sanity band",
      "  --json               emit machine-readable JSON instead of a table",
      "",
      "The result always carries the per-bucket `series` (timeframe_start,",
      "timeframe_end, public bytes, private bytes) next to the window totals;",
    ].join("\n"),
  );
  process.exit(1);
}

function parseArgs(argv) {
  const args = { expectBuckets: 24, counter: false, json: false, expectBucketsGiven: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from") args.from = argv[++i];
    else if (arg === "--to") args.to = argv[++i];
    else if (arg === "--doc") args.doc = argv[++i];
    else if (arg === "--ruled-window") args.ruledWindow = argv[++i];
    else if (arg === "--expect-buckets") {
      args.expectBuckets = Number(argv[++i]);
      args.expectBucketsGiven = true;
    } else if (arg === "--counter") args.counter = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") usage(null);
    else usage(`unknown argument: ${arg}`);
  }
  if (Boolean(args.from) !== Boolean(args.to)) usage("--from and --to must be given together");
  if (args.ruledWindow && !args.doc) usage("--ruled-window requires --doc <record.md>");
  if (!args.from && !args.ruledWindow) {
    usage("--from and --to are required, or --doc with --ruled-window");
  }
  if (!Number.isInteger(args.expectBuckets) || args.expectBuckets < 1) {
    usage("--expect-buckets must be a positive integer");
  }
  return args;
}

// The document anchor that binds the AUTHORITATIVE ruled window to a block.
// The name is free-form (a task-scoped name such as `feb028e2-after` is
// how the record's own blocks are named), so the anchor is matched by name
// and not by a fixed vocabulary.
const RULED_ANCHOR_RE = /^<!--\s*ruled-window:\s*(?<name>[a-z0-9-]+)\s*-->\s*$/gm;
const FENCE_RE = /```json\n([\s\S]*?)\n```/;

function deriveWindowFromDoc(docText, name) {
  const anchors = [...docText.matchAll(RULED_ANCHOR_RE)].filter((m) => m.groups.name === name);
  if (anchors.length !== 1) {
    fail(
      `expected exactly 1 '<!-- ruled-window: ${name} -->' anchor in the document, found ${anchors.length}`,
    );
  }
  const anchor = anchors[0];
  const fence = FENCE_RE.exec(docText.slice(anchor.index + anchor[0].length));
  if (!fence) fail(`no fenced JSON block follows the '<!-- ruled-window: ${name} -->' anchor`);
  let block;
  try {
    block = JSON.parse(fence[1]);
  } catch (error) {
    fail(`the '<!-- ruled-window: ${name} -->' block is not valid JSON: ${error.message}`);
  }
  if (block.deploy_instant) {
    const derive = block.derive ?? {};
    if (derive.align !== AFTER_WINDOW_ALIGN) {
      fail(
        `the '<!-- ruled-window: ${name} -->' block's derivation does not state the ` +
          `alignment ${JSON.stringify(AFTER_WINDOW_ALIGN)} (it states ${JSON.stringify(derive.align)}) -- the window must ` +
          "land on the grid the hourly series is measured on",
      );
    }
    // The deploy instant is parsed BEFORE the constants are checked, so the
    // two tools refuse in the same order: an unreadable instant first, then
    // the constants, then the derivation itself.
    const deployMs = parseInstant(String(block.deploy_instant), "deploy_instant");
    const offsetHours = Number(derive.start_offset_hours);
    const lengthHours = Number(derive.length_hours);
    if (!Number.isFinite(offsetHours) || !Number.isFinite(lengthHours)) {
      fail(
        `the '<!-- ruled-window: ${name} -->' block's derivation must carry a numeric ` +
          "'start_offset_hours' and 'length_hours'",
      );
    }
    // The constants are the FILL's constants: the read derives the SAME window
    // the fill would, or it refuses. An edited block that chose its own
    // offset/length would produce a window the fill refuses, so the number
    // could never be written back -- the read side must not be able to steer
    // the window either.
    if (
      offsetHours !== AFTER_WINDOW_START_OFFSET_HOURS ||
      lengthHours !== AFTER_WINDOW_LENGTH_HOURS
    ) {
      fail(
        `the '<!-- ruled-window: ${name} -->' block's derivation is ` +
          `(+${offsetHours} h, ${lengthHours} h long), but the doc fixes the after window at ` +
          `(+${AFTER_WINDOW_START_OFFSET_HOURS} h, ${AFTER_WINDOW_LENGTH_HOURS} h long) -- the ` +
          "derivation is stated in the block and enforced by the tool, so the block is not a " +
          "place to re-choose the window after the fact",
      );
    }
    // FLOOR the instant to the hour, never ceil: the window must stay wholly
    // after the change. Mirrors scripts/fill_record.py's `derived_window`.
    const flooredMs = Math.floor(deployMs / HOUR_MS) * HOUR_MS;
    const fromMs = flooredMs + offsetHours * HOUR_MS;
    const toMs = fromMs + lengthHours * HOUR_MS;
    return {
      fromMs,
      toMs,
      buckets: block.buckets,
      source:
        `deploy_instant ${block.deploy_instant} floored to ${iso(flooredMs)}, ` +
        `+${offsetHours} h, ${lengthHours} h long`,
    };
  }
  if (block.ruled?.from && block.ruled?.to) {
    return {
      fromMs: parseInstant(String(block.ruled.from), "ruled.from"),
      toMs: parseInstant(String(block.ruled.to), "ruled.to"),
      buckets: block.buckets,
      source: "the block's own ruled window",
    };
  }
  fail(
    `the '<!-- ruled-window: ${name} -->' block states neither a ruled window nor a ` +
      "deploy instant, so no window can be derived from it",
  );
}

function parseInstant(value, label) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) usage(`${label} is not a parseable instant: ${value}`);
  return ms;
}

function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function apiGet(path, apiKey) {
  const response = await fetch(`${NEON_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status} from ${path}: ${body.slice(0, 300)}`);
  }
  return response.json();
}

function collectBuckets(payload) {
  const buckets = [];
  for (const project of payload.projects ?? []) {
    for (const period of project.periods ?? []) {
      for (const entry of period.consumption ?? []) {
        const metrics = {};
        for (const metric of entry.metrics ?? []) {
          metrics[metric.metric_name] = metric.value;
        }
        buckets.push({
          timeframe_start: entry.timeframe_start,
          timeframe_end: entry.timeframe_end,
          publicBytes: metrics.public_network_transfer_bytes ?? 0,
          privateBytes: metrics.private_network_transfer_bytes ?? 0,
        });
      }
    }
  }
  return buckets;
}

function fail(message, details = {}) {
  console.error(`ASSERTION FAILED: ${message}`);
  for (const [key, value] of Object.entries(details)) {
    console.error(`  ${key}: ${value}`);
  }
  process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.NEON_API_KEY;
  if (!apiKey) {
    console.error("ERROR: NEON_API_KEY is not set in the environment.");
    process.exit(2);
  }

  let fromMs;
  let toMs;
  let ruledWindow = null;
  if (args.ruledWindow) {
    let docText;
    try {
      docText = readFileSync(args.doc, "utf8");
    } catch (error) {
      console.error(`ERROR: the measurement record could not be read: ${error.message}`);
      process.exit(2);
    }
    const derived = deriveWindowFromDoc(docText, args.ruledWindow);
    fromMs = derived.fromMs;
    toMs = derived.toMs;
    ruledWindow = {
      block: args.ruledWindow,
      doc: args.doc,
      source: derived.source,
    };
    // A command-line window that disagrees with the record's own ruled
    // window is refused, not reconciled: the block is the authority, and a
    // read of some other 24 hours is exactly the mistake this form exists
    // to make impossible.
    if (
      args.from &&
      (parseInstant(args.from, "--from") !== fromMs ||
        parseInstant(args.to, "--to") !== toMs)
    ) {
      fail("the window on the command line disagrees with the record's ruled window", {
        ruled: `${iso(fromMs)} -> ${iso(toMs)}`,
        command_line: `${args.from} -> ${args.to}`,
        ruled_window_block: args.ruledWindow,
      });
    }
    if (!args.expectBucketsGiven && derived.buckets) {
      args.expectBuckets = derived.buckets;
    }
  } else {
    fromMs = parseInstant(args.from, "--from");
    toMs = parseInstant(args.to, "--to");
  }
  if (toMs <= fromMs) usage("--to must be after --from");
  const observedHours = (toMs - fromMs) / HOUR_MS;

  // A window that has not closed yet cannot be measured: the API returns the
  // in-progress hour for it, and that bucket keeps moving.
  const nowMs = Date.now();
  if (toMs > nowMs) {
    console.error(
      `ERROR: the window ends at ${iso(toMs)}, which is in the future (now ${iso(nowMs)}). ` +
        "A window must be closed before it is read.",
    );
    process.exit(1);
  }

  // A window whose boundaries are not on the hour can never be satisfied by
  // an hourly series, and the bucket-count check would MISCLASSIFY it as a
  // CLAMP -- a cause an operator cannot act on at the after row, where no
  // re-anchor door exists.  So the misalignment is its OWN cause, checked
  // BEFORE the read: floor the instant to the hour and read again.
  const fromDate = new Date(fromMs);
  const toDate = new Date(toMs);
  if (
    fromDate.getUTCMinutes() !== 0 ||
    fromDate.getUTCSeconds() !== 0 ||
    toDate.getUTCMinutes() !== 0 ||
    toDate.getUTCSeconds() !== 0
  ) {
    console.error(
      `ERROR: the window ${iso(fromMs)} -> ${iso(toMs)} is not on the hour grid the ` +
        "hourly series is measured on, so no read can satisfy it. This is NOT a clamp " +
        "(a clamp means the history's lower bound truncated the read) and NOT a " +
        "publication lag. Floor the instant to the hour and read again.",
    );
    process.exit(1);
  }

  const query = new URLSearchParams({
    from: iso(fromMs),
    to: iso(toMs),
    granularity: "hourly",
    org_id: ORG_ID,
    metrics: METRICS,
    project_ids: PROJECT_ID,
    limit: "100",
  });

  let payload;
  try {
    payload = await apiGet(`/consumption_history/v2/projects?${query}`, apiKey);
  } catch (error) {
    console.error(`ERROR: hourly series read failed: ${error.message}`);
    process.exit(2);
  }

  const raw = collectBuckets(payload).sort((a, b) =>
    a.timeframe_start < b.timeframe_start ? -1 : a.timeframe_start > b.timeframe_start ? 1 : 0,
  );

  // Drop any bucket that starts at or after the window end (the partial tail
  // the API returns for a window that has not fully closed).
  const dropped = raw.filter((bucket) => Date.parse(bucket.timeframe_start) >= toMs);
  const buckets = raw.filter((bucket) => Date.parse(bucket.timeframe_start) < toMs);

  if (buckets.length === 0) {
    console.error(
      "ERROR: the hourly series returned no buckets for this window. The window lies entirely " +
        "outside the readable history (the billing period start), so the read is void -- it is a " +
        "clamp, not a publication lag. Apply the named fallback; never substitute silently.",
    );
    process.exit(2);
  }
  if (buckets.length !== args.expectBuckets) {
    const firstStart = buckets[0].timeframe_start;
    const lastEnd = buckets[buckets.length - 1].timeframe_end;
    const missing = args.expectBuckets - buckets.length;
    // A shortfall and a clamp look the same to a bucket-count check, and they
    // need opposite responses, so they are never reported as one failure:
    //   * first bucket starts exactly at the window start -> the series has
    //     not published the window's final bucket(s) yet (publication lag).
    //     Re-read the SAME window later; do not re-anchor, do not substitute.
    //   * first bucket starts LATER than the window start -> the history's
    //     lower bound has silently truncated the read (clamp). Apply the
    //     named fallback (re-anchor) and record it; never substitute silently.
    const cause =
      Date.parse(firstStart) === fromMs
        ? "PUBLICATION LAG -- the first bucket starts exactly at the window start, so the series " +
          "has not published the window's final bucket(s) yet. Re-read the SAME window later; " +
          "do NOT re-anchor and do NOT substitute another window."
        : "CLAMP -- the first bucket starts later than the window start, so the history's lower " +
          "bound has silently truncated the read. Apply the named fallback (re-anchor to another " +
          "complete 24-hour window) and record it; never substitute a window silently.";
    fail(`expected ${args.expectBuckets} buckets, got ${buckets.length} (${missing} missing)`, {
      window: `${iso(fromMs)} -> ${iso(toMs)}`,
      first: firstStart,
      last: lastEnd,
      dropped_partial_tail: dropped.length,
      cause,
    });
  }
  if (Date.parse(buckets[0].timeframe_start) !== fromMs) {
    fail("first bucket does not start at the window start", {
      expected: iso(fromMs),
      actual: buckets[0].timeframe_start,
    });
  }
  if (Date.parse(buckets[buckets.length - 1].timeframe_end) !== toMs) {
    fail("last bucket does not end at the window end", {
      expected: iso(toMs),
      actual: buckets[buckets.length - 1].timeframe_end,
    });
  }
  for (let i = 1; i < buckets.length; i += 1) {
    const previousEnd = Date.parse(buckets[i - 1].timeframe_end);
    const thisStart = Date.parse(buckets[i].timeframe_start);
    if (thisStart !== previousEnd) {
      fail("buckets are not contiguous", {
        gap_between: `${buckets[i - 1].timeframe_end} -> ${buckets[i].timeframe_start}`,
      });
    }
  }

  const publicBytes = buckets.reduce((total, bucket) => total + bucket.publicBytes, 0);
  const privateBytes = buckets.reduce((total, bucket) => total + bucket.privateBytes, 0);
  const projectedMonthlyBytes = Math.round((publicBytes / observedHours) * 24 * 30);

  // The retained witness: the per-bucket series behind the totals above, in
  // the API's own field names so it can be checked against the raw response.
  const series = buckets.map((bucket) => ({
    timeframe_start: bucket.timeframe_start,
    timeframe_end: bucket.timeframe_end,
    public_network_transfer_bytes: bucket.publicBytes,
    private_network_transfer_bytes: bucket.privateBytes,
  }));

  let counter = null;
  if (args.counter) {
    try {
      const payloadCounter = await apiGet(`/projects/${PROJECT_ID}/consumption`, apiKey);
      counter = {
        as_of: iso(Date.now()),
        data_transfer_bytes: payloadCounter.data_transfer_bytes ?? null,
      };
    } catch (error) {
      // The counter is a sanity band only; failing to read it must not fail
      // the window read, but it must be visible.
      counter = { as_of: iso(Date.now()), error: error.message };
    }
  }

  const result = {
    window: { from: iso(fromMs), to: iso(toMs), observed_hours: observedHours },
    // The read's own as-of instant: the record states when the window was
    // read, and the fill checks a DERIVED window's closure against it.
    read_at: iso(Date.now()),
    // Where the window came from, when it came from the record's own ruled
    // window block: the read carries its own provenance, so the witness and
    // the window cannot drift apart.
    ruled_window: ruledWindow,
    buckets: buckets.length,
    dropped_partial_tail: dropped.length,
    public_network_transfer_bytes: publicBytes,
    private_network_transfer_bytes: privateBytes,
    projected_monthly_bytes: projectedMonthlyBytes,
    projected_monthly_gb: Number((projectedMonthlyBytes / 1e9).toFixed(3)),
    series,
    counter,
  };

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Window            : ${result.window.from} -> ${result.window.to}`);
  if (result.ruled_window) {
    console.log(`Ruled window      : ${result.ruled_window.block} (${result.ruled_window.source})`);
  }
  console.log(`Observed hours    : ${result.window.observed_hours}`);
  console.log(`Buckets           : ${result.buckets} (expected ${args.expectBuckets})`);
  console.log(`Dropped tail      : ${result.dropped_partial_tail}`);
  console.log(`public_network_transfer_bytes : ${publicBytes}`);
  console.log(`private_network_transfer_bytes: ${privateBytes}`);
  console.log(`Projected monthly : ${projectedMonthlyBytes} B (${result.projected_monthly_gb} GB/30d)`);
  console.log("");
  console.log("Per-bucket series (the retained witness; the sum equals the window totals):");
  for (const bucket of series) {
    console.log(
      `  ${bucket.timeframe_start} -> ${bucket.timeframe_end}  ` +
        `public=${bucket.public_network_transfer_bytes}  private=${bucket.private_network_transfer_bytes}`,
    );
  }
  if (counter) {
    console.log(
      counter.error
        ? `Counter (band)    : UNAVAILABLE - ${counter.error}`
        : `Counter (band)    : ${counter.data_transfer_bytes} B as of ${counter.as_of}`,
    );
  }
}

await main();
