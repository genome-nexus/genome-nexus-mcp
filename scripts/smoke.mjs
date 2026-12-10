// CI smoke test with the MCP Inspector CLI (docs/process.md §5), on the built server (npm run build):
// 1. tools/list --strict: the Inspector exits non-zero on an error-severity schema portability problem.
// 2. tools/call annotate_variant on recorded fixtures, served from test/fixtures/upstream by a local
//    HTTP server that the server under test uses as its base URLs. No request leaves the machine.
// The Inspector command comes from INSPECTOR, by default a pinned npx run (scripts/smoke.mjs --help).
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES = join(ROOT, 'test/fixtures/upstream');
const INSPECTOR = (process.env.INSPECTOR ?? 'npx --yes @modelcontextprotocol/inspector@2.18.0').split(' ');
const SERVER = ['node', join(ROOT, 'dist/index.js')];

if (process.argv.includes('--help')) {
  console.log('Usage: node scripts/smoke.mjs  (after npm run build; INSPECTOR overrides the Inspector command)');
  process.exit(0);
}

/** Recorded responses, keyed by method, host, path and query, and request body. */
function loadFixtures() {
  const byKey = new Map();
  for (const host of readdirSync(FIXTURES)) {
    for (const file of readdirSync(join(FIXTURES, host))) {
      if (!file.endsWith('.json')) continue;
      const { request, response } = JSON.parse(readFileSync(join(FIXTURES, host, file), 'utf8'));
      const url = new URL(request.url);
      byKey.set(`${request.method} ${url.host}${url.pathname}${url.search}\n${request.body ?? ''}`, response);
    }
  }
  return byKey;
}

/** Serves fixtures at http://127.0.0.1:<port>/<recorded host>/<path>; anything unrecorded is a 599. */
async function serveFixtures() {
  const fixtures = loadFixtures();
  const misses = [];
  const hits = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const key = `${req.method} ${req.url.slice(1)}\n${body}`;
      const fixture = fixtures.get(key);
      if (fixture === undefined) {
        misses.push(`${req.method} ${req.url}`);
        res.writeHead(599).end();
        return;
      }
      hits.push(`${req.method} ${req.url}`);
      const headers = {};
      if (fixture.contentType) headers['content-type'] = fixture.contentType;
      if (fixture.retryAfter) headers['retry-after'] = fixture.retryAfter;
      res.writeHead(fixture.status, headers).end(fixture.body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, hits, misses, close: () => server.close() };
}

/** Runs the Inspector CLI; resolves with its exit code and output. */
function inspector(args) {
  return new Promise((resolve, reject) => {
    const [command, ...prefix] = INSPECTOR;
    const child = spawn(command, [...prefix, '--cli', ...args, ...SERVER], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function fail(message, run) {
  console.error(`smoke: ${message}`);
  if (run) console.error(`exit ${run.code}\n--- stdout\n${run.stdout}\n--- stderr\n${run.stderr}`);
  process.exit(1);
}

const list = await inspector(['--strict', '--method', 'tools/list']);
if (list.code !== 0) fail('tools/list --strict failed', list);
const names = JSON.parse(list.stdout).tools.map((t) => t.name);
console.log(`smoke: tools/list --strict passed (${names.join(', ')})`);

const upstream = await serveFixtures();
try {
  const call = await inspector([
    '--method', 'tools/call',
    '--tool-name', 'annotate_variant',
    '--tool-arg', 'variant=7:g.140453136A>T', 'genome_build=GRCh37',
    '-e', `GENOME_NEXUS_BASE_URL_GRCH37=${upstream.base}/www.genomenexus.org`,
    '-e', `GENOME_NEXUS_BASE_URL_GRCH38=${upstream.base}/grch38.genomenexus.org`,
  ]);
  if (upstream.misses.length > 0) fail(`no fixture for: ${upstream.misses.join(', ')}`, call);
  if (call.code !== 0) fail('tools/call failed', call);
  // The answer must have come from the fixtures, not from anywhere else the server could reach.
  if (upstream.hits.length === 0) fail('the server never asked the fixture server', call);
  const change = JSON.parse(call.stdout).structuredContent?.transcript?.protein_change;
  if (change !== 'p.V600E') fail(`tools/call returned protein change ${JSON.stringify(change)}, expected "p.V600E"`, call);
  console.log('smoke: tools/call annotate_variant on fixtures passed (BRAF p.V600E)');
} finally {
  upstream.close();
}
