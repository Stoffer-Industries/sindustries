#!/usr/bin/env node
// assert-vercel-deployment-ready.mjs — the candidate readiness gate.
//
// The production frontend deploy used to "smoke" the candidate with an
// anonymous `curl` of the candidate URL. That proves nothing: both
// production Vercel projects carry `ssoProtection: all_except_custom_domains`,
// so an anonymous request to a candidate's `*.vercel.app` URL is answered
// with a 302 to Vercel's login page. The login page answers HTTP 200, so
// the smoke passed for every candidate, including a broken one.
//
// This gate asks Vercel — with the deploy token, over the API — whether
// the candidate deployment is READY, and (optionally) whether the
// deployment actually carries the build output that was verified on disk.
// It cannot be fooled by a protection page, because it never reads the
// candidate over HTTP.
//
// Pure Node 22, no deps.
//
// Usage:
//   node tests/cloud/scripts/assert-vercel-deployment-ready.mjs \
//     --url <candidate-url> --token <vercel-token> --scope <team-slug> \
//     [--bundle-dir .vercel/output/static]

import { execFile } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function args(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--url') result.url = argv[++index];
    else if (arg === '--token') result.token = argv[++index];
    else if (arg === '--scope') result.scope = argv[++index];
    else if (arg === '--bundle-dir') result.bundleDir = argv[++index];
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!result.url) throw new Error('--url is required');
  if (!result.token) throw new Error('--token is required');
  return result;
}

const TEXT_BUNDLE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.json', '.map']);

function bundleFiles(bundleDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(bundleDir);
  return files.filter((file) => TEXT_BUNDLE_EXTENSIONS.has(extname(file)));
}

/**
 * Flatten the Vercel deployment file tree into a set of paths.
 *
 * @param {Array} nodes
 * @param {string} prefix
 * @param {Set<string>} into
 */
function flattenFiles(nodes, prefix = '', into = new Set()) {
  for (const node of nodes ?? []) {
    const path = prefix ? `${prefix}/${node.name}` : node.name;
    if (node.type === 'directory') flattenFiles(node.children, path, into);
    else into.add(path);
  }
  return into;
}

/**
 * Assert that the candidate deployment is ready to be promoted, and that
 * it carries the build output that was verified on disk.
 *
 * @param {{
 *   url: string,
 *   token: string,
 *   scope?: string,
 *   bundleDir?: string,
 *   inspectImpl?: (url: string, options: object) => Promise<object>,
 *   fetchImpl?: typeof fetch
 * }} input
 */
export async function assertDeploymentReady({
  url,
  token,
  scope,
  bundleDir,
  inspectImpl,
  fetchImpl = fetch
}) {
  const inspect = inspectImpl ?? (async (candidateUrl) => {
    const command = [
      'vercel', 'inspect', candidateUrl, '--format=json', `--token=${token}`
    ];
    if (scope) command.push(`--scope=${scope}`);
    const { stdout } = await exec(command[0], command.slice(1), { maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout);
  });

  let deployment;
  try {
    deployment = await inspect(url);
  } catch (error) {
    throw new Error(`could not read the candidate deployment ${url}: ${error.message}`);
  }
  if (!deployment || !deployment.id) {
    throw new Error(`the candidate deployment ${url} does not exist`);
  }
  if (deployment.readyState !== 'READY') {
    throw new Error(
      `the candidate deployment ${url} is ${deployment.readyState ?? 'unknown'}, not READY`
    );
  }
  if (deployment.target && deployment.target !== 'production') {
    throw new Error(`the candidate deployment ${url} targets ${deployment.target}, not production`);
  }

  const evidence = {
    url,
    deploymentId: deployment.id,
    readyState: deployment.readyState,
    target: deployment.target ?? null
  };

  if (!bundleDir) return evidence;

  // The deployment must carry the files that were verified on disk. The
  // upload is what actually serves the visitor, so this is the point
  // where "the build we checked" and "the build that is live" are proven
  // to be the same bytes.
  const root = resolve(bundleDir);
  const deployed = new Set();
  const filesResponse = await fetchImpl(
    `https://api.vercel.com/v6/deployments/${deployment.id}/files`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!filesResponse.ok) {
    throw new Error(`could not list the files of deployment ${deployment.id}: ${filesResponse.status}`);
  }
  flattenFiles(await filesResponse.json(), '', deployed);

  const expected = bundleFiles(root);
  const missing = [];
  for (const file of expected) {
    const suffix = `.vercel/output/static/${relative(root, file).split('\\').join('/')}`;
    const carried = [...deployed].some((path) => path.endsWith(suffix));
    if (!carried) missing.push(relative(root, file));
  }
  if (missing.length > 0) {
    throw new Error(
      `the candidate deployment does not carry ${missing.length} verified build file(s): ${missing.join(', ')}`
    );
  }
  return { ...evidence, verifiedFiles: expected.length };
}

async function main() {
  try {
    const evidence = await assertDeploymentReady(args(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(evidence)}\n`);
  } catch (error) {
    process.stderr.write(`assert-vercel-deployment-ready: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
