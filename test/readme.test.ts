// The README keeps up with the code (#109): it names every tool the server lists, and its Settings
// table has a row for every environment variable the configuration loaders read, and none they don't.
// The settings come from the loaders themselves, by recording what they read, not from a copied list.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig, type Env } from '../src/config.js';
import { loadHttpConfig, wantsHttp } from '../src/httpconfig.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');

/** The variable names a loader reads from `env`, recorded as it reads them. */
function namesRead(load: (env: Env) => unknown, env: Record<string, string> = {}): string[] {
  const names = new Set<string>();
  const recording = new Proxy(env, {
    get(target, name) {
      if (typeof name === 'string') names.add(name);
      return target[name as string];
    },
  });
  load(recording);
  return [...names];
}

/** Every variable the server's startup reads (src/main.ts): over stdio, and over HTTP. */
const SETTINGS = [
  ...new Set(
    [{}, { GENOME_NEXUS_TRANSPORT: 'http' }].flatMap((env) => [
      ...namesRead(loadConfig, env),
      ...namesRead(loadHttpConfig, env),
      ...namesRead(wantsHttp, env),
    ]),
  ),
].sort();

/** The variables in the README's Settings table. */
function settingsRows(): string[] {
  const section = /^## Settings\n([\s\S]*?)(?=^## )/m.exec(README)?.[1] ?? '';
  return [...section.matchAll(/^\| `([A-Z0-9_]+)` \|/gm)].map((m) => m[1] as string);
}

describe('README', () => {
  it('names every tool in test/behavior/tools.json', () => {
    const { tools } = JSON.parse(readFileSync(join(ROOT, 'test/behavior/tools.json'), 'utf8')) as { tools: { name: string }[] };
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.map((t) => t.name).filter((name) => !README.includes(`\`${name}\``))).toEqual([]);
  });

  it('has a Settings row for every variable the configuration loaders read', () => {
    expect(SETTINGS).toContain('GENOME_NEXUS_DEFAULT_BUILD');
    expect(SETTINGS).toContain('GENOME_NEXUS_TRANSPORT');
    const rows = settingsRows();
    expect(SETTINGS.filter((name) => !rows.includes(name))).toEqual([]);
  });

  it('has no Settings row for a variable the loaders do not read', () => {
    expect(settingsRows().filter((name) => !SETTINGS.includes(name))).toEqual([]);
  });

  it('records every setting name that src/ quotes, so a name read elsewhere is not missed', () => {
    // A name in quotes in the source is a setting some code reads; the recording must have seen it.
    const quoted = readdirSync(join(ROOT, 'src'))
      .filter((f) => f.endsWith('.ts'))
      .flatMap((f) => [...readFileSync(join(ROOT, 'src', f), 'utf8').matchAll(/['"](GENOME_NEXUS_[A-Z0-9_]+)['"]/g)].map((m) => m[1] as string));
    expect(quoted.length).toBeGreaterThan(0);
    expect([...new Set(quoted)].filter((name) => !SETTINGS.includes(name))).toEqual([]);
  });
});
