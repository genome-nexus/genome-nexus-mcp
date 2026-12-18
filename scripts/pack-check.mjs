// Release check for spec R1 (T5.3), on the built server (npm run build). Checks the package as npm would publish it:
// 1. `npm pack`: the tarball holds only dist/, package.json, README.md and LICENSE; its name and version are
//    package.json's, and it isn't marked private, which would stop `npm publish`.
// 2. The tarball installs into an empty project with production dependencies only, as `npx` installs it.
// 3. `npx --no @genome-nexus/mcp` there starts the server over stdio, reports the package's name and version,
//    and serves the same instructions, tools and resources as the build in this checkout. No tool is called, so
//    nothing goes upstream.
// Installing fetches the dependencies from the npm registry.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const ALLOWED = new Set(['package.json', 'README.md', 'LICENSE']);
const REQUIRED = ['package.json', 'README.md', 'LICENSE', 'dist/index.js'];

if (process.argv.includes('--help')) {
  console.log('Usage: node scripts/pack-check.mjs  (after npm run build; needs the npm registry)');
  process.exit(0);
}

const failures = [];
function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
}

function npm(args, cwd) {
  return execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

/** Name, version, instructions, tools and resources the server reports, started with the given command. */
async function serve(command, args, cwd) {
  // The child gets the environment without npm's own run-script variables, as a user's MCP client would start it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('npm_')));
  const client = new Client({ name: 'pack-check', version: '0' });
  await client.connect(new StdioClientTransport({ command, args, cwd, env, stderr: 'inherit' }));
  try {
    const info = client.getServerVersion();
    const { tools } = await client.listTools();
    const { resources } = await client.listResources();
    return { name: info?.name, version: info?.version, instructions: client.getInstructions(), tools, resources };
  } finally {
    await client.close();
  }
}

const work = mkdtempSync(join(tmpdir(), 'pack-check-'));
try {
  const [packed] = JSON.parse(npm(['pack', '--json', '--pack-destination', work], ROOT));
  const files = packed.files.map((f) => f.path);
  check(packed.name === PKG.name && packed.version === PKG.version, `tarball is ${PKG.name}@${PKG.version} (got ${packed.name}@${packed.version})`);
  const extra = files.filter((f) => !ALLOWED.has(f) && !f.startsWith('dist/'));
  check(extra.length === 0, `tarball holds only dist/, package.json, README.md and LICENSE${extra.length ? ` (also: ${extra.join(', ')})` : ''}`);
  const missing = REQUIRED.filter((f) => !files.includes(f));
  check(missing.length === 0, `tarball holds ${REQUIRED.join(', ')}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
  check(PKG.private !== true, 'package.json is not marked private');
  check(PKG.publishConfig?.access === 'public', 'publishConfig.access is public (a scoped package is otherwise published restricted)');

  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'pack-check-app', private: true }));
  npm(['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error', join(work, packed.filename)], app);
  const installed = JSON.parse(readFileSync(join(app, 'node_modules', ...PKG.name.split('/'), 'package.json'), 'utf8'));
  check(installed.version === PKG.version, `installs ${PKG.name}@${PKG.version} from the tarball`);

  const fromPackage = await serve('npx', ['--no', PKG.name], app);
  const fromBuild = await serve(process.execPath, [join(ROOT, 'dist/index.js')], ROOT);
  check(fromPackage.version === PKG.version, `npx --no ${PKG.name} reports version ${PKG.version} (got ${fromPackage.version})`);
  check(fromPackage.name === fromBuild.name, `npx --no ${PKG.name} reports name ${fromBuild.name} (got ${fromPackage.name})`);
  check(typeof fromPackage.instructions === 'string' && fromPackage.instructions === fromBuild.instructions, `npx --no ${PKG.name} serves the build's server instructions`);
  check(fromPackage.resources.length > 0 && isDeepStrictEqual(fromPackage.resources, fromBuild.resources), `npx --no ${PKG.name} lists the build's resources (got ${fromPackage.resources.map((r) => r.uri).join(', ')})`);
  check(fromPackage.tools.length > 0 && isDeepStrictEqual(fromPackage.tools, fromBuild.tools), `npx --no ${PKG.name} lists the build's ${fromBuild.tools.length} tools (got ${fromPackage.tools.map((t) => t.name).join(', ')})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`pack-check: ${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('pack-check: passed');
