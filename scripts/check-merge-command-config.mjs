#!/usr/bin/env node
// scripts/check-merge-command-config.mjs
//
// Guard: fail if a DOCUMENTED merge command contradicts the repository's
// merge configuration.
//
// Background: `main` is protected by a GitHub merge queue (live configuration
// verified 2026-12-06: mergeMethod REBASE, mergingStrategy ALLGREEN,
// minimumEntriesToMerge 1). While the queue is enabled `gh pr merge` refuses
// the branch-deletion flag, so a doc that tells an agent to pass it hands out
// a command that fails at the moment somebody follows it. The canonical
// procedure lives in agents/skills/dev/pr-process/SKILL.md; this guard keeps
// every other doc (agent definitions, runbooks) consistent with it, and
// checks the canonical doc against the repository's LIVE merge configuration.
//
// Usage:
//   node scripts/check-merge-command-config.mjs           # static checks
//   node scripts/check-merge-command-config.mjs --live    # + live config check
//
// Exit codes:
//   0 - no offenders
//   1 - at least one offender
//   2 - invocation / IO error

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { extname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = process.cwd();

// The canonical merge procedure. Every other doc is checked against it.
const CANONICAL_DOC = 'agents/skills/dev/pr-process/SKILL.md';

// The repository whose merge configuration this guard protects.
const REPO_OWNER = 'Stoffer-Industries';
const REPO_NAME = 'sindustries';
const REPO_SLUG = `${REPO_OWNER}/${REPO_NAME}`;

// gh refuses these while the merge queue is enabled; the queue deletes the
// remote branch itself once the entry merges.
const FORBIDDEN_FLAGS = ['--delete-branch', '-d'];

// A merge command must carry one of these so the PR is enqueued rather than
// merged directly. `--auto` is what the canonical procedure documents.
const ENQUEUE_FLAGS = ['--auto', '--rebase', '--squash', '--merge'];

// Files that may quote the forbidden form because they define or pin it.
const ALLOWLIST_FILES = new Set([
  'scripts/check-merge-command-config.mjs',
  'scripts/test/check-merge-command-config.test.mjs'
]);

// Per-line escape hatch: a line that legitimately has to name the forbidden
// flag may end with this marker.
const LINE_ESCAPE_RE = /\ballow-merge-command-drift\b/;

// Text files a documented merge command can live in.
const TEXT_EXT = new Set([
  '.md', '.mdx', '.txt', '.sh', '.bash', '.zsh',
  '.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx',
  '.yml', '.yaml', '.toml', '.json', '.ini', '.cfg'
]);

const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', '.git', 'target', 'logs', 'incremental',
  'deps', '.next', '.turbo', '.cache', 'coverage', '.vercel', '.expo',
  'android', 'ios', 'generated', '__pycache__', 'vendor'
]);

const IS_DIRECT_INVOCATION =
  import.meta.url === pathToFileURL(process.argv[1] ?? '').href;

export {
  CANONICAL_DOC,
  ENQUEUE_FLAGS,
  FORBIDDEN_FLAGS,
  REPO_SLUG,
  extractCandidates,
  parseInvocation,
  findCommandOffenders,
  checkCanonicalDoc,
  compareLiveConfig,
  findOffenders
};

/**
 * Every string in a file that could be a documented command: the lines of
 * each fenced code block, plus every inline code span outside a fence.
 *
 * Fenced blocks and inline spans are kept apart on purpose. A doc that
 * explains the forbidden flag in prose splits it across two inline spans
 * (the flag in one, the command in another); treating prose as one command
 * would flag the canonical procedure's own explanation.
 */
