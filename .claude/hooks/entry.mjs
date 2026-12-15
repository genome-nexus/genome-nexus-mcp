// Shared by the hooks (guard.mjs, install-deps.mjs, stop-check.mjs; #49): whether a hook is the
// script node was started with, so it runs main() then and not when a test or the SessionStart
// sentinel imports it. If this file fails to load, so does every hook that imports it.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** True when this file is the entry point, also when it was started through a symlink (e.g. a symlinked project dir, #22). */
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return real(argv1) === real(fileURLToPath(moduleUrl));
}
