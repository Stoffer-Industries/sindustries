// scripts/test/read-neon-egress-window.test.mjs
//
// Unit tests for scripts/read-neon-egress-window.mjs. Run with:
//   node --test scripts/test/read-neon-egress-window.test.mjs
//
// Every case here refuses BEFORE the script reaches the Neon API, so the
// tests never touch the network and never need a real key: a placeholder
// NEON_API_KEY is enough, because the refusal path is what is under test.
//
// What is under test is the WINDOW DERIVATION: a window that comes from the
// measurement record's own ruled-window block, and a command-line window
// that disagrees with that block. A read that does not cover exactly the
// ruled window must be refused by the tool, not by the operator's memory.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = new URL('../read-neon-egress-window.mjs', import.meta.url).pathname;
const RECORD = new URL(
  '../../docs/ops/tasks-neon-egress-measurement.md',
  import.meta.url,
).pathname;

function runScript(args) {
  return spawnSync('node', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NEON_API_KEY: 'test-placeholder-not-a-real-key' },
  });
}

function withDoc(body, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'egress-window-'));
  const path = join(dir, 'record.md');
  writeFileSync(path, body);
  try {
    return fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function docWithBlock(name, block) {
  return `# record\n\n<!-- ruled-window: ${name} -->\n\n\`\`\`json\n${block}\n\`\`\`\n`;
}

test('derives the window from the record block when no --from/--to is given', () => {
  // A deploy instant far in the future, so the derived window has not closed
  // and the script refuses it -- which is how this test observes the
  // derivation without reading the API.
  const body = docWithBlock(
    'unit-after',
    JSON.stringify({
      derive: { start_offset_hours: 24, length_hours: 24, align: 'hour' },
      deploy_instant: '2099-01-01T00:30:00Z',
      buckets: 24,
    }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'unit-after']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    // floored to 2099-01-01T00:00:00Z, +24 h to start, 24 h long to the end.
    assert.match(r.stderr, /the window ends at 2099-01-03T00:00:00Z/);
  });
});

// The record's OWN deploy instant, so the derived window is a real, closed
// one: without the constants guard the tool would walk straight on to the
// Neon API (exit 2 on failure), and the refusal below (exit 1) proves the
// derivation was refused BEFORE the network was touched.
const SHIPPED_DEPLOY_INSTANT = '2026-12-18T19:08:12Z';

test('refuses a block whose start_offset_hours is not the fixed 24', () => {
  // The exact shape of the reproduction: the block's offset edited away from
  // the fixed +24 h. The read must refuse rather than derive a window the
  // fill side would refuse outright.
  const body = docWithBlock(
    'unit-after',
    JSON.stringify({
      derive: { start_offset_hours: 0, length_hours: 24, align: 'hour' },
      deploy_instant: SHIPPED_DEPLOY_INSTANT,
      buckets: 24,
    }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'unit-after']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /the doc fixes the after window at \(\+24 h, 24 h long\)/);
    assert.match(r.stderr, /the block is not a place to re-choose the window after the fact/);
  });
});

test('refuses a block whose length_hours is not the fixed 24', () => {
  const body = docWithBlock(
    'unit-after',
    JSON.stringify({
      derive: { start_offset_hours: 24, length_hours: 48, align: 'hour' },
      deploy_instant: SHIPPED_DEPLOY_INSTANT,
      buckets: 24,
    }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'unit-after']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /the doc fixes the after window at \(\+24 h, 24 h long\)/);
  });
});

test('refuses a block whose alignment is not hour', () => {
  const body = docWithBlock(
    'unit-after',
    JSON.stringify({
      derive: { start_offset_hours: 24, length_hours: 24, align: 'day' },
      deploy_instant: SHIPPED_DEPLOY_INSTANT,
      buckets: 24,
    }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'unit-after']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /does not state the alignment "hour"/);
  });
});

test("the shipped record's own block cannot be steered to another window", () => {
  // The shipped feb028e2-after block, with its offset edited from 24 to 0.
  // The read must refuse: the block states the derivation, it is not a place
  // to re-choose the window after the fact.
  const body = docWithBlock(
    'feb028e2-after',
    JSON.stringify({
      derive: { start_offset_hours: 0, length_hours: 24, align: 'hour' },
      deploy_instant: SHIPPED_DEPLOY_INSTANT,
      buckets: 24,
    }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'feb028e2-after']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /the doc fixes the after window at \(\+24 h, 24 h long\)/);
  });
});

