# Releasing

How a version of `@genome-nexus/mcp` reaches npm (spec R1, plan T5.3). Publishing is gate G4 (`docs/process.md` §4): a maintainer publishes, or asks an agent to in a session for that specific release. Nothing in CI publishes.

## Before the first release

- **Secure the `genome-nexus` npm org** (spec §11): the org owns the `@genome-nexus` scope, at least two maintainers are owners, and the org requires two-factor authentication for publishing.

## Each release

1. **Version.** On a branch, set the version in `package.json`, in `src/meta.ts` (`SERVER_VERSION`, which `test/meta.test.ts` keeps equal to `package.json`'s) and in the two root entries of `package-lock.json`. The README names no version. 0.x versions are alphas: tools, inputs and output may change between them.
2. **Release bar** (`evals/README.md`): in that PR's eval report, every `pr`-tier question passes on Opus and at least 80% pass on Haiku. `weekly` results are reported with the release but don't block it.
3. **Merge** the PR. CI has run `npm run pack:check` on it, on Node 22, 24 and 26, the major lines `engines` names.
4. **Publish** from a clean checkout of the merge commit on `main`, signed in to npm as an owner of the org:

   ```bash
   npm ci && npm run check && npm run build && npm run smoke && npm run pack:check
   npm publish
   ```

   `publishConfig.access` is `public`, so the scoped package is published public, under the `latest` tag.
5. **Check the published package** from an empty directory: `npx -y @genome-nexus/mcp@<version>` starts and lists seven tools, for example with the MCP Inspector CLI, pinned as in `scripts/smoke.mjs` and given time for the first install: `npx -y @modelcontextprotocol/inspector@2.18.0 --cli --connect-timeout 120000 npx -y @genome-nexus/mcp@<version> --method tools/list`.
6. **Tag** the merge commit `v<version>` and write a GitHub release listing what changed since the last one. Like publishing, the tag and the release are a maintainer's, or an agent's on a maintainer's request in a session for that specific tag (`AGENTS.md` "Never").
