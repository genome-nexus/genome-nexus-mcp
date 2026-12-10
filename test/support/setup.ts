// Runs before every test file (vitest.config.ts). Tests never reach the network: the global fetch
// always fails (recording uses the real one, taken in replay.ts), and a request with no fixture
// fails the test, even when the client swallows the error as a network failure.
import { afterEach } from 'vitest';
import { noteMiss, takeMisses } from './replay.js';

// Assigned, not vi.stubGlobal, so a test's vi.unstubAllGlobals() restores this, not the real fetch.
globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  noteMiss(init?.method ?? 'GET', url);
  return Promise.reject(new Error('Tests may not reach the network; replay a fixture (test/support/replay.ts).'));
};

afterEach(() => {
  const missed = takeMisses();
  if (missed.length > 0) {
    throw new Error(`No fixture for: ${missed.join(', ')}. Record it with npm run fixtures:record, or use replayFetch.`);
  }
});
