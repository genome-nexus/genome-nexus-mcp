# genome-nexus-mcp

An MCP server for the [Genome Nexus](https://www.genomenexus.org) variant-annotation API, on GRCh37 and GRCh38. For research use only; not a diagnostic device.

By default it sends every query, including the variants you ask about, to the public Genome Nexus instances (www.genomenexus.org and grch38.genomenexus.org). For sensitive data, point it at a self-hosted Genome Nexus instance instead: see [Privacy](#privacy) and [Self-hosting](#self-hosting) below.

Under development: this version has seven tools. `annotate_variant` annotates one variant, given as genomic HGVS, chromosome,start,end,ref,alt, a dbSNP rsID, a gene with a protein or cDNA change, or a change on a transcript. `annotate_variants_batch` annotates a list of such variants (up to 200 by default), one row each. `lookup_gene` gives a gene's IDs and its isoform's transcript. `get_protein_domains` lists a transcript's Pfam domains. `find_variants` gives the genomic variants that cause a gene's protein or cDNA change. `get_cancer_hotspots` lists a gene's cancer hotspots. `get_server_info` reports each build's versions and data sources. What the finished server does is in [`docs/spec.md`](docs/spec.md).

## Run from source

Node 22.13 or later, but not 23 or 25 (`engines` in `package.json` has the exact range).

```bash
npm ci && npm run build
```

Then configure your MCP client to start `node /path/to/genome-nexus-mcp/dist/index.js` over stdio. Settings are environment variables, listed in [`docs/spec.md` §9](docs/spec.md#9-configuration-and-transports); an invalid value stops the server with a message on stderr naming it.

For example, in a client that reads an `mcpServers` JSON configuration (as Claude Desktop and Claude Code do):

```json
{
  "mcpServers": {
    "genome-nexus": {
      "command": "node",
      "args": ["/path/to/genome-nexus-mcp/dist/index.js"],
      "env": { "GENOME_NEXUS_DEFAULT_BUILD": "GRCh37" }
    }
  }
}
```

## Settings

All are optional environment variables ([`docs/spec.md` §9](docs/spec.md#9-configuration-and-transports)):

| Variable | Default |
|---|---|
| `GENOME_NEXUS_DEFAULT_BUILD` | `GRCh37` (`GRCh37` or `GRCh38`), for input that doesn't need a build. Genomic HGVS, chromosome,start,end,ref,alt and rsID input always need one. |
| `GENOME_NEXUS_BASE_URL_GRCH37` | `https://www.genomenexus.org`; `disabled` turns the build off |
| `GENOME_NEXUS_BASE_URL_GRCH38` | `https://grch38.genomenexus.org`; `disabled` turns the build off |
| `GENOME_NEXUS_DEFAULT_ISOFORM` | `mskcc` (`mskcc` or `uniprot`) |
| `GENOME_NEXUS_TIMEOUT_MS` | `30000`, per upstream request |
| `GENOME_NEXUS_CALL_TIMEOUT_MS` | `60000`, per tool call |
| `GENOME_NEXUS_BATCH_MAX` | `200`, the most variants per `annotate_variants_batch` call |
| `GENOME_NEXUS_BATCH_TIMEOUT_MS` | `60000`, per `annotate_variants_batch` call |
| `GENOME_NEXUS_UPSTREAM_CONCURRENCY` | `4`, the most upstream requests in flight per call |

## Privacy

- **What leaves your machine:** every tool call sends what you asked about (variants, genes, transcript IDs, search queries) to the Genome Nexus instance for its build. By default those are the public instances run by the Genome Nexus team. The public GRCh38 instance also takes its VEP annotation live from Ensembl's public service, so GRCh38 queries reach Ensembl too.
- **What the server keeps:** nothing. It has no telemetry. It writes only protocol messages to stdout, and its own log lines on stderr hold no variant contents, tool arguments or user identities.
- **Sensitive data**, such as patient variants, calls for a self-hosted Genome Nexus instance that you control (below), and a check of where that instance itself sends data.

## Self-hosting

1. Run your own Genome Nexus: see the "Run" section of its [README](https://github.com/genome-nexus/genome-nexus#run), which uses Docker Compose with MongoDB and an optional local VEP. One instance serves one genome build (GRCh37 by default; its README shows how to select GRCh38).
2. Check where your instance sends data. Its README says it uses the public Ensembl API for VEP unless `vep.url` points to a local VEP, and some annotation sources are fetched from other APIs on demand. A self-hosted instance isn't private just because it runs on your machine.
3. Point this server at it, per build, and turn off a build you don't host:

```bash
GENOME_NEXUS_BASE_URL_GRCH37=http://localhost:8888 GENOME_NEXUS_BASE_URL_GRCH38=disabled node dist/index.js
```

`get_server_info` then reports which builds are on, and each one's versions and data sources.
