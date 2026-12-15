// Types for test/support/git-env.mjs.
export function withoutGitEnv(extra?: NodeJS.ProcessEnv, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function dropGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
