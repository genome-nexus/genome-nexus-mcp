// The streamable HTTP transport (spec §9): MCP at /mcp (H1), Origin and Host checks (H3) and JSON
// logs on stdout (H5). Stateless: each POST gets its own MCP server, so `?build=` applies to that
// request only, and the upstream client (with its /version cache) is shared.
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { GenomeNexusClient } from './client.js';
import { BUILDS, ConfigError, oneOf, type Build, type Config } from './config.js';
import { ERROR_CODES } from './errors.js';
import { isLocalhost, localHosts, normalizeOrigin, type HttpConfig } from './httpconfig.js';
import { jsonLine, logUnexpectedAsJson, stdoutLine, type LogLine } from './log.js';
import { createServer } from './server.js';

/** The largest request body read; a batch of 200 variants is far smaller. */
export const MAX_BODY_BYTES = 1_048_576;

type Write = (line: string) => void;
type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** H3: why a request's headers are refused, or `null` when they're allowed. */
export function refusal(headers: IncomingMessage['headers'], http: HttpConfig): string | null {
  const origin = headers.origin;
  if (origin !== undefined) {
    const normalized = normalizeOrigin(origin);
    if (normalized === null || !http.allowedOrigins.includes(normalized)) return 'Forbidden: this Origin is not allowed.';
  }
  if (http.allowedHosts !== null && !http.allowedHosts.includes((headers.host ?? '').toLowerCase())) {
    return 'Forbidden: this Host is not allowed.';
  }
  return null;
}

/** H1: the default build for this request, from `?build=`, validated like GENOME_NEXUS_DEFAULT_BUILD. */
export function requestBuild(url: URL, config: Config): Build | { error: string } {
  const values = url.searchParams.getAll('build');
  if (values.length > 1) return { error: 'Invalid build: give it once.' };
  let build: Build;
  try {
    build = oneOf({ build: values[0] }, 'build', BUILDS, config.defaultBuild);
  } catch (err) {
    if (err instanceof ConfigError) return { error: err.message };
    throw err;
  }
  if (config.baseUrls[build] === null) return { error: `Invalid build: expected an enabled build (${build} is turned off on this server).` };
  return build;
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const isBuild = (value: unknown): value is Build => BUILDS.includes(value as Build);

/**
 * H5's build and status for a tools/call response: from the result's provenance or its E4 error text. A batch
 * call that succeeded with row errors (A11) says how many, so operators see them: `ok (2 row errors)`.
 */
export function outcome(message: JSONRPCMessage, tool?: string): { build: Build | null; status: string } {
  if ('error' in message) return { build: null, status: `rpc error ${message.error.code}` };
  if (!('result' in message)) return { build: null, status: 'no result' };
  const result = message.result as { isError?: boolean; structuredContent?: { provenance?: { build?: unknown }; rows?: unknown }; content?: unknown[] };
  const provenance = result.structuredContent?.provenance?.build;
  const first = result.content?.[0] as { type?: string; text?: unknown } | undefined;
  const text = first?.type === 'text' && typeof first.text === 'string' ? first.text : '';
  const fromText = /^Build: (GRCh37|GRCh38) /m.exec(text)?.[1];
  const build = isBuild(provenance) ? provenance : isBuild(fromText) ? fromText : null;
  if (result.isError !== true) {
    const rows = tool === 'annotate_variants_batch' ? result.structuredContent?.rows : undefined;
    // Only a count, so the status can't carry a row's text (X5).
    const errors = Array.isArray(rows) ? rows.filter((r) => (r as { status?: unknown } | null)?.status === 'error').length : 0;
    return { build, status: errors === 0 ? 'ok' : `ok (${errors} row error${errors === 1 ? '' : 's'})` };
  }
  // Only an E4 code, so the status can't carry other text from the result.
  const code = /^([A-Z_]+):/.exec(text)?.[1];
  return { build, status: ERROR_CODES.find((c) => c === code) ?? 'error' };
}

export function httpHandler(config: Config, client: GenomeNexusClient, http: HttpConfig, write: Write): Handler {
  return async (req, res) => {
    const started = performance.now();
    const latency = () => Math.round(performance.now() - started);
    const lines: Omit<LogLine, 'latency_ms'>[] = [];
    let cleanUp = () => {};
    res.on('close', () => {
      cleanUp();
      // A request without a tool call is logged only when it failed, except the GET for a
      // server-to-client stream that MCP clients try and that a stateless server answers with 405.
      const streamProbe = req.method === 'GET' && res.statusCode === 405;
      if (lines.length === 0 && res.statusCode >= 400 && !streamProbe) lines.push({ tool: null, build: null, status: `http ${res.statusCode}` });
      for (const line of lines) write(jsonLine({ ...line, latency_ms: latency() }));
    });
    const reject = (status: number, code: number, message: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
    };
    try {
      const refused = refusal(req.headers, http);
      if (refused !== null) return reject(403, -32000, refused);
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/mcp') return reject(404, -32000, 'Not found: MCP is served at /mcp.');
      if (req.method !== 'POST') return reject(405, -32000, 'Method not allowed: this server is stateless; send JSON-RPC messages with POST.', { allow: 'POST' });
      const build = requestBuild(url, config);
      if (typeof build !== 'string') return reject(400, -32000, build.error);
      const raw = await readBody(req);
      if (raw === null) return reject(413, -32000, `Request body too large: at most ${MAX_BODY_BYTES} bytes.`, { connection: 'close' });
      let body: unknown;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return reject(400, -32700, 'Parse error: the body is not JSON.');
      }

      const server = createServer({ ...config, defaultBuild: build }, client);
      // Tool names are logged only when the server has the tool, so a made-up name can't carry data (X5).
      const registered = Object.keys((server as unknown as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {});
      // Tool names by request id, in order: a batch may reuse an id.
      const calls = new Map<string | number, string[]>();
      const reused = new Set<string | number>();
      for (const m of Array.isArray(body) ? body : [body]) {
        const msg = m as { method?: unknown; id?: unknown; params?: { name?: unknown } };
        if (msg?.method !== 'tools/call' || (typeof msg.id !== 'string' && typeof msg.id !== 'number')) continue;
        const name = msg.params?.name;
        if (calls.has(msg.id)) reused.add(msg.id);
        calls.set(msg.id, [...(calls.get(msg.id) ?? []), typeof name === 'string' && registered.includes(name) ? name : 'unknown']);
      }
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true }) // no sessionIdGenerator: stateless;
      const send = transport.send.bind(transport);
      transport.send = async (message, options) => {
        const id = 'id' in message ? message.id : undefined;
        const queue = id === undefined ? undefined : calls.get(id);
        const tool = queue?.shift();
        // With a reused id, responses can come back in any order, so the tool isn't known.
        const known = tool !== undefined && reused.has(id as string | number) ? 'unknown' : tool;
        if (known !== undefined) lines.push({ tool: known, ...outcome(message, known) });
        return send(message, options);
      };
      cleanUp = () => {
        // A call the transport refused (406, 415 and so on) keeps its HTTP status.
        const status = res.statusCode >= 400 ? `http ${res.statusCode}` : 'no response';
        for (const tool of [...calls.values()].flat()) lines.push({ tool, build: null, status });
        void transport.close();
        void server.close();
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) reject(500, -32603, 'Internal error.');
      else res.end();
    }
  };
}

