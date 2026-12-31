#!/usr/bin/env node
/**
 * Capture a real `resync` frame from the tasks-api change stream.
 *
 * Task 19690ed8, AC1: "Reproduce the unprompted board refresh and capture
 * which SSE frame/reason (resync reason, or fallback-interval poll) triggers
 * it, with a timestamp Tom can correlate."
 *
 * The script presents a deliberately stale resume cursor - the same condition
 * the board hits when its retained cursor falls outside the server's retention
 * window - and records the `resync` frame the server answers with: the
 * reason it names, the cursor it wants the client to resume from, and a
 * timestamp. The evidence record is the artifact; the server log line with
 * the same cursor is the other half of the correlation.
 *
 * Usage:
 *   TASKS_API_BASE_URL=... ROWAN_TASKS_API_APPROVAL_TOKEN=... \
 *     node scripts/capture-resync-repro.mjs [outfile.json]
 *
 * The credential is read from the environment and is never written to the
 * evidence record.
 */

import { writeFile } from 'node:fs/promises';
import { captureResyncFrame } from '../src/utils/resyncCapture.js';

const baseUrl =
  process.env.TASKS_API_BASE_URL || 'https://tasks-api.sindustries.co.nz/api/v1';
const token =
  process.env.ROWAN_TASKS_API_APPROVAL_TOKEN || process.env.TASKS_API_APPROVAL_TOKEN;
const lastEventId = process.env.CAPTURE_LAST_EVENT_ID || '1';
const timeoutMs = Number(process.env.CAPTURE_TIMEOUT_MS || 15000);
const outFile = process.argv[2] || null;

if (!token) {
  console.error(
    'capture-resync-repro: no credential in the environment (expected ROWAN_TASKS_API_APPROVAL_TOKEN or TASKS_API_APPROVAL_TOKEN)'
  );
  process.exit(2);
}

const evidence = await captureResyncFrame({
  baseUrl,
  token,
  lastEventId,
  timeoutMs
});

const serialised = `${JSON.stringify(evidence, null, 2)}\n`;

if (outFile) {
  await writeFile(outFile, serialised, 'utf8');
}

process.stdout.write(serialised);

if (evidence.outcome === 'resync-captured') {
  process.exit(0);
}
if (evidence.outcome === 'http-error') {
  process.exit(3);
}
process.exit(4);
