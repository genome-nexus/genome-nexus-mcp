#!/usr/bin/env node
// Builds the container image and checks it (docs/plan.md T6.3): it serves MCP over HTTP, runs as a
// non-root user, has no package manager or compiler, holds only the compiled server, carries no
// credentials in its environment, and stops promptly on `docker stop`. Needs Docker; no network
// beyond the image build. Exit 1 on any failure. Behind a TLS-intercepting proxy, set
// CONTAINER_BUILD_CA to its CA bundle, and CONTAINER_BUILD_NETWORK=host if only the host's network
// reaches the npm registry.
import { execFileSync } from 'node:child_process';

const TAG = 'genome-nexus-mcp:check';
const PORT = 3917;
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
const id = docker('run', '-d', '-p', `127.0.0.1:${PORT}:3000`, TAG);
try {
  let logs = '';
  for (let i = 0; i < 50 && !logs.includes('listening'); i++) {
    await sleep(200);
    logs = docker('logs', id);
  }
  check(JSON.parse(logs.split('\n')[0] ?? '{}').status === 'listening on 0.0.0.0:3000', 'logs a JSON line saying it listens on 0.0.0.0:3000');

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
  const tools = docker('exec', id, 'sh', '-c', 'for t in npm npx corepack yarn gcc cc make python3; do command -v $t; done; true');
  check(tools === '', `has no package manager or compiler${tools ? ` (found ${tools.replace(/\n/g, ', ')})` : ''}`);
  const files = docker('exec', id, 'ls', '-A', '/app').split('\n').sort().join(' ');
  check(files === 'dist node_modules package.json', `holds only the compiled server (/app: ${files})`);
  const names = JSON.parse(docker('inspect', '--format', '{{json .Config.Env}}', id)).map((e) => e.split('=')[0]);
  const secretish = names.filter((n) => /TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i.test(n));
  check(secretish.length === 0, `has no credentials in its environment${secretish.length ? ` (${secretish.join(', ')})` : ''}`);

  const started = Date.now();
  docker('stop', '-t', '10', id);
  const seconds = (Date.now() - started) / 1000;
  check(seconds < 5, `stops on docker stop within 5 s (took ${seconds.toFixed(1)} s)`);
  check(docker('logs', id).includes('"status":"stopping on SIGTERM"'), 'logs that it stops on SIGTERM');
  check(docker('inspect', '--format', '{{.State.ExitCode}}', id) === '0', 'exits 0');
} finally {
  execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore' });
}

if (failures.length > 0) {
  console.error(`container check: ${failures.length} failed`);
  process.exit(1);
}
console.log('container check: all passed');