test('refuses a command-line window that disagrees with the record block', () => {
  const body = docWithBlock(
    'unit-after',
    JSON.stringify({
      derive: { start_offset_hours: 24, length_hours: 24, align: 'hour' },
      deploy_instant: '2099-01-01T00:30:00Z',
    }),
  );
  withDoc(body, (path) => {
    const r = runScript([
      '--doc',
      path,
      '--ruled-window',
      'unit-after',
      '--from',
      '2026-01-01T00:00:00Z',
      '--to',
      '2026-01-02T00:00:00Z',
    ]);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /disagrees with the record's ruled window/);
    assert.match(r.stderr, /ruled: 2099-01-02T00:00:00Z -> 2099-01-03T00:00:00Z/);
  });
});

test('derives the window from a block that states a ruled window', () => {
  const body = docWithBlock(
    'unit-before',
    JSON.stringify({
      task: 'unit',
      ruled: { from: '2099-01-01T00:00:00Z', to: '2099-01-02T00:00:00Z' },
      buckets: 24,
    }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'unit-before']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /the window ends at 2099-01-02T00:00:00Z/);
  });
});

test('refuses a block that states neither a ruled window nor a deploy instant', () => {
  const body = docWithBlock('unit-after', JSON.stringify({ buckets: 24, note: 'nothing else' }));
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'unit-after']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /states neither a ruled window nor a deploy instant/);
  });
});

test('refuses a named block the record does not carry', () => {
  const body = docWithBlock(
    'unit-after',
    JSON.stringify({ derive: { start_offset_hours: 24, length_hours: 24, align: 'hour' }, deploy_instant: '2099-01-01T00:30:00Z' }),
  );
  withDoc(body, (path) => {
    const r = runScript(['--doc', path, '--ruled-window', 'missing-block']);
    assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.match(r.stderr, /expected exactly 1 '<!-- ruled-window: missing-block -->' anchor/);
  });
});

test('the shipped record derives the window its own block states', () => {
  // The record's feb028e2-after block STATES its after window -- it is ruled
  // in the block, not derived from the recorded deploy instant (Quinn's
  // ruling of 2026-12-21T08:21:42Z). The window it states has NOT closed, so
  // the refusal observed here is the command-line DISAGREEMENT, which is
  // checked first and carries the block's own window in its message.
  const r = runScript([
    '--doc',
    RECORD,
    '--ruled-window',
    'feb028e2-after',
    '--from',
    '2026-01-01T00:00:00Z',
    '--to',
    '2026-01-02T00:00:00Z',
  ]);
  assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stderr, /disagrees with the record's ruled window/);
  assert.match(r.stderr, /ruled: 2026-12-20T19:00:00Z -> 2026-12-21T19:00:00Z/);
});

test("the shipped record's after block is ruled, and its deploy instant is renamed", () => {
  // The rename is load-bearing, not cosmetic: the read tool takes its deploy
  // branch only when the key `deploy_instant` is present, so the key's new
  // name is what stops the block from selecting its own window. If anyone
  // renames it back, this block starts deriving a window that was ruled
  // against -- so the rename is pinned here, against the shipped record.
  const doc = readFileSync(RECORD, 'utf8');
  const anchor = doc.indexOf('<!-- ruled-window: feb028e2-after -->');
  assert.notEqual(anchor, -1, 'the shipped record carries the feb028e2-after block');
  const fence = doc.indexOf('```json', anchor);
  const body = doc.slice(fence + '```json'.length, doc.indexOf('\n```', fence));
  const block = JSON.parse(body);
  assert.equal(block.deploy_instant, undefined, 'the block must not carry a deploy_instant key');
  assert.equal(block.deploy_instant_recorded, '2026-12-18T19:08:12Z');
  assert.equal(block.ruled.from, '2026-12-20T19:00:00Z');
  assert.equal(block.ruled.to, '2026-12-21T19:00:00Z');
  assert.equal(block.reanchor, null);
});

test('refuses --ruled-window without --doc', () => {
  const r = runScript(['--ruled-window', 'feb028e2-after']);
  assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stderr, /--ruled-window requires --doc/);
});

test('refuses --from without --to', () => {
  const r = runScript(['--from', '2026-01-01T00:00:00Z']);
  assert.equal(r.status, 1, `expected exit 1\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stderr, /--from and --to must be given together/);
});
