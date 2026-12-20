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
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
  // The record's feb028e2-after block derives the after window from the
  // recorded deploy instant. The window it states is closed, so the refusal
  // used to observe it here is the command-line DISAGREEMENT, which carries
  // the derived window in its message.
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
  assert.match(r.stderr, /ruled: 2026-12-19T19:00:00Z -> 2026-12-20T19:00:00Z/);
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
