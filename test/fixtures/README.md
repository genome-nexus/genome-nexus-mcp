# Upstream fixtures

Responses from the live Genome Nexus API, recorded through the real client (`test/support/replay.ts`) and replayed by `test/upstream.test.ts`, so tests never reach the network. Each file holds the request (method, URL, body) and the response (status, content type, `Retry-After`, body).

Re-record all of them against the live API with:

```bash
npm run fixtures:record
```

Behind an HTTPS proxy, Node's `fetch` needs `NODE_USE_ENV_PROXY=1` (Node 22.21 or later) to use `HTTPS_PROXY`.

Tests assert only fields that shouldn't drift; GRCh38 results can change without notice (F21). A test that needs a new upstream call fails with "No fixture for …" until you record it.
