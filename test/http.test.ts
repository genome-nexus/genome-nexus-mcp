// The streamable HTTP transport (H1, H3, H5) through a real MCP client over a local socket, on
// recorded upstream responses.
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer, request, type Server } from 'node:http';
import { connect as tcpConnect, type AddressInfo, type Socket as NetSocket } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GenomeNexusClient, type FetchLike } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { httpHandler, MAX_BODY_BYTES, outcome, serveHttp } from '../src/http.js';
import type { HttpConfig } from '../src/httpconfig.js';
import { start } from '../src/main.js';
import { failure } from '../src/server.js';
import { replayFetch } from './support/replay.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

/** fetch over node:http: the global fetch is blocked in tests (test/support/setup.ts). */
function localFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const req = request(url, { method: init.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const value of [v ?? []].flat()) out.append(k, value);
        resolve(new Response(chunks.length > 0 ? Buffer.concat(chunks) : null, { status: res.statusCode ?? 500, headers: out }));
      });
    });
    req.on('error', reject);
    if (typeof init.body === 'string') req.write(init.body);
    req.end();
  });
}

const noUpstream: FetchLike = () => Promise.reject(new Error('upstream was called'));

/** serveHttp's signals from a stand-in, so a test never listens on the process's own. */
const quiet = () => ({ signals: new EventEmitter(), exit: () => expect.fail('must not exit') });

async function serve(http: Partial<HttpConfig> = {}, env: Record<string, string> = {}, fetch: FetchLike = replayFetch()) {
  const config = loadConfig(env);
  const client = new GenomeNexusClient(config, { fetch, retryDelayMs: 0 });
  const lines: string[] = [];
  // The handler needs the port, which is known only once listening.
  const route: { handler?: ReturnType<typeof httpHandler> } = {};
  const server = createHttpServer((req, res) => void route.handler?.(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  route.handler = httpHandler(config, client, { host: '127.0.0.1', port, allowedOrigins: [], allowedHosts: [`127.0.0.1:${port}`], ...http }, (l) => lines.push(l));
  return { base: `http://127.0.0.1:${port}`, lines, logged: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

async function connect(url: string) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { fetch: localFetch }));
  return client;
}

async function call(url: string, args: Record<string, unknown>, name = 'annotate_variant') {
  return (await (await connect(url)).callTool({ name, arguments: args })) as CallToolResult;
}

const post = (url: string, body: string, headers: Record<string, string> = {}) =>
  localFetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } });

const initialize = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
});

