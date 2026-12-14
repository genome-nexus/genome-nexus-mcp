# Upstream fixtures

Responses from the live Genome Nexus API, recorded through the real client (`test/support/replay.ts`) and replayed by the tests that use `replayFetch`, so tests never reach the network. Each file holds the request (method, URL, body) and the response (status, content type, `Retry-After`, body).

Every fixture comes from a test file that the `fixtures:record` script in `package.json` runs (`test/upstream.test.ts`, `test/annotate.test.ts`, `test/genehotspots.test.ts`, `test/genelookup.test.ts`, `test/domains.test.ts`, `test/findvariants.test.ts`, `test/batch.test.ts`); a new one goes in that list. Re-record them all against the live API, deleting the old ones first so none goes stale, with:

```bash
npm run fixtures:record
```

Then run `npm run snapshots:update`: the behaviour snapshots in `test/behavior/` are built from these fixtures, so a re-record can change them (GRCh38 results drift, F21). Review their diff before committing it.

Behind an HTTPS proxy, Node's `fetch` needs `NODE_USE_ENV_PROXY=1` (Node 22.21 or later) to use `HTTPS_PROXY`.

Tests assert only what the server relies on, such as the error text spec E7 matches, since GRCh38 results can change without notice (F21). A test that needs a new upstream call fails with "No fixture for …" until you record it, and no test can reach the network (`test/support/setup.ts`).
