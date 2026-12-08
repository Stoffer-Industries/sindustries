#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.argv[2] ?? new URL('../../..', import.meta.url).pathname);
const workflowPath = '.github/workflows/deploy-production-vercel-frontends.yml';
const workflow = readFileSync(resolve(root, workflowPath), 'utf8');
const errors = [];

function requirePattern(pattern, message) {
  if (!pattern.test(workflow)) errors.push(message);
}

requirePattern(/workflow_dispatch:/, 'workflow must be manually dispatchable');
requirePattern(/workflow_call:/, 'workflow must remain reusable');
requirePattern(/environment:\s*production/, 'deploy job must use the production GitHub environment');
requirePattern(/cancel-in-progress:\s*false/, 'production deploys must not cancel in flight');
requirePattern(/PRODUCTION_VERCEL_DEPLOY_ENABLED/, 'workflow must carry the explicit production deploy gate');
requirePattern(/vercel-project-facts\.mjs/, 'project, app path, and domain must come from the repo contract');
requirePattern(/VERCEL_TARGET:\s*production/, 'one production target must drive pull, build, and deploy');
requirePattern(/npm ci/, 'workflow must install from the root workspace lockfile');
requirePattern(/--skip-domain/, 'candidate must stay off the stable domain until promotion');
requirePattern(/vercel promote/, 'candidate must be promoted explicitly');
requirePattern(/verify-live-vercel-bundle\.mjs/, 'workflow must verify the promoted live bundle');
requirePattern(
  /assert-vercel-build-env\.mjs/,
  'workflow must assert the required build-time env vars before it builds a candidate',
);
requirePattern(
  /assert-vercel-deployment-ready\.mjs/,
  'workflow must assert the candidate deployment is ready before it is promoted',
);

// A candidate that answers HTTP 200 can still be a blank app: a build whose
// required VITE_* value is empty compiles into a bundle that throws at
// module init and renders nothing. The bundle must therefore be verified
// BEFORE a deployment exists, and the verification must read the build
// output on disk.
//
// The candidate's own URL cannot be used for that check. Both production
// Vercel projects carry `ssoProtection: all_except_custom_domains`, so an
// anonymous request to a candidate URL is answered with Vercel's login
// page: the "bundle" such a check reads is that login page, and every
// candidate fails with a missing production value. That is what broke the
// production frontend deploys from 2026-12-06 onwards.
const builtBundleCheck = workflow.indexOf('verify-live-vercel-bundle.mjs --surface "${{ inputs.surface }}" --bundle-dir');
const deployCommand = workflow.indexOf('vercel deploy');
const promoteCommand = workflow.indexOf('vercel promote');
if (builtBundleCheck === -1) {
  errors.push('workflow must verify the built bundle before it deploys a candidate');
} else if (deployCommand === -1) {
  errors.push('workflow must deploy a candidate');
} else if (builtBundleCheck > deployCommand) {
  errors.push(
    'the built bundle must be verified before the candidate is deployed: ' +
      'a bundle whose required VITE_* value is empty renders a blank page',
  );
}
if (/verify-live-vercel-bundle\.mjs[^\n]*--url\s+"?\$CANDIDATE_URL/.test(workflow)) {
  errors.push(
    'the candidate bundle must not be read over HTTP: the candidate is behind Vercel Authentication, ' +
      'so an anonymous fetch reads Vercel login page instead of the bundle',
  );
}
const liveBundleCheck = workflow.indexOf('verify-live-vercel-bundle.mjs --surface "${{ inputs.surface }}" --url "https://$DOMAIN/"');
if (liveBundleCheck === -1) {
  errors.push('workflow must verify the live bundle on the stable custom domain');
}
const readinessCheck = workflow.indexOf('assert-vercel-deployment-ready.mjs');
if (readinessCheck === -1) {
  errors.push('workflow must assert the candidate deployment is ready before it is promoted');
} else if (promoteCommand === -1) {
  errors.push('workflow must promote a verified candidate');
} else if (readinessCheck > promoteCommand) {
  errors.push('the candidate deployment must be asserted ready before the candidate is promoted');
}
requirePattern(/openssl x509 -noout -checkhost/, 'workflow must verify the stable hostname certificate');

// The Vercel CLI resolves a project from the VERCEL_ORG_ID/VERCEL_PROJECT_ID
// env pair when either is exported: `getLinkedProject` fails outright when
// only one of them is set, and ignores the .vercel/project.json link a
// previous `vercel link` wrote. A workflow that binds by the matrix-owned
// project name must therefore export neither of the reserved names and let
// the link file carry the resolved ids.
const envExports = [...workflow.matchAll(/^\s+(VERCEL_[A-Z0-9_]+):/gm)].map((match) => match[1]);
const orgExported = envExports.includes('VERCEL_ORG_ID');
const projectExported = envExports.includes('VERCEL_PROJECT_ID');
if (orgExported !== projectExported) {
  errors.push('VERCEL_ORG_ID and VERCEL_PROJECT_ID must be exported together or not at all: the Vercel CLI rejects a lone scope env var and ignores the linked project');
}
const scopeSecretRefs = [...workflow.matchAll(/secrets\.VERCEL_ORG_ID/g)].length;
if (scopeSecretRefs !== 1) {
  errors.push('the team scope must be read from the VERCEL_ORG_ID repository secret exactly once');
}
if (/toms-projects-[a-z0-9]+/.test(workflow)) {
  errors.push('workflow must not hardcode a Vercel team scope');
}

// The Vercel CLI resolves the app directory as join(repoRoot, project.rootDirectory),
// where repoRoot is the linked directory. A step that runs the CLI from inside
// the app path therefore resolves <app path>/<rootDirectory>, which does not
// exist, and the build dies with `spawn sh ENOENT`. The CLI must run at the
// repository root and let the project's rootDirectory select the app.
if (/working-directory:\s*\$\{\{\s*steps\.facts\.outputs\.app_path\s*\}\}/.test(workflow)) {
  errors.push('the Vercel CLI must run at the repository root, not inside the app path: the project rootDirectory is applied to the linked directory');
}
if (/mission-control\.sindustries\.co\.nz|tasks\.sindustries\.co\.nz|sindustries-mission-control|sindustries-tasks/.test(workflow)) {
  errors.push('workflow must not duplicate project names or production hostnames from the matrices');
}
for (const line of workflow.split('\n')) {
  if (!/^\s*vercel (link|pull|build|deploy|promote)\b/.test(line)) continue;
  if (!line.includes('--scope') || !line.includes('--token')) {
    errors.push(`Vercel mutation/read is not explicitly scoped and authenticated: ${line.trim()}`);
  }
  if (line.includes('--token "***"')) errors.push('workflow contains a literal redacted token');
}

if (errors.length) {
  for (const error of errors) process.stderr.write(`production-vercel-deploy contract: ${error}\n`);
  process.exit(1);
}
process.stdout.write('production-vercel-deploy contract check passed\n');