export interface Lifecycle {
  /** Where SIGTERM and SIGINT come from: the process, or a stand-in in tests. */
  readonly signals?: Pick<NodeJS.EventEmitter, 'once' | 'off'>;
  readonly exit?: (code: number) => void;
}

/**
 * Listens for MCP over HTTP; resolves once listening. On SIGTERM or SIGINT it stops taking requests,
 * drops connections with no request being answered (idle, or with a request not fully sent), lets
 * the requests being answered finish and exits 0: as a container's process 1, Node would otherwise
 * ignore both, and `docker stop` would wait and then kill it. A request can take up to
 * GENOME_NEXUS_CALL_TIMEOUT_MS, longer than `docker stop`'s default 10 s.
 */
export async function serveHttp(
  config: Config,
  client: GenomeNexusClient,
  http: HttpConfig,
  write: Write = stdoutLine,
  { signals = process, exit = (code) => process.exit(code) }: Lifecycle = {},
): Promise<Server> {
  logUnexpectedAsJson(write);
  let handler = httpHandler(config, client, http, write);
  let stopping = false;
  // Answers in progress, per connection (weakly held, so a dropped connection leaves nothing behind).
  // On stop, a connection is destroyed unless it has an answer in progress to a request fully
  // received: an idle one, one with its request not fully sent, or one whose answers have ended.
  const answering = new WeakMap<Socket, Set<ServerResponse>>();
  const pending = (socket: Socket) => [...(answering.get(socket) ?? [])];
  const holds = (socket: Socket) => pending(socket).some((res) => res.req.complete);
  const server = createHttpServer((req, res) => {
    const set = answering.get(req.socket) ?? new Set<ServerResponse>();
    answering.set(req.socket, set.add(res));
    // While stopping, answers say so, and the connection is closed once its last answer ends.
    if (stopping) res.shouldKeepAlive = false;
    res.on('close', () => {
      set.delete(res);
      if (stopping && set.size === 0) req.socket.destroy();
    });
    void handler(req, res);
  });
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(http.port, http.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  // H3: a host name such as localhost.localdomain can resolve to loopback, so check the address
  // actually listened on, and turn on the Host check if it is loopback.
  const { address, port } = server.address() as AddressInfo;
  if (http.allowedHosts === null && isLocalhost(address)) handler = httpHandler(config, client, { ...http, allowedHosts: localHosts(port, address) }, write);
  write(jsonLine({ tool: null, build: null, latency_ms: null, status: `listening on ${http.host}:${port}` }));
  const stop = (signal: string) => {
    stopping = true;
    write(jsonLine({ tool: null, build: null, latency_ms: null, status: `stopping on ${signal}` }));
    server.close(() => exit(0));
    for (const socket of sockets) {
      if (!holds(socket)) socket.destroy();
      else for (const res of pending(socket)) if (!res.headersSent) res.shouldKeepAlive = false;
    }
  };
  signals.once('SIGTERM', stop);
  signals.once('SIGINT', stop);
  server.once('close', () => {
    signals.off('SIGTERM', stop);
    signals.off('SIGINT', stop);
  });
  return server;
}
