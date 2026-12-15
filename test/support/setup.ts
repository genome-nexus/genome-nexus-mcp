// Runs before every test file (vitest.config.ts). Tests never reach the network: the global fetch
// always fails (recording uses the real one, taken in replay.ts), and a request with no fixture
// fails the test, even when the client swallows the error as a network failure.
import { afterAll, afterEach } from 'vitest';
import { dropGitEnv } from './git-env.mjs';
import { noteMiss, takeMisses } from './replay.js';

// A GIT_DIR or GIT_WORK_TREE from a git hook would point any git a test starts at this repository,
// whether the test passes an env or inherits this one (#157).
dropGitEnv();

// Assigned, not vi.stubGlobal, so a test's vi.unstubAllGlobals() restores this, not the real fetch.
globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  noteMiss(init?.method ?? 'GET', url);
  return Promise.reject(new Error('Tests may not reach the network; replay a fixture (test/support/replay.ts).'));
};

function failOnMisses(): void {
  const missed = takeMisses();
  if (missed.length > 0) {
    throw new Error(
      `No fixture for: ${missed.join(', ')}. Use replayFetch, add the call to a test file that npm run fixtures:record runs, and run it.`,
    );
  }
}

afterEach(failOnMisses);
// Misses from afterAll hooks or late retries, after the file's last afterEach.
afterAll(failOnMisses);
