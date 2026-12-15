import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // .claude/hooks are plain Node scripts with node:test tests, run in CI (ci.yml, guard-tests.yml).
  // Their tests are linted too (with Node globals), for the child-process environment rule below (#157).
  { ignores: ['dist/', 'node_modules/', 'coverage/', '.claude/*', '!.claude/hooks/', '.claude/hooks/*', '!.claude/hooks/*.test.mjs'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/**/*.mjs', 'test/**/*.mjs', '.claude/hooks/*.test.mjs', '*.config.{js,ts}'],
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
    // #157: a test that starts git, a hook or a script copies process.env without GIT_* (a git hook sets
    // GIT_DIR and GIT_WORK_TREE, which point the child at this repository). Second sighting, after
    // #142 round 1 and #146 round 1: https://github.com/genome-nexus/genome-nexus-mcp/pull/146#issuecomment-7719673563
    files: ['test/**/*.{ts,mjs}', '.claude/hooks/*.test.mjs'],
    ignores: ['test/support/git-env.mjs'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          "SpreadElement > MemberExpression.argument[object.name='process'][property.name='env']",
          "Property[key.name='env'] > MemberExpression.value[object.name='process'][property.name='env']",
          "CallExpression[callee.object.name='Object'] > MemberExpression.arguments[object.name='process'][property.name='env']",
        ].map((selector) => ({
          selector,
          message: 'For a child process, use withoutGitEnv(extra) from test/support/git-env.mjs, not process.env (#157); disable with a reason for other uses.',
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
