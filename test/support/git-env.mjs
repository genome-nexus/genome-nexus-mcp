// Environments for tests that start git, a hook or a script that runs git (#157). A git hook runs
// with GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE set; a child that inherits them acts on this
// repository instead of the test's temporary one (#142 round 1, #146 round 1). Plain JS so the
// node:test hook tests (.claude/hooks/*.test.mjs) and the vitest tests can share it.

/** A copy of `base` without any GIT_* variable, then `extra` added (its GIT_* variables kept). */
export function withoutGitEnv(extra = {}, base = process.env) {
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !name.startsWith('GIT_'))), ...extra };
}

/** Deletes every GIT_* variable from `env` in place, for code that inherits process.env itself. */
export function dropGitEnv(env = process.env) {
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  return env;
}
