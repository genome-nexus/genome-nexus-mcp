import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

function error(env: Record<string, string>): ConfigError {
  try {
    loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error('expected a ConfigError');
}

describe('loadConfig', () => {
  it('uses the spec defaults when nothing is set (spec §9)', () => {
    expect(loadConfig({})).toEqual({
      defaultBuild: 'GRCh37',
      baseUrls: { GRCh37: 'https://www.genomenexus.org', GRCh38: 'https://grch38.genomenexus.org' },
      defaultIsoform: 'mskcc',
      timeoutMs: 30_000,
      callTimeoutMs: 60_000,
      batchMax: 200,
      batchTimeoutMs: 60_000,
      upstreamConcurrency: 4,
    });
  });

  it('treats blank values as unset', () => {
    const config = loadConfig({ GENOME_NEXUS_DEFAULT_BUILD: '  ', GENOME_NEXUS_TIMEOUT_MS: '' });
    expect(config.defaultBuild).toBe('GRCh37');
    expect(config.timeoutMs).toBe(30_000);
  });

  it('accepts valid values, ignoring case for enums and trailing slashes on URLs', () => {
    const config = loadConfig({
      GENOME_NEXUS_DEFAULT_BUILD: 'grch38',
      GENOME_NEXUS_DEFAULT_ISOFORM: 'UNIPROT',
      GENOME_NEXUS_BASE_URL_GRCH37: 'http://localhost:8888/gn/',
      GENOME_NEXUS_TIMEOUT_MS: '5000',
      GENOME_NEXUS_CALL_TIMEOUT_MS: '7000',
      GENOME_NEXUS_BATCH_MAX: '50',
      GENOME_NEXUS_BATCH_TIMEOUT_MS: '90000',
      GENOME_NEXUS_UPSTREAM_CONCURRENCY: '8',
    });
    expect(config.defaultBuild).toBe('GRCh38');
    expect(config.defaultIsoform).toBe('uniprot');
    expect(config.baseUrls.GRCh37).toBe('http://localhost:8888/gn');
    expect(config.timeoutMs).toBe(5000);
    expect(config.callTimeoutMs).toBe(7000);
    expect(config.batchMax).toBe(50);
    expect(config.batchTimeoutMs).toBe(90_000);
    expect(config.upstreamConcurrency).toBe(8);
  });

  it('accepts ports, IPv6 hosts and leading zeros', () => {
    const config = loadConfig({
      GENOME_NEXUS_BASE_URL_GRCH37: 'http://[::1]:8080',
      GENOME_NEXUS_BASE_URL_GRCH38: 'https://gn.example.org:8443/api/',
      GENOME_NEXUS_TIMEOUT_MS: '00500',
    });
    expect(config.baseUrls).toEqual({ GRCh37: 'http://[::1]:8080', GRCh38: 'https://gn.example.org:8443/api' });
    expect(config.timeoutMs).toBe(500);
  });

  it('turns a build off with "disabled" (B9)', () => {
    expect(loadConfig({ GENOME_NEXUS_BASE_URL_GRCH38: 'Disabled' }).baseUrls.GRCh38).toBeNull();
  });

  it.each([
    ['GENOME_NEXUS_DEFAULT_BUILD', 'hg19', 'one of GRCh37, GRCh38'],
    ['GENOME_NEXUS_DEFAULT_ISOFORM', 'ensembl', 'one of mskcc, uniprot'],
    ['GENOME_NEXUS_TIMEOUT_MS', 'abc', 'a whole number from 1 to 3600000'],
    ['GENOME_NEXUS_TIMEOUT_MS', '1.5', 'a whole number from 1 to 3600000'],
    ['GENOME_NEXUS_TIMEOUT_MS', '0', 'a whole number from 1 to 3600000'],
    ['GENOME_NEXUS_CALL_TIMEOUT_MS', '-1', 'a whole number from 1 to 3600000'],
    ['GENOME_NEXUS_BATCH_MAX', '1e3', 'a whole number from 1 to 10000'],
    ['GENOME_NEXUS_BATCH_TIMEOUT_MS', '60s', 'a whole number from 1 to 3600000'],
    ['GENOME_NEXUS_UPSTREAM_CONCURRENCY', '65', 'a whole number from 1 to 64'],
    ['GENOME_NEXUS_BASE_URL_GRCH37', 'not a url', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH37', 'ftp://example.org', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'https://example.org/?x=1', 'without credentials, query or fragment'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'https://user:pw@example.org', 'without credentials'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'https://example.org/gn?', 'without credentials, query or fragment'],
    ['GENOME_NEXUS_BASE_URL_GRCH37', 'https://example.org#', 'without credentials, query or fragment'],
    ['GENOME_NEXUS_BASE_URL_GRCH37', 'https://example.org/#x', 'without credentials, query or fragment'],
    ['GENOME_NEXUS_BASE_URL_GRCH37', 'https:example.org', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH37', 'https:/example.org', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'example.org', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'https://ex\nample.org', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'https://example.org\\path', 'an http or https URL'],
    ['GENOME_NEXUS_BASE_URL_GRCH38', 'https://example.org:0', 'an http or https URL'],
  ])('refuses %s=%s, naming the variable and the accepted values (C1)', (variable, value, accepted) => {
    const e = error({ [variable]: value });
    expect(e.variable).toBe(variable);
    expect(e.message).toContain(variable);
    expect(e.message).toContain(accepted);
    expect(e.message).not.toContain('pw');
  });

  it('refuses a disabled default build', () => {
    const e = error({ GENOME_NEXUS_BASE_URL_GRCH37: 'disabled' });
    expect(e.variable).toBe('GENOME_NEXUS_DEFAULT_BUILD');
    expect(e.message).toContain('GRCh37 is disabled; set GENOME_NEXUS_DEFAULT_BUILD=GRCh38');
  });

  it('refuses both builds disabled', () => {
    const e = error({ GENOME_NEXUS_BASE_URL_GRCH37: 'disabled', GENOME_NEXUS_BASE_URL_GRCH38: 'disabled' });
    expect(e.variable).toBe('GENOME_NEXUS_BASE_URL_GRCH37');
    expect(e.message).toContain('GENOME_NEXUS_BASE_URL_GRCH38 is disabled too');
  });
});
