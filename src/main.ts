// Startup: load the configuration, refusing to start on an invalid value (C1), then serve.
// All logging goes to stderr; stdout carries protocol messages only (C2).
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { GenomeNexusClient } from './client.js';
import { ConfigError, loadConfig } from './config.js';
import { SERVER_NAME } from './meta.js';
import { createServer } from './server.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Starts the server; resolves to the process exit code: 0 once serving, 1 when the configuration is invalid. */
export async function start(env: Env, transport: () => Transport, log: (line: string) => void = console.error): Promise<number> {
  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    log(`${SERVER_NAME}: not started. ${err.message}`);
    return 1;
  }
  await createServer(config, new GenomeNexusClient(config)).connect(transport());
  return 0;
}
