#!/usr/bin/env node
// Builds the container image and checks it (docs/plan.md T6.3): it serves MCP over HTTP, runs as a
// non-root user, has no npm, yarn or compiler and no dev dependencies (TypeScript, ESLint, Vitest),
// holds only the compiled server, has no credential-like variable in its environment, and stops
// promptly on `docker stop`. Needs Docker; no network
// beyond the image build. Exit 1 on any failure. Behind a TLS-intercepting proxy, set
// CONTAINER_BUILD_CA to its CA bundle, and CONTAINER_BUILD_NETWORK=host if only the host's network
// reaches the npm registry.
import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';

// Own tag per run, and a host port Docker picks, so runs don't collide.
const TAG = `genome-nexus-mcp:check-${process.pid}`;
const failures = [];

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const check = (ok, what) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${what}`);
  if (!ok) failures.push(what);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const network = process.env.CONTAINER_BUILD_NETWORK;
const ca = process.env.CONTAINER_BUILD_CA;
docker('build', '-q', ...(network ? ['--network', network] : []), ...(ca ? ['--secret', `id=ca,src=${ca}`] : []), '-t', TAG, '.');
let id;
try {
  id = docker('run', '-d', '-p', '127.0.0.1::3000', TAG);
  const PORT = docker('port', id, '3000/tcp').split('\n')[0]?.split(':').at(-1);
  let logs = '';
  for (let i = 0; i < 50 && !logs.includes('listening'); i++) {
    await sleep(200);
    logs = docker('logs', id);
  }
  let first = null;
  try {
    first = JSON.parse(logs.split('\n')[0] ?? '');
  } catch {
    // reported below
  }
  check(first?.status === 'listening on 0.0.0.0:3000', 'logs a JSON line saying it listens on 0.0.0.0:3000');

  const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'container-check', version: '0' } },
    }),
  });
  const body = await res.json().catch(() => null);
  check(res.status === 200 && body?.result?.serverInfo?.name === 'genome-nexus-mcp', 'answers initialize at /mcp');
  const refused = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
  check(refused.status === 403, 'refuses a disallowed Origin (H3)');

  check(docker('exec', id, 'id', '-u') !== '0', 'runs as a non-root user');
  // On the PATH, and npm or corepack left in Node's global modules without a link on the PATH.
  const tools = docker('exec', id, 'sh', '-c', 'for t in npm npx corepack yarn gcc cc make python3; do command -v $t; done; ls -A /usr/local/lib/node_modules 2>/dev/null; true');
  check(tools === '', `has no npm, npx, corepack, yarn or compiler${tools ? ` (found ${tools.replace(/\n/g, ', ')})` : ''}`);
  const dev = docker('exec', id, 'node', '-e', "const fs = require('fs'); const p = require('/app/package.json'); console.log(Object.keys(p.devDependencies ?? {}).filter((d) => fs.existsSync('/app/node_modules/' + d)).join(', '))");
  check(dev === '', `has no dev dependencies such as TypeScript${dev ? ` (found ${dev})` : ''}`);
  const files = docker('exec', id, 'ls', '-A', '/app').split('\n').sort().join(' ');
  check(files === 'dist node_modules package.json', `holds only the compiled server (/app: ${files})`);
  const names = JSON.parse(docker('inspect', '--format', '{{json .Config.Env}}', id)).map((e) => e.split('=')[0]);
  const secretish = names.filter((n) => /TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i.test(n));
  check(secretish.length === 0, `has no credentials in its environment${secretish.length ? ` (${secretish.join(', ')})` : ''}`);

  // An idle connection, as a load balancer or a preconnecting client leaves, must not hold up the stop.
  const idle = connect(Number(PORT), '127.0.0.1');
  idle.on('error', () => {});
  await new Promise((resolve) => idle.once('connect', resolve));
  const started = Date.now();
  docker('stop', '-t', '10', id);
  idle.destroy();
  const seconds = (Date.now() - started) / 1000;
  check(seconds < 5, `stops on docker stop within 5 s, with a connection left open (took ${seconds.toFixed(1)} s)`);
  check(docker('logs', id).includes('"status":"stopping on SIGTERM"'), 'logs that it stops on SIGTERM');
  check(docker('inspect', '--format', '{{.State.ExitCode}}', id) === '0', 'exits 0');
} finally {
  for (const args of [...(id ? [['rm', '-f', id]] : []), ['rmi', TAG]]) {
    try {
      execFileSync('docker', args, { stdio: 'ignore' });
    } catch {
      // already gone
    }
  }
}

if (failures.length > 0) {
  console.error(`container check: ${failures.length} failed`);
  process.exit(1);
}
console.log('container check: all passed');
