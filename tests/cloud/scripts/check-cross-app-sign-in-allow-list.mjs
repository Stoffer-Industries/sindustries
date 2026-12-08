#!/usr/bin/env node
// check-cross-app-sign-in-allow-list.mjs — the cross-app sign-in
// destination contract.
//
// The GymTrack login page is the sign-in page for the Tasks app and
// Mission Control: their `VITE_CLERK_SIGN_IN_URL` points at the GymTrack
// hostname, because the Clerk instance is hosted there. Clerk appends the
// page the visitor came from as `redirect_url`, and the visitor has to be
// able to land back in the app that sent them.
//
// The destination is attacker-controllable — anyone can link to
// `/login?redirect_url=…` — so the GymTrack app honours it ONLY for the
// frontends that share its Clerk instance. Those origins are written down
// in the app (`apps/gymtrack/src/lib/externalSignInTarget.js`), which
// means they can drift away from the hostnames the rest of the system
// actually uses.
//
// This check pins the app's allow-list to the hostname matrix: every
// frontend surface except GymTrack itself, in production and staging.
//
// Pure Node 22, no deps. Exits 0 when the allow-list matches, 1 when it
// does not, 2 on an invocation/IO error.
//
// Usage:
//   node tests/cloud/scripts/check-cross-app-sign-in-allow-list.mjs [<repo-root>]

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const ALLOW_LIST_PATH = 'apps/gymtrack/src/lib/externalSignInTarget.js';
const MATRIX_PATH = 'infra/cloud/hostname-matrix.json';

// The frontends that share the Clerk instance hosted on the GymTrack
// hostname. GymTrack itself is NOT one of them: it is the app the
// visitor is already on.
const SHARED_CLERK_FRONTENDS = ['mission-control', 'tasks-app'];

export function expectedAllowList(repoRoot = REPO_ROOT) {
  const matrix = JSON.parse(readFileSync(join(repoRoot, MATRIX_PATH), 'utf8'));
  const origins = new Set();
  for (const surface of matrix.surfaces) {
    if (!SHARED_CLERK_FRONTENDS.includes(surface.id)) continue;
    for (const hostname of [surface.production, surface.staging]) {
      if (hostname) origins.add(`https://${hostname}`);
    }
  }
  return [...origins].sort();
}

export function appAllowList(repoRoot = REPO_ROOT) {
  const source = readFileSync(join(repoRoot, ALLOW_LIST_PATH), 'utf8');
  const block = source.match(/ALLOWED_EXTERNAL_SIGN_IN_ORIGINS\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  if (!block) throw new Error(`could not find ALLOWED_EXTERNAL_SIGN_IN_ORIGINS in ${ALLOW_LIST_PATH}`);
  return [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
}

export function checkAllowList(repoRoot = REPO_ROOT) {
  const expected = expectedAllowList(repoRoot);
  const actual = appAllowList(repoRoot);
  const errors = [];
  for (const origin of expected) {
    if (!actual.includes(origin)) {
      errors.push(`${ALLOW_LIST_PATH} does not allow ${origin}, which shares this Clerk instance`);
    }
  }
  for (const origin of actual) {
    if (!expected.includes(origin)) {
      errors.push(`${ALLOW_LIST_PATH} allows ${origin}, which is not a frontend that shares this Clerk instance`);
    }
  }
  return errors;
}

function main() {
  const repoRoot = process.argv[2] ? resolve(process.argv[2]) : REPO_ROOT;
  try {
    const errors = checkAllowList(repoRoot);
    if (errors.length > 0) {
      for (const error of errors) process.stderr.write(`cross-app sign-in allow-list: ${error}\n`);
      process.exit(1);
    }
    process.stdout.write('cross-app sign-in allow-list check passed\n');
  } catch (error) {
    process.stderr.write(`cross-app sign-in allow-list check failed: ${error.message}\n`);
    process.exit(2);
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
