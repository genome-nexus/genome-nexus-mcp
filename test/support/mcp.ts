// A real MCP client connected to the server over the SDK's in-memory transport.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GenomeNexusClient, type FetchLike } from '../../src/client.js';
import { loadConfig } from '../../src/config.js';
import { createServer } from '../../src/server.js';
import { replayFetch } from './replay.js';

export async function connect(env: Record<string, string> = {}, fetch: FetchLike = replayFetch()): Promise<Client> {
  const config = loadConfig(env);
  const server = createServer(config, new GenomeNexusClient(config, { fetch, retryDelayMs: 0 }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}