describe('MCP at /mcp (H1)', () => {
  it('serves the tools, statelessly', async () => {
    const { base } = await serve({}, {}, noUpstream);
    const client = await connect(`${base}/mcp`);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('annotate_variant');
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });

  it('takes ?build= as the default build only', async () => {
    const { base } = await serve();
    const grch37 = (await call(`${base}/mcp`, { variant: 'BRAF V600E' })).structuredContent as { provenance: Record<string, unknown> };
    expect(grch37.provenance).toMatchObject({ build: 'GRCh37', build_defaulted: true });
    const grch38 = (await call(`${base}/mcp?build=grch38`, { variant: 'BRAF V600E' })).structuredContent as { provenance: Record<string, unknown> };
    expect(grch38.provenance).toMatchObject({ build: 'GRCh38', build_defaulted: true });
  });

  it('does not let ?build= stand in for genome_build on coordinate input (B2)', async () => {
    const { base } = await serve({}, {}, noUpstream);
    const result = await call(`${base}/mcp?build=GRCh38`, { variant: '7:g.140453136A>T' });
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/^INVALID_INPUT: genome_build is required/) });
  });

  it('refuses a ?build= that GENOME_NEXUS_DEFAULT_BUILD would refuse, or one turned off', async () => {
    const { base } = await serve({}, { GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' }, noUpstream);
    for (const [query, message] of [
      ['?build=hg19', 'Invalid build: expected one of GRCh37, GRCh38.'],
      ['?build=GRCh37&build=GRCh38', 'Invalid build: give it once.'],
      ['?build=GRCh38', 'Invalid build: expected an enabled build (GRCh38 is turned off on this server).'],
    ] as const) {
      const res = await post(`${base}/mcp${query}`, initialize);
      expect(res.status, query).toBe(400);
      expect(((await res.json()) as { error: { message: string } }).error.message).toBe(message);
    }
    expect((await post(`${base}/mcp?build=`, initialize)).status).toBe(200);
  });

  it('answers other paths, methods, bodies that are too large and bodies that are not JSON with an error', async () => {
    const { base } = await serve({}, {}, noUpstream);
    expect((await post(`${base}/other`, initialize)).status).toBe(404);
    const get = await localFetch(`${base}/mcp`, { headers: { accept: 'text/event-stream' } });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
    expect((await post(`${base}/mcp`, `"${'x'.repeat(MAX_BODY_BYTES)}"`)).status).toBe(413);
    const bad = await post(`${base}/mcp`, '{');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});

describe('Origin and Host checks (H3)', () => {
  it('refuses an Origin that is present and not allowed, and allows a missing or allowed one', async () => {
    const { base } = await serve({ allowedOrigins: ['https://app.example.org'] }, {}, noUpstream);
    expect((await post(`${base}/mcp`, initialize, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(`${base}/mcp`, initialize, { origin: 'null' })).status).toBe(403);
    expect((await post(`${base}/mcp`, initialize, { origin: 'https://app.example.org' })).status).toBe(200);
    expect((await post(`${base}/mcp`, initialize)).status).toBe(200);
    // Checked before anything else, on every path.
    expect((await post(`${base}/other`, initialize, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('refuses a Host not allowed when Host is checked (DNS rebinding), and accepts any when it is not', async () => {
    const checked = await serve({}, {}, noUpstream);
    const res = await post(`${checked.base}/mcp`, initialize, { host: 'evil.example' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe('Forbidden: this Host is not allowed.');
    const open = await serve({ host: '0.0.0.0', allowedHosts: null }, {}, noUpstream);
    expect((await post(`${open.base}/mcp`, initialize, { host: 'evil.example' })).status).toBe(200);
  });
});

describe('JSON logs (H5)', () => {
  it('logs each tool call with tool, build, latency and status only, and never the variant (X5)', async () => {
    const { base, lines, logged } = await serve();
    await call(`${base}/mcp`, { variant: 'BRAF V600E' });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    const [line] = logged();
    expect(Object.keys(line ?? {})).toEqual(['tool', 'build', 'latency_ms', 'status']);
    expect(line).toMatchObject({ tool: 'annotate_variant', build: 'GRCh37', status: 'ok' });
    expect(line?.['latency_ms']).toEqual(expect.any(Number));
    expect(lines.join('\n')).not.toMatch(/BRAF|V600E/);
  });

  it("logs an error call's E4 code and build, and a made-up tool name as unknown", async () => {
    const { base, lines, logged } = await serve({}, {}, noUpstream);
    await call(`${base}/mcp`, { variant: '7:g.140453136A>T' });
    // An unknown tool is a JSON-RPC error (-32602), not a tool result.
    await expect(call(`${base}/mcp`, { variant: 'x' }, 'rs113488022')).rejects.toMatchObject({ code: -32602 });
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(logged()[0]).toMatchObject({ tool: 'annotate_variant', build: null, status: 'INVALID_INPUT' });
    expect(logged()[1]).toMatchObject({ tool: 'unknown', build: null, status: 'rpc error -32602' });
    expect(lines.join('\n')).not.toMatch(/140453136|rs113488022/);
  });

  it("logs a batch call's row errors as a count after ok, and plain ok with none (H5, A11)", async () => {
    // A fake upstream that annotates every item it is sent; 'x' and 'y' fail before going upstream (I1).
    const annotating: FetchLike = (url, init) => {
      const body = new URL(url).pathname === '/version' ? {} : (JSON.parse(String(init.body)) as string[]).map((v) => ({ originalVariantQuery: v, variant: v, hgvsg: v, successfully_annotated: true, annotation_summary: {} }));
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
    };
    const { base, lines, logged } = await serve({}, {}, annotating);
    for (const variants of [['7:g.140453136A>T'], ['x', '7:g.140453136A>T'], ['x', 'y', '7:g.140453136A>T'], ['x', 'y']]) {
      const r = await call(`${base}/mcp`, { variants, genome_build: 'GRCh37' }, 'annotate_variants_batch');
      expect(r.isError).not.toBe(true);
    }
    await vi.waitFor(() => expect(lines).toHaveLength(4));
    expect(logged().map((l) => [l['tool'], l['build'], l['status']])).toEqual([
      ['annotate_variants_batch', 'GRCh37', 'ok'],
      ['annotate_variants_batch', 'GRCh37', 'ok (1 row error)'],
      ['annotate_variants_batch', 'GRCh37', 'ok (2 row errors)'],
      ['annotate_variants_batch', 'GRCh37', 'ok (2 row errors)'],
    ]);
    expect(lines.join('\n')).not.toMatch(/140453136/);
  });

  it("logs a batch call with a reused id as plain ok, since which answer is the batch's isn't known (H5)", async () => {
    const { base, lines, logged } = await serve({}, {}, noUpstream);
    // Both rows fail before going upstream (I1), so each batch has 2 row errors.
    const batchOf = { jsonrpc: '2.0', id: 'r', method: 'tools/call', params: { name: 'annotate_variants_batch', arguments: { variants: ['x', 'y'], genome_build: 'GRCh37' } } };
    await post(`${base}/mcp`, JSON.stringify([batchOf, batchOf]));
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(logged().map((l) => [l['tool'], l['build'], l['status']])).toEqual([
      ['unknown', 'GRCh37', 'ok'],
      ['unknown', 'GRCh37', 'ok'],
    ]);
  });

  it('answers and logs a tools/call whose arguments are not an object as a JSON-RPC -32602 error', async () => {
    const { base, lines, logged } = await serve({}, {}, noUpstream);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'annotate_variant', arguments: '7:g.140453136A>T' } });
    const res = await post(`${base}/mcp`, body);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { error?: { code?: unknown } }).error?.code).toBe(-32602);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(logged()[0]).toEqual({ tool: 'annotate_variant', build: null, latency_ms: expect.any(Number), status: 'rpc error -32602' });
    expect(lines.join('\n')).not.toMatch(/140453136/);
  });

  it("logs a refused request with its HTTP status, and nothing for a request without a tool call or a client's stream probe", async () => {
    const { base, lines, logged } = await serve({}, {}, noUpstream);
    await post(`${base}/mcp`, initialize);
    await localFetch(`${base}/mcp`, { headers: { accept: 'text/event-stream' } });
    await post(`${base}/mcp`, initialize, { origin: 'https://evil.example' });
    await post(`${base}/other`, initialize);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(logged()).toMatchObject([
      { tool: null, build: null, status: 'http 403' },
      { tool: null, build: null, status: 'http 404' },
    ]);
  });

  it('logs each call of a batch, a reused id with its tool unknown, and a refused call with its HTTP status', async () => {
    const { base, lines, logged } = await serve({}, {}, noUpstream);
    const callOf = (variant: string) => ({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'annotate_variant', arguments: { variant } } });
    // A reused id: answers can come back in any order, so the tool is logged as unknown.
    await post(`${base}/mcp`, JSON.stringify([callOf('7:g.140453136A>T'), { ...callOf('x'), params: { name: 'nope', arguments: {} } }]));
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(logged().map((l) => l['tool'])).toEqual(['unknown', 'unknown']);
    expect(logged().map((l) => l['status']).sort()).toEqual(['INVALID_INPUT', 'rpc error -32602']);
    const refused = await post(`${base}/mcp`, JSON.stringify(callOf('x')), { accept: 'text/plain' });
    expect(refused.status).toBe(406);
    await vi.waitFor(() => expect(lines).toHaveLength(3));
    expect(logged()[2]).toEqual({ tool: 'annotate_variant', build: null, latency_ms: expect.any(Number), status: 'http 406' });
  });

  it('logs a call whose client went away before the answer as no response', async () => {
    const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const { base, lines, logged } = await serve({}, { GENOME_NEXUS_CALL_TIMEOUT_MS: '2000' }, hang);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'annotate_variant', arguments: { variant: 'BRAF V600E' } } });
    const req = request(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
    req.on('error', () => {});
    req.end(body);
    await new Promise((resolve) => setTimeout(resolve, 100));
    req.destroy();
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(logged()[0]).toMatchObject({ tool: 'annotate_variant', build: null, status: 'no response' });
  });

  it("reads the build and status from a result's provenance or from E4's error text", () => {
    const result = (r: Record<string, unknown>) => ({ jsonrpc: '2.0' as const, id: 1, result: r });
    expect(outcome(result({ structuredContent: { provenance: { build: 'GRCh38' } }, content: [] }))).toEqual({ build: 'GRCh38', status: 'ok' });
    const text = 'REF_MISMATCH: Reference allele does not match.\nBuild: GRCh37 (as given).';
    expect(outcome(result({ isError: true, content: [{ type: 'text', text }] }))).toEqual({ build: 'GRCh37', status: 'REF_MISMATCH' });
    expect(outcome(result({ structuredContent: { provenance: { build: 'hg19' } } }))).toEqual({ build: null, status: 'ok' });
    expect(outcome({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Tool x not found' } })).toEqual({ build: null, status: 'rpc error -32602' });
    // Only E4's codes are read from the text.
    expect(outcome(result({ isError: true, content: [{ type: 'text', text: 'BRAF_VALINE: x' }] }))).toEqual({ build: null, status: 'error' });
    // Row errors are counted for the batch tool only, and only rows whose status is error.
    const rows = { structuredContent: { provenance: { build: 'GRCh37' }, rows: [{ status: 'error' }, { status: 'annotated' }, { status: 'error' }, { status: 'needs_disambiguation' }] } };
    expect(outcome(result(rows), 'annotate_variants_batch')).toEqual({ build: 'GRCh37', status: 'ok (2 row errors)' });
    expect(outcome(result(rows), 'annotate_variant')).toEqual({ build: 'GRCh37', status: 'ok' });
    expect(outcome(result({ structuredContent: { provenance: { build: 'GRCh37' }, rows: 'x' } }), 'annotate_variants_batch')).toEqual({ build: 'GRCh37', status: 'ok' });
  });

  it('serveHttp says where it listens, and logs an unexpected error by its type only, as JSON', async () => {
    const config = loadConfig({});
    const lines: string[] = [];
    const server = await serveHttp(config, new GenomeNexusClient(config, { fetch: noUpstream }), { host: '127.0.0.1', port: 0, allowedOrigins: [], allowedHosts: null }, (l) => lines.push(l), quiet());
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    expect(JSON.parse(lines[0] ?? '')).toEqual({ tool: null, build: null, latency_ms: null, status: `listening on 127.0.0.1:${port}` });
    failure(new TypeError('secret 7:g.140453136A>T'));
    expect(JSON.parse(lines[1] ?? '')).toEqual({ tool: null, build: null, latency_ms: null, status: 'unexpected TypeError' });
  });
});

describe('serveHttp', () => {
  it('turns on the Host check when the address it listens on is loopback, whatever name it was given (H3)', async () => {
    const config = loadConfig({});
    const server = await serveHttp(config, new GenomeNexusClient(config, { fetch: noUpstream }), { host: 'localhost', port: 0, allowedOrigins: [], allowedHosts: null }, () => {}, quiet());
    servers.push(server);
    const { address, port } = server.address() as AddressInfo;
    const url = `http://${address.includes(':') ? `[${address}]` : address}:${port}/mcp`;
    expect((await post(url, initialize, { host: 'evil.example' })).status).toBe(403);
    expect((await post(url, initialize, { host: `localhost:${port}` })).status).toBe(200);
  });
});

describe('stopping', () => {
  it('stops taking requests on SIGTERM, lets one in flight finish, then exits 0', async () => {
    const config = loadConfig({ GENOME_NEXUS_CALL_TIMEOUT_MS: '5000' });
    // Upstream answers only once the gate opens.
    let called = false;
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const slow: FetchLike = async () => {
      called = true;
      await gate;
      return new Response('{}', { status: 500 });
    };
    const signals = new EventEmitter();
    const exit = vi.fn();
    const lines: string[] = [];
    const server = await serveHttp(config, new GenomeNexusClient(config, { fetch: slow }), { host: '127.0.0.1', port: 0, allowedOrigins: [], allowedHosts: null }, (l) => lines.push(l), { signals, exit });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'annotate_variant', arguments: { variant: '7:g.140453136A>T', genome_build: 'GRCh37' } } });
    const inFlight = post(`http://127.0.0.1:${port}/mcp`, body);
    await vi.waitFor(() => expect(called).toBe(true));
    signals.emit('SIGTERM', 'SIGTERM');
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({ status: 'stopping on SIGTERM' });
    await expect(post(`http://127.0.0.1:${port}/mcp`, initialize)).rejects.toThrow();
    expect(exit).not.toHaveBeenCalled();
    open();
    const answered = await inFlight;
    expect(answered.status).toBe(200);
    expect(answered.headers.get('connection')).toBe('close');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT')).toBe(0);
  });

  it('removes its signal listeners when the server closes without a signal', async () => {
    const config = loadConfig({});
    const signals = new EventEmitter();
    const server = await serveHttp(config, new GenomeNexusClient(config, { fetch: noUpstream }), { host: '127.0.0.1', port: 0, allowedOrigins: [], allowedHosts: null }, () => {}, { signals, exit: () => expect.fail('must not exit') });
    expect(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT')).toBe(2);
    await new Promise((resolve) => server.close(resolve));
    expect(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT')).toBe(0);
  });

  it('drops idle and half-sent connections on SIGTERM instead of waiting for them', async () => {
    const config = loadConfig({});
    const signals = new EventEmitter();
    const exit = vi.fn();
    const server = await serveHttp(config, new GenomeNexusClient(config, { fetch: noUpstream }), { host: '127.0.0.1', port: 0, allowedOrigins: [], allowedHosts: null }, () => {}, { signals, exit });
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const open = (data: string) =>
      new Promise<NetSocket>((resolve) => {
        const socket = tcpConnect(port, '127.0.0.1', () => {
          socket.write(data);
          resolve(socket);
        });
        socket.on('error', () => {});
      });
    // A Host the server accepts, so the half-sent body is read rather than refused (H3).
    const host = `Host: 127.0.0.1:${port}`;
    const sockets = [
      await open(''),
      await open(`POST /mcp HTTP/1.1\r\n${host}`),
      await open(`POST /mcp HTTP/1.1\r\n${host}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 100\r\n\r\n{`),
    ];
    await new Promise((resolve) => setTimeout(resolve, 50));
    signals.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 2000 });
    for (const socket of sockets) socket.destroy();
  });
});

describe('start over HTTP', () => {
  it('reports a port it cannot listen on as a JSON line and exits 1', async () => {
    const busy = createHttpServer();
    servers.push(busy);
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    const { port } = busy.address() as AddressInfo;
    const out: string[] = [];
    const env = { GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_PORT: String(port) };
    expect(await start(env, () => expect.fail('no transport'), () => expect.fail('nothing on stderr'), { out: (l) => out.push(l) })).toBe(1);
    expect(JSON.parse(out[0] ?? '')).toEqual({ tool: null, build: null, latency_ms: null, status: expect.stringMatching(/^genome-nexus-mcp: not started\. listen EADDRINUSE/) });
  });

  it('serves over HTTP when GENOME_NEXUS_TRANSPORT=http, with no stdio transport', async () => {
    const serve = vi.fn(async () => createHttpServer());
    const code = await start({ GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_PORT: '8123' }, () => expect.fail('no stdio transport'), () => expect.fail('nothing on stderr'), { serve });
    expect(code).toBe(0);
    expect(serve).toHaveBeenCalledWith(expect.objectContaining({ defaultBuild: 'GRCh37' }), expect.anything(), expect.objectContaining({ port: 8123 }), expect.any(Function));
  });

  it('reports a refused start as a JSON line on stdout when HTTP was asked for (C1, H5)', async () => {
    const out: string[] = [];
    const code = await start({ GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_PORT: 'x' }, () => expect.fail('no transport'), () => expect.fail('nothing on stderr'), {
      out: (l) => out.push(l),
      serve: () => expect.fail('not served'),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out[0] ?? '')).toEqual({ tool: null, build: null, latency_ms: null, status: expect.stringMatching(/^genome-nexus-mcp: not started\. Invalid GENOME_NEXUS_HTTP_PORT: expected/) });
  });
});
