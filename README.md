# genome-nexus-mcp

An MCP server for the [Genome Nexus](https://www.genomenexus.org) variant-annotation API, on GRCh37 and GRCh38. For research use only; not a diagnostic device.

By default it sends every query, including the variants you ask about, to the public Genome Nexus instances (www.genomenexus.org and grch38.genomenexus.org). For sensitive data, point it at a self-hosted Genome Nexus instance instead (the `GENOME_NEXUS_BASE_URL_*` settings in spec §9, linked below).

Under development: this version has seven tools. `annotate_variant` annotates one variant, given as genomic HGVS, chromosome,start,end,ref,alt, a dbSNP rsID, a gene with a protein or cDNA change, or a change on a transcript. `annotate_variants_batch` annotates a list of such variants (up to 200 by default), one row each. `lookup_gene` gives a gene's IDs and its isoform's transcript. `get_protein_domains` lists a transcript's Pfam domains. `find_variants` gives the genomic variants that cause a gene's protein or cDNA change. `get_cancer_hotspots` lists a gene's cancer hotspots. `get_server_info` reports each build's versions and data sources. What the finished server does is in [`docs/spec.md`](docs/spec.md).

## Run from source

Node 22.13 or later, but not 23 or 25 (`engines` in `package.json` has the exact range).

```bash
npm ci && npm run build
```

Then configure your MCP client to start `node /path/to/genome-nexus-mcp/dist/index.js` over stdio. Settings are environment variables, listed in [`docs/spec.md` §9](docs/spec.md#9-configuration-and-transports); an invalid value stops the server with a message on stderr naming it.