function extractCandidates(content) {
  const candidates = [];
  const lines = content.split('\n');
  let inFence = false;
  let fenceChar = null;

  lines.forEach((line, index) => {
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
        fenceChar = null;
      }
      return;
    }
    if (inFence) {
      candidates.push({ text: line, line: index + 1, source: 'fence' });
      return;
    }
    const spanRe = /(?<!`)`([^`\n]+)`(?!`)/g;
    let match;
    while ((match = spanRe.exec(line)) !== null) {
      candidates.push({ text: match[1], line: index + 1, source: 'inline' });
    }
  });

  return candidates;
}

/**
 * A documented merge command, or null when the candidate is only a prose
 * mention of `gh pr merge` (no argument and no flag after it).
 */
function parseInvocation(text) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const mergeAt = tokens.findIndex(
    (token, index) =>
      token === 'merge' && tokens[index - 1] === 'pr' && tokens[index - 2] === 'gh'
  );
  if (mergeAt === -1) return null;

  const rest = tokens.slice(mergeAt + 1);
  const flags = rest.filter((token) => token.startsWith('-') && token !== '-');
  if (rest.length === 0) return null;
  if (flags.length === 0 && !rest[0].startsWith('-')) {
    // `gh pr merge 123` - a positional argument, so a real command.
    return { tokens, flags, positional: rest[0] };
  }
  if (flags.length === 0) return null;
  return { tokens, flags, positional: null };
}

/**
 * The repository a documented command targets, or null when it targets a
 * different repository (those are out of scope for this guard).
 */
function targetRepo(invocation) {
  const index = invocation.tokens.indexOf('--repo');
  if (index === -1) return REPO_SLUG;
  const value = invocation.tokens[index + 1];
  if (!value) return REPO_SLUG;
  return value;
}

/**
 * Every documented merge command that contradicts the merge configuration.
 */
function findCommandOffenders(files) {
  const offenders = [];
  for (const file of files) {
    if (ALLOWLIST_FILES.has(file.path)) continue;
    let content;
    try {
      content = file.read ? file.read() : readFileSync(file.absolutePath, 'utf8');
    } catch {
      continue;
    }
    const lines = content.split('\n');
    for (const candidate of extractCandidates(content)) {
      if (LINE_ESCAPE_RE.test(lines[candidate.line - 1] ?? '')) continue;
      const invocation = parseInvocation(candidate.text);
      if (!invocation) continue;
      if (targetRepo(invocation) !== REPO_SLUG) continue;

      const forbidden = invocation.flags.filter((flag) =>
        FORBIDDEN_FLAGS.includes(flag)
      );
      if (forbidden.length > 0) {
        offenders.push({
          kind: 'forbidden-flag',
          file: file.path,
          line: candidate.line,
          detail: `documents ${forbidden.join(' ')}; the merge queue is enabled on ${REPO_SLUG} and gh refuses it`
        });
        continue;
      }

      const enqueues = invocation.flags.some((flag) =>
        ENQUEUE_FLAGS.includes(flag)
      );
      if (!enqueues) {
        offenders.push({
          kind: 'no-enqueue-flag',
          file: file.path,
          line: candidate.line,
          detail: 'documents a merge command with no enqueue flag (--auto/--rebase/--squash/--merge); a queue-protected main must be enqueued'
        });
      }
    }
  }
  return offenders;
}

/**
 * The canonical procedure must still carry the queue contract, so the doc
 * cannot silently lose the part that makes the merge observable.
 */
function checkCanonicalDoc(content) {
  const offenders = [];
  const required = [
    { token: 'mergeQueueEntry', why: 'the queue entry poll' },
    { token: 'mergeCommit.oid', why: 'the landed-commit read-back' }
  ];
  for (const { token, why } of required) {
    if (!content.includes(token)) {
      offenders.push({
        kind: 'canonical-doc',
        file: CANONICAL_DOC,
        line: 0,
        detail: `no longer documents ${token} (${why})`
      });
    }
  }
  return offenders;
}

/**
 * The canonical doc against the repository's live merge configuration.
 *
 * liveConfig: null (queue disabled), or
 * { mergeMethod, mergingStrategy, minimumEntriesToMerge }.
 */
function compareLiveConfig(docContent, liveConfig) {
  const offenders = [];
  if (!liveConfig) {
    return [
      {
        kind: 'live-config',
        file: CANONICAL_DOC,
        line: 0,
        detail: 'the merge queue is not enabled on main, but the canonical doc still documents the queue procedure'
      }
    ];
  }
  const stated = {
    mergeMethod: /mergeMethod:\s*([A-Z_]+)/.exec(docContent)?.[1] ?? null,
    mergingStrategy: /mergingStrategy:\s*([A-Z_]+)/.exec(docContent)?.[1] ?? null,
    minimumEntriesToMerge:
      /minimumEntriesToMerge:\s*(\d+)/.exec(docContent)?.[1] ?? null
  };
  for (const key of ['mergeMethod', 'mergingStrategy', 'minimumEntriesToMerge']) {
    if (liveConfig[key] === undefined || liveConfig[key] === null) {
      // The API did not report this value; do not invent a mismatch.
      continue;
    }
    const live = String(liveConfig[key]);
    if (stated[key] === null) {
      offenders.push({
        kind: 'live-config',
        file: CANONICAL_DOC,
        line: 0,
        detail: `does not state the live ${key} (${live}); add it so the doc cannot drift from the live configuration`
      });
      continue;
    }
    if (stated[key] !== live) {
      offenders.push({
        kind: 'live-config',
        file: CANONICAL_DOC,
        line: 0,
        detail: `states ${key} = ${stated[key]}, the live configuration is ${live}`
      });
    }
  }
  return offenders;
}

/**
 * Every offender in the repository, plus the files that were scanned.
 */
function findOffenders(options = {}) {
  const {
    repoRoot = REPO_ROOT,
    files = null,
    canonicalDocContent = null,
    liveConfig = undefined
  } = options;

  let scanned;
  if (files) {
    scanned = files;
  } else {
    let tracked;
    try {
      tracked = execFileSync('git', ['ls-files', '-z'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
      });
    } catch (error) {
      throw new Error(`git ls-files failed: ${error.message}`);
    }
    scanned = tracked
      .split('\0')
      .filter(Boolean)
      .filter((path) => !path.split('/').some((part) => SKIP_DIRS.has(part)))
      .filter((path) => TEXT_EXT.has(extname(path).toLowerCase()))
      .map((path) => ({
        path,
        absolutePath: resolve(repoRoot, path)
      }));
  }

  const offenders = findCommandOffenders(scanned);

  let docContent = canonicalDocContent;
  if (docContent === null) {
    try {
      docContent = readFileSync(resolve(repoRoot, CANONICAL_DOC), 'utf8');
    } catch {
      docContent = '';
    }
  }
  offenders.push(...checkCanonicalDoc(docContent));

  if (liveConfig !== undefined) {
    offenders.push(...compareLiveConfig(docContent, liveConfig));
  }

  return { offenders, scannedFiles: scanned.length };
}

/**
 * The repository's live merge configuration, read with the GitHub GraphQL
 * API. Returns null when the queue is disabled. Throws when the API cannot
 * be reached.
 */
function fetchLiveMergeConfig() {
  const query = `query {
  repository(owner:"${REPO_OWNER}", name:"${REPO_NAME}") {
    mergeQueue(branch:"main") { configuration { mergeMethod mergingStrategy minimumEntriesToMerge } }
  }
}`;
  const raw = execFileSync(
    'gh',
    ['api', 'graphql', '-f', `query=${query}`],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
  );
  const parsed = JSON.parse(raw);
  if (parsed.errors && parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((e) => e.message).join('; '));
  }
  const queue = parsed?.data?.repository?.mergeQueue ?? null;
  if (!queue || !queue.configuration) return null;
  return queue.configuration;
}

function main() {
  const live = process.argv.includes('--live');
  let liveConfig;
  if (live) {
    try {
      liveConfig = fetchLiveMergeConfig();
    } catch (error) {
      // A live read is best effort: the static checks still run and the API
      // being unreachable must not turn CI red on its own.
      console.warn(
        `! check-merge-command-config: live merge configuration unavailable (${error.message}); static checks only`
      );
    }
  }

  let result;
  try {
    result = findOffenders({ liveConfig });
  } catch (error) {
    console.error(`✗ check-merge-command-config: ${error.message}`);
    process.exit(2);
  }

  const { offenders, scannedFiles } = result;
  if (offenders.length === 0) {
    console.log(
      `✓ check-merge-command-config: scanned ${scannedFiles} file(s) - documented merge commands match the merge configuration`
    );
    process.exit(0);
  }

  console.error(
    `✗ check-merge-command-config: ${offenders.length} documented merge command(s) contradict the merge configuration`
  );
  for (const offender of offenders) {
    const where = offender.line
      ? `${offender.file}:${offender.line}`
      : offender.file;
    console.error(`  ${where}  [${offender.kind}] ${offender.detail}`);
  }
  console.error('');
  console.error(
    `The canonical merge procedure is ${CANONICAL_DOC}. Follow it: enqueue with --auto, poll the queue entry, read the landed commit from mergeCommit.oid.`
  );
  process.exit(1);
}

if (IS_DIRECT_INVOCATION) main();
