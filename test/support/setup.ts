// Runs before every test file (vitest.config.ts). Tests never reach the network: the global fetch
// fails unless fixtures are being recorded, and a request with no fixture fails the test.
import { afterEach } from 'vitest';
import { takeMisses } from './replay.js';

if (process.env['GN_RECORD'] !== '1') {
  // Assigned, not vi.stubGlobal, so a test's vi.unstubAllGlobals() restores this, not the real fetch.
  globalThis.fetch = () => Promise.reject(new Error('Tests may not reach the network; replay a fixture (test/support/replay.ts).'));
}

afterEach(() => {
  const missed = takeMisses();
  if (missed.length > 0) {
    throw new Error(`No fixture for: ${missed.join(', ')}. Record it with npm run fixtures:record.`);
  }
});
