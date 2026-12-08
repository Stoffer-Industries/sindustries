#!/usr/bin/env node
// verify-live-vercel-bundle.mjs — the production frontend bundle gate.
//
// A Vercel build compiles an EMPTY build-time value into the bundle
// without failing the build. The app then throws at module init and
// renders a blank page with HTTP 200, so a candidate that answers 200
// can still be a blank app. This gate proves the bundle that is about to
// serve production actually carries the production values.
//
// TWO WAYS TO READ A BUNDLE:
//
//   --bundle-dir <dir>  reads a build output directory on disk (the
//                       `.vercel/output/static` tree that
//                       `vercel build --prebuilt` uploads verbatim).
//                       Deterministic, offline, and immune to CDN
//                       state, so it is the gate that runs BEFORE a
//                       deployment is created.
//
//   --url <url>         fetches a live document over HTTP. The live
//                       document is only readable when the deployment is
//                       NOT behind Vercel Authentication: the production
//                       projects carry `ssoProtection: all_except_custom_domains`,
//                       so a candidate's `*.vercel.app` URL answers with a
//                       302 to Vercel's login page and the "bundle" it
//                       appears to serve is that login page. Reading a
//                       candidate this way therefore cannot work, and the
//                       failure is reported as such instead of as a
//                       missing production value.
//
// Pure Node 22, no deps.
//
// Usage:
//   node tests/cloud/scripts/verify-live-vercel-bundle.mjs --surface <id> --bundle-dir <dir>
//   node tests/cloud/scripts/verify-live-vercel-bundle.mjs --surface <id> --url <url>

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function args(argv) {
  const result = { repoRoot: DEFAULT_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--surface') result.surface = argv[++index];
    else if (arg === '--url') result.url = argv[++index];
    else if (arg === '--bundle-dir') result.bundleDir = argv[++index];
    else if (arg === '--repo-root') result.repoRoot = resolve(argv[++index]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!result.surface) throw new Error('--surface is required');
  if (result.url && result.bundleDir) throw new Error('--url and --bundle-dir are mutually exclusive');
  if (!result.url && !result.bundleDir) throw new Error('one of --url or --bundle-dir is required');
  return result;
}

/**
 * The production values a bundle for this surface must carry, and the
 * staging values it must not.
 *
 * @param {string} surface
 * @param {string} repoRoot
 */
export function bundleContract(surface, repoRoot = DEFAULT_ROOT) {
  const hostMatrix = JSON.parse(readFileSync(resolve(repoRoot, 'infra/cloud/hostname-matrix.json'), 'utf8'));
  const envMatrix = JSON.parse(readFileSync(resolve(repoRoot, 'infra/cloud/vercel-env-matrix.json'), 'utf8'));
  const hostSurface = hostMatrix.surfaces.find((entry) => entry.id === surface && entry.kind === 'frontend');
  if (!hostSurface) throw new Error(`unknown frontend surface "${surface}"`);
  const project = envMatrix.vercelProjects.find((entry) => entry.vercelProjectId === hostSurface.vercelProject);
  const environment = project?.environments?.production;
  if (!environment || environment.servesEnvironment !== 'production') {
    throw new Error(`no production Vercel contract exists for "${surface}"`);
  }
  const expected = Object.values(environment.env ?? {});
  const stagingNeedles = hostMatrix.surfaces
    .flatMap((entry) => [entry.staging, entry.staging ? `https://${entry.staging}` : null])
    .filter(Boolean);
  return {
    surface,
    expected,
    stagingNeedles,
    customDomain: environment.customDomain,
    baseUrl: `https://${environment.customDomain}/`
  };
}

/**
 * The bundle files a build output directory carries.
 *
 * Every script and stylesheet in the tree is read, not only the ones the
 * entry HTML names: a value that only a lazily loaded chunk carries is
 * still a value the production bundle ships, and a value in a chunk the
 * entry HTML does not name is still a staging leak.
 *
 * @param {string} bundleDir
 */
const TEXT_BUNDLE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.json', '.map']);

function readBundleFiles(bundleDir) {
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

const SCRIPT_SRC = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
const MODULE_PRELOAD = /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;

/**
 * Verify a build output directory on disk.
 *
 * @param {{surface: string, bundleDir: string, repoRoot?: string}} input
 */
export function verifyBuiltBundle({ surface, bundleDir, repoRoot = DEFAULT_ROOT }) {
  const contract = bundleContract(surface, repoRoot);
  const root = resolve(bundleDir);
  const htmlPath = join(root, 'index.html');
  let html;
  try {
    html = readFileSync(htmlPath, 'utf8');
  } catch {
    throw new Error(`no index.html in the build output at ${root}`);
  }

  // Every asset the entry HTML names must exist in the output: a
  // reference to a file that was not uploaded is a blank app that answers
  // HTTP 200.
  const referenced = [...html.matchAll(SCRIPT_SRC), ...html.matchAll(MODULE_PRELOAD)]
    .map((match) => match[1])
    .filter((value) => value && !/^https?:/i.test(value));
  for (const reference of referenced) {
    const asset = join(root, reference.replace(/^\/+/, ''));
    try {
      statSync(asset);
    } catch {
      throw new Error(`the built HTML references ${reference}, which is not in the build output`);
    }
  }

  const files = readBundleFiles(root);
  const bodies = files.map((file) => readFileSync(file, 'utf8'));
  const bundle = bodies.join('\n');
  for (const value of contract.expected) {
    if (!bundle.includes(value)) throw new Error(`built bundle is missing expected production value ${value}`);
  }
  for (const needle of contract.stagingNeedles) {
    if (bundle.includes(needle)) throw new Error(`built bundle leaks staging value ${needle}`);
  }
  return {
    surface,
    mode: 'bundle-dir',
    bundleDir: root,
    files: files.length,
    assets: referenced.length,
    expectedValues: contract.expected.length
  };
}

/**
 * Verify a live bundle over HTTP.
 *
 * @param {{surface: string, url?: string, repoRoot?: string, fetchImpl?: typeof fetch}} input
 */
export async function verifyLiveBundle({ surface, url, repoRoot = DEFAULT_ROOT, fetchImpl = fetch }) {
  const contract = bundleContract(surface, repoRoot);
  const baseUrl = new URL(url ?? contract.baseUrl);
  const htmlResponse = await fetchImpl(baseUrl, { redirect: 'follow' });
  if (!htmlResponse.ok) throw new Error(`GET ${baseUrl} returned ${htmlResponse.status}`);

  // A deployment behind Vercel Authentication answers with a redirect to
  // Vercel's login page. The document that comes back is that login page,
  // not the app: its script tags name Vercel's own chunks, so the bundle
  // this gate would assemble is Vercel's login page and the production
  // values are "missing" from it. Say that plainly instead of blaming the
  // build.
  const finalUrl = new URL(htmlResponse.url || baseUrl.href);
  if (finalUrl.origin !== baseUrl.origin) {
    throw new Error(
      `the deployment redirected to ${finalUrl.origin}, so its bundle cannot be read anonymously: `
      + 'it is behind Vercel Authentication. Verify the prebuilt bundle instead.'
    );
  }

  const html = await htmlResponse.text();
  const assets = [...html.matchAll(SCRIPT_SRC)].map((match) => new URL(match[1], finalUrl));
  if (assets.length === 0) throw new Error('live HTML contains no script assets');
  const bodies = [];
  for (const asset of assets) {
    const response = await fetchImpl(asset, { redirect: 'follow' });
    if (!response.ok) throw new Error(`GET ${asset} returned ${response.status}`);
    bodies.push(await response.text());
  }
  const bundle = bodies.join('\n');
  for (const value of contract.expected) {
    if (!bundle.includes(value)) throw new Error(`live bundle is missing expected production value ${value}`);
  }
  for (const needle of contract.stagingNeedles) {
    if (bundle.includes(needle)) throw new Error(`live production bundle leaks staging value ${needle}`);
  }
  return {
    surface,
    mode: 'url',
    url: finalUrl.href,
    assets: assets.length,
    expectedValues: contract.expected.length
  };
}

async function main() {
  try {
    const options = args(process.argv.slice(2));
    const evidence = options.bundleDir
      ? verifyBuiltBundle(options)
      : await verifyLiveBundle(options);
    process.stdout.write(`${JSON.stringify(evidence)}\n`);
  } catch (error) {
    process.stderr.write(`verify-live-vercel-bundle: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
