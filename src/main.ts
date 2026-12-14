// Startup: load the configuration, refusing to start on an invalid value (C1), then serve.
// Over stdio, all logging goes to stderr and stdout carries protocol messages only (C2); over
// HTTP, logs are JSON lines on stdout (H5).
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { GenomeNexusClient } from './client.js';
import { ConfigError, loadConfig, type Env } from './config.js';
import { serveHttp } from './http.js';
import { loadHttpConfig, wantsHttp } from './httpconfig.js';
import { jsonLine, stdoutLine } from './log.js';
import { SERVER_NAME } from './meta.js';
import { createServer } from './server.js';

export interface HttpOutputs {
  /** stdout, for the HTTP transport's JSON logs. */
  readonly out?: (line: string) => void;
  readonly serve?: typeof serveHttp;
}

/** Starts the server; resolves to the process exit code: 0 once serving, 1 when the configuration is invalid. */
export async function start(
  env: Env,
  transport: () => Transport,
  log: (line: string) => void = console.error,
  { out = stdoutLine, serve = serveHttp }: HttpOutputs = {},
): Promise<number> {
  let config, http;
  try {
    config = loadConfig(env);
    http = loadHttpConfig(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    const message = `${SERVER_NAME}: not started. ${err.message}`;
    if (wantsHttp(env)) out(jsonLine({ tool: null, build: null, latency_ms: null, status: message }));
    else log(message);
    return 1;
  }
  const client = new GenomeNexusClient(config);
  if (http === null) {
    await createServer(config, client).connect(transport());
    return 0;
  }
  try {
    await serve(config, client, http, out);
  } catch (err) {
    // A port in use or not allowed (EADDRINUSE, EACCES): Node's message names the address only.
    out(jsonLine({ tool: null, build: null, latency_ms: null, status: `${SERVER_NAME}: not started. ${err instanceof Error ? err.message : String(err)}` }));
    return 1;
  }
  return 0;
}
