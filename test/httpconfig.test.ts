// The HTTP transport's settings (H1, H3) and their validation (C1).
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.js';
import { isLocalhost, loadHttpConfig, normalizeOrigin, wantsHttp } from '../src/httpconfig.js';

const invalid = (env: Record<string, string>, variable: string) => {
  expect(() => loadHttpConfig(env)).toThrow(ConfigError);
  expect(() => loadHttpConfig(env)).toThrow(`Invalid ${variable}: expected`);
};

describe('loadHttpConfig', () => {
  it('is off unless GENOME_NEXUS_TRANSPORT=http', () => {
    expect(loadHttpConfig({})).toBeNull();
    expect(loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'stdio' })).toBeNull();
    expect(loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'HTTP' })).not.toBeNull();
    invalid({ GENOME_NEXUS_TRANSPORT: 'sse' }, 'GENOME_NEXUS_TRANSPORT');
  });

  it('listens on 127.0.0.1:3000 by default and then accepts only its own Host names and no Origin (H3)', () => {
    expect(loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'http' })).toEqual({
      host: '127.0.0.1',
      port: 3000,
      allowedOrigins: [],
      allowedHosts: ['localhost:3000', '127.0.0.1:3000', '[::1]:3000'],
    });
  });

  it('checks Host by default only when bound to localhost, and always when hosts are given (H3)', () => {
    const http = (env: Record<string, string>) => loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'http', ...env });
    expect(http({ GENOME_NEXUS_HTTP_HOST: '0.0.0.0', GENOME_NEXUS_HTTP_PORT: '8080' })?.allowedHosts).toBeNull();
    expect(http({ GENOME_NEXUS_HTTP_HOST: 'localhost', GENOME_NEXUS_HTTP_PORT: '8080' })?.allowedHosts).toEqual([
      'localhost:8080',
      '127.0.0.1:8080',
      '[::1]:8080',
    ]);
    expect(http({ GENOME_NEXUS_HTTP_HOST: '0.0.0.0', GENOME_NEXUS_HTTP_ALLOWED_HOSTS: 'MCP.example.org, [::1]:3000' })?.allowedHosts).toEqual([
      'mcp.example.org',
      '[::1]:3000',
    ]);
  });

  it('accepts the bare names on ports 80 and 443, where clients leave the port out, and the loopback address it is bound to', () => {
    expect(loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_PORT: '80' })?.allowedHosts).toEqual([
      'localhost:80', '127.0.0.1:80', '[::1]:80', 'localhost', '127.0.0.1', '[::1]',
    ]);
    expect(loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_HOST: '::ffff:127.0.0.1' })?.allowedHosts).toContain('[::ffff:127.0.0.1]:3000');
    expect(loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_HOST: '127.0.0.2' })?.allowedHosts).toEqual([
      'localhost:3000', '127.0.0.1:3000', '[::1]:3000', '127.0.0.2:3000',
    ]);
  });

  it('keeps allowed origins as browsers send them', () => {
    const http = loadHttpConfig({ GENOME_NEXUS_TRANSPORT: 'http', GENOME_NEXUS_HTTP_ALLOWED_ORIGINS: 'https://Example.org/, http://localhost:5173' });
    expect(http?.allowedOrigins).toEqual(['https://example.org', 'http://localhost:5173']);
  });

  it('refuses invalid values, naming the variable, even over stdio (C1)', () => {
    invalid({ GENOME_NEXUS_HTTP_PORT: '0' }, 'GENOME_NEXUS_HTTP_PORT');
    invalid({ GENOME_NEXUS_HTTP_PORT: '65536' }, 'GENOME_NEXUS_HTTP_PORT');
    invalid({ GENOME_NEXUS_HTTP_PORT: '80a' }, 'GENOME_NEXUS_HTTP_PORT');
    invalid({ GENOME_NEXUS_HTTP_HOST: 'http://localhost' }, 'GENOME_NEXUS_HTTP_HOST');
    invalid({ GENOME_NEXUS_HTTP_HOST: 'a b' }, 'GENOME_NEXUS_HTTP_HOST');
    invalid({ GENOME_NEXUS_HTTP_ALLOWED_ORIGINS: 'example.org' }, 'GENOME_NEXUS_HTTP_ALLOWED_ORIGINS');
    invalid({ GENOME_NEXUS_HTTP_ALLOWED_ORIGINS: 'https://example.org/path' }, 'GENOME_NEXUS_HTTP_ALLOWED_ORIGINS');
    invalid({ GENOME_NEXUS_HTTP_ALLOWED_ORIGINS: 'https://user@example.org' }, 'GENOME_NEXUS_HTTP_ALLOWED_ORIGINS');
    invalid({ GENOME_NEXUS_HTTP_ALLOWED_HOSTS: 'https://example.org' }, 'GENOME_NEXUS_HTTP_ALLOWED_HOSTS');
  });
});

describe('helpers', () => {
  it('tells localhost addresses from others', () => {
    for (const host of ['localhost', 'a.localhost', '127.0.0.1', '127.1.2.3', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) expect(isLocalhost(host), host).toBe(true);
    for (const host of ['0.0.0.0', '::', '10.0.0.1', '::ffff:10.0.0.1', 'example.org', '127.example.org']) expect(isLocalhost(host), host).toBe(false);
  });

  it("normalizes an origin, or rejects anything that isn't one", () => {
    expect(normalizeOrigin('HTTPS://Example.org:443')).toBe('https://example.org');
    for (const value of ['null', 'file://x', 'https://example.org/a', 'https://example.org?q', '']) expect(normalizeOrigin(value), value).toBeNull();
  });

  it('reads whether HTTP is wanted even when another value is invalid', () => {
    expect(wantsHttp({ GENOME_NEXUS_TRANSPORT: ' Http ', GENOME_NEXUS_HTTP_PORT: 'x' })).toBe(true);
    expect(wantsHttp({})).toBe(false);
  });
});
