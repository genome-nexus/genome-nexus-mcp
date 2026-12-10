# genome-nexus-mcp

An MCP server for the [Genome Nexus](https://www.genomenexus.org) variant-annotation API, on GRCh37 and GRCh38. For research use only; not a diagnostic device.

Under development: this version has one tool, `annotate_variant`, for genomic HGVS and chromosome,start,end,ref,alt input. What the finished server does is in [`docs/spec.md`](docs/spec.md).

## Run from source

Node 22.13 or later (see `engines` in `package.json`).

```bash
npm ci && npm run build
```

Then configure your MCP client to start `node /path/to/genome-nexus-mcp/dist/index.js` over stdio. Settings are environment variables, listed in [`docs/spec.md` §9](docs/spec.md#9-configuration-and-transports); an invalid value stops the server with a message on stderr naming it.
