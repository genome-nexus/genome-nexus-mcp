import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // docs/process.md §5: a focused test must fail the run, not hide the others.
    allowOnly: false,
  },
});
