// Settings for the streamable HTTP transport (spec §9, H1 and H3). It is off unless
// GENOME_NEXUS_TRANSPORT=http. Invalid values stop the server, as for the other settings (C1).
import { isIP } from 'node:net';
import { ConfigError, integer, oneOf, read, type Env } from './config.js';

export interface HttpConfig {
  /** The address to listen on. */
  readonly host: string;
  readonly port: number;
  /** Origins a request's `Origin` header may name; a request with any other `Origin` is refused (H3). */
  readonly allowedOrigins: readonly string[];
  /** `Host` header values accepted, lowercased; `null` when `Host` isn't checked (H3). */
  readonly allowedHosts: readonly string[] | null;
}

export const TRANSPORTS = ['stdio', 'http'] as const;

/** True for an address that only this machine can reach. */
export function isLocalhost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || (isIP(h) === 4 && h.startsWith('127.'));
}

function bindHost(env: Env): string {
  const value = read(env, 'GENOME_NEXUS_HTTP_HOST') ?? '127.0.0.1';
  if (isIP(value) === 0 && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(value)) {
    throw new ConfigError('GENOME_NEXUS_HTTP_HOST', 'an IP address or host name to listen on, such as 127.0.0.1 or 0.0.0.0');
  }
  return value;
}

function list(env: Env, name: string): string[] | undefined {
  const value = read(env, name);
  return value === undefined ? undefined : value.split(',').map((v) => v.trim()).filter((v) => v !== '');
}

/** An origin as browsers send it: scheme, host and port, nothing else. */
export function normalizeOrigin(value: string): string | null {
  if (!/^https?:\/\/[^/\\?#@\s]+\/?$/i.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function origins(env: Env): string[] {
  const name = 'GENOME_NEXUS_HTTP_ALLOWED_ORIGINS';
  return (list(env, name) ?? []).map((value) => {
    const origin = normalizeOrigin(value);
    if (origin === null) throw new ConfigError(name, 'a comma-separated list of origins, such as https://example.org,http://localhost:5173');
    return origin;
  });
}

function hosts(env: Env, host: string, port: number): string[] | null {
  const name = 'GENOME_NEXUS_HTTP_ALLOWED_HOSTS';
  const given = list(env, name);
  if (given === undefined) {
    // DNS-rebinding protection: on localhost, accept only the names this machine uses for itself.
    return isLocalhost(host) ? ['localhost', '127.0.0.1', '[::1]'].map((h) => `${h}:${port}`) : null;
  }
  return given.map((value) => {
    if (!/^([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?$/i.test(value)) {
      throw new ConfigError(name, 'a comma-separated list of Host header values, such as localhost:3000,mcp.example.org');
    }
    return value.toLowerCase();
  });
}

/** The HTTP settings, or `null` when the server runs over stdio. Every value is checked either way (C1). */
export function loadHttpConfig(env: Env = process.env): HttpConfig | null {
  const transport = oneOf(env, 'GENOME_NEXUS_TRANSPORT', TRANSPORTS, 'stdio');
  const host = bindHost(env);
  const port = integer(env, 'GENOME_NEXUS_HTTP_PORT', 3000, 1, 65_535);
  const config = { host, port, allowedOrigins: origins(env), allowedHosts: hosts(env, host, port) };
  return transport === 'http' ? config : null;
}

/** True when the environment asks for HTTP, even if another value is invalid: for where to report a refusal. */
export function wantsHttp(env: Env): boolean {
  return read(env, 'GENOME_NEXUS_TRANSPORT')?.toLowerCase() === 'http';
}
