import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // .claude/hooks are plain Node scripts with node:test tests, run in CI (ci.yml, guard-tests.yml).
  { ignores: ['dist/', 'node_modules/', 'coverage/', '.claude/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/**/*.mjs', '*.config.{js,ts}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      // docs/process.md §5: hand-written source files stay small; an exception is an inline disable with a reason.
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
      // Spec C2: over stdio, stdout carries only protocol messages; log to stderr.
      'no-console': ['error', { allow: ['error', 'warn'] }],
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'stdout', message: 'stdout is for MCP protocol messages only (spec C2).' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name='stdout'][object.property.name='process']",
          message: 'stdout is for MCP protocol messages only (spec C2).',
        },
      ],
      'no-restricted-imports': [
        'error',
        ...['process', 'node:process'].map((name) => ({
          name,
          importNames: ['stdout', 'default'],
          message: 'stdout is for MCP protocol messages only (spec C2); use the global process.stderr for logs.',
        })),
      ],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      // docs/process.md §5: no silent skips.
      'no-restricted-properties': [
        'error',
        ...['describe', 'it', 'test'].flatMap((object) =>
          ['skip', 'skipIf', 'runIf', 'only', 'todo'].map((property) => ({
            object,
            property,
            message: 'Skipped or focused tests are not allowed (docs/process.md §5).',
          })),
        ),
      ],
    },
  },
);
