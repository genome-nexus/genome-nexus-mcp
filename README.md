# genome-nexus-mcp

An MCP server for the [Genome Nexus](https://www.genomenexus.org) variant-annotation API, on GRCh37 and GRCh38. For research use only; not a diagnostic device.

By default it sends every query, including the variants you ask about, to the public Genome Nexus instances (www.genomenexus.org and grch38.genomenexus.org). For sensitive data, point it at a self-hosted Genome Nexus instance instead: see [Privacy](#privacy) and [Self-hosting](#self-hosting) below.

This is an alpha (a 0.x version): its tools, their inputs and their output may still change between versions. It has seven tools. `annotate_variant` annotates one variant, given as genomic HGVS, chromosome,start,end,ref,alt, a dbSNP rsID, a gene with a protein or cDNA change, or a change on a transcript. `annotate_variants_batch` annotates a list of such variants (up to 200 by default), one row each. `lookup_gene` gives a gene's IDs and its isoform's transcript. `get_protein_domains` lists a transcript's Pfam domains. `find_variants` gives the genomic variants that cause a gene's protein or cDNA change. `get_cancer_hotspots` lists a gene's cancer hotspots. `get_server_info` reports each build's versions and data sources. It also serves one workflow skill, `annotating-variants`, on using the tools well (confirming the build, choosing `include` values, handling `needs_disambiguation`, isoform numbering), through the MCP skills extension (`io.modelcontextprotocol/skills`) to clients that support it; the tools' descriptions and warnings say everything they said before, so a client that doesn't load it misses none of that. What the finished server does is in [`docs/spec.md`](docs/spec.md).

## Install

Node 22.13 or later, but not 23 or 25 (`engines` in `package.json` has the exact range).

The package is `@genome-nexus/mcp`; if `npx` can't find it, it hasn't been published yet, so [run from source](#run-from-source). Configure your MCP client to start `npx -y @genome-nexus/mcp` over stdio. Settings are environment variables, listed under [Settings](#settings); an invalid value stops the server with a message on stderr naming it.

For example, in a client that reads an `mcpServers` JSON configuration (as Claude Desktop and Claude Code do):

```json
{
  "mcpServers": {
    "genome-nexus": {
      "command": "npx",
      "args": ["-y", "@genome-nexus/mcp"],
      "env": { "GENOME_NEXUS_DEFAULT_BUILD": "GRCh37" }
    }
  }
}
```

`-y` lets `npx` install the package without asking. To stay on one version, name it: `@genome-nexus/mcp@<version>`.

## Run from source

```bash
npm ci && npm run build
```

Then configure your client as above, with `"command": "node"` and `"args": ["/path/to/genome-nexus-mcp/dist/index.js"]`.

## Run over HTTP or in a container

The server can also serve MCP over streamable HTTP (`GENOME_NEXUS_TRANSPORT=http`), or in a container built from the [`Dockerfile`](Dockerfile). No image is published and no hosted instance runs: the hosted release waits on open questions Q2 to Q4 in [`docs/spec.md` §11](docs/spec.md#11-open-questions) (who hosts it, rate limits). Rate limits and a health endpoint (spec H2 and H4) aren't built yet.

From source, after `npm ci && npm run build`:

```bash
GENOME_NEXUS_TRANSPORT=http node dist/index.js
```

It listens on `127.0.0.1:3000` and serves MCP at `http://localhost:3000/mcp`. It is stateless: send each JSON-RPC message with POST. `?build=GRCh38` on the URL sets the default build for that request, as `GENOME_NEXUS_DEFAULT_BUILD` does. Its log lines are JSON on stdout, with only the tool, build, latency and status. To check it answers:

```bash
curl -s http://localhost:3000/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

In a container (needs Docker):

```bash
docker build -t genome-nexus-mcp .
docker run --rm -p 127.0.0.1:3000:3000 --stop-timeout 70 \
  -e GENOME_NEXUS_HTTP_ALLOWED_HOSTS=localhost:3000,127.0.0.1:3000 genome-nexus-mcp
```

Behind a TLS-intercepting proxy, pass its CA bundle to the build as a secret, which isn't stored in the image: `docker build --secret id=ca,src=/path/to/ca.pem -t genome-nexus-mcp .`, adding `--network host` if only the host's network reaches the npm registry.

- **Host check:** the container listens on `0.0.0.0`, and listening on an address that isn't loopback, the server checks the `Host` header only when `GENOME_NEXUS_HTTP_ALLOWED_HOSTS` is set. Set it to the host names (with the port) that clients use, as above, so that a DNS-rebinding page can't reach the server. Listening on loopback, as from source by default, it accepts only this machine's own names.
- **Origin check:** a request with an `Origin` header, as a browser sends, is refused unless that origin is in `GENOME_NEXUS_HTTP_ALLOWED_ORIGINS`.
- **Publishing the port:** `-p 127.0.0.1:3000:3000` publishes it on this machine only.
- **Stopping:** on `docker stop` (SIGTERM) the server stops taking requests and lets the ones in progress finish. A call can take up to `GENOME_NEXUS_CALL_TIMEOUT_MS`, or `GENOME_NEXUS_BATCH_TIMEOUT_MS` for `annotate_variants_batch` (60 s each by default), longer than `docker stop`'s default 10 s. Set `--stop-timeout` above the longer of the two: 70 s, as above, for the defaults.

## Settings

All are optional environment variables, from [`docs/spec.md` §9](docs/spec.md#9-configuration-and-transports) and, for the HTTP transport, [`src/httpconfig.ts`](src/httpconfig.ts). The HTTP settings are checked over stdio too, so an invalid one stops the server either way.

| Variable | Default |
|---|---|
| `GENOME_NEXUS_DEFAULT_BUILD` | `GRCh37` (`GRCh37` or `GRCh38`), for input that doesn't need a build. Genomic HGVS, chromosome,start,end,ref,alt and rsID input always need one. |
| `GENOME_NEXUS_BASE_URL_GRCH37` | `https://www.genomenexus.org`; `disabled` turns the build off |
| `GENOME_NEXUS_BASE_URL_GRCH38` | `https://grch38.genomenexus.org`; `disabled` turns the build off |
| `GENOME_NEXUS_DEFAULT_ISOFORM` | `mskcc` (`mskcc` or `uniprot`) |
| `GENOME_NEXUS_TIMEOUT_MS` | `30000`, per upstream request; also the quiet period after which a batch's protein-numbering reference request stops waiting for unfinished rows (spec A8) |
| `GENOME_NEXUS_CALL_TIMEOUT_MS` | `60000`, per tool call other than `annotate_variants_batch` |
| `GENOME_NEXUS_BATCH_MAX` | `200`, the most variants per `annotate_variants_batch` call |
| `GENOME_NEXUS_BATCH_TIMEOUT_MS` | `60000`, per `annotate_variants_batch` call |
| `GENOME_NEXUS_UPSTREAM_CONCURRENCY` | `4`, the most upstream requests in flight per `annotate_variants_batch` call |
| `GENOME_NEXUS_TRANSPORT` | `stdio` (`stdio` or `http`); `http` serves MCP over streamable HTTP at `/mcp` |
| `GENOME_NEXUS_HTTP_HOST` | `127.0.0.1`, the address to listen on over HTTP (`0.0.0.0` in the container) |
| `GENOME_NEXUS_HTTP_PORT` | `3000`, the port to listen on over HTTP |
| `GENOME_NEXUS_HTTP_ALLOWED_ORIGINS` | none: a comma-separated list of origins, such as `https://example.org`; a request whose `Origin` header names another origin is refused, and one with no `Origin` header is accepted |
| `GENOME_NEXUS_HTTP_ALLOWED_HOSTS` | a comma-separated list of `Host` header values accepted, such as `localhost:3000,mcp.example.org`. Unset, a server listening on a loopback address accepts only this machine's own names, such as `localhost:3000`, `127.0.0.1:3000` and `[::1]:3000`, and one listening on any other address doesn't check `Host` |

## Privacy

- **What leaves your machine:** every tool call sends what you asked about (variants, genes, transcript IDs, search queries) to the Genome Nexus instance for its build. By default those are the public instances run by the Genome Nexus team. When `annotate_variant`'s reference allele doesn't match, it also sends the variant to the other build's instance, to check whether it was given on the wrong build. So with one build self-hosted and the other public, a mismatched variant reaches the public instance; turn that build off (below) to prevent it. Genome Nexus passes some of it on: its `/version` report marks the sources it fetches from other services as external (on GRCh37 these include My Variant Info, gene cross-references and PDB), and the public GRCh38 instance takes its VEP annotation live from Ensembl.
- **The Genome Nexus instance** may keep what it's asked about: by default it caches the annotations it fetches in its database (`cache.enabled` in its settings). On a self-hosted instance, that database is yours to control.
- **Your MCP client** sends tool arguments and results to the model it uses, so what you ask about also goes wherever that model runs. A self-hosted Genome Nexus doesn't change that.
- **What the server keeps:** none of your queries. It caches each build's version report in memory for up to an hour, and it has no telemetry. Over stdio it writes only protocol messages to stdout, and its own log lines on stderr hold no variant contents, tool arguments or user identities. Over HTTP its log lines are JSON on stdout, with only the tool, build, latency and status.
- **Sensitive data**, such as patient variants, calls for a self-hosted Genome Nexus instance that you control (below), a check of where that instance sends data, and a model you may send that data to.

## Self-hosting

1. Run your own Genome Nexus: see the "Run" section of its [README](https://github.com/genome-nexus/genome-nexus), which uses Docker Compose with MongoDB and an optional local VEP. One instance serves one genome build, GRCh37 by default. For GRCh38, its README sets `REF_ENSEMBL_VERSION` (e.g. `grch38_ensembl92`), and its `application.properties` must also be changed: the example's `vep.url` points at Ensembl's GRCh37 service, and its `myvariantinfo.url` needs `?assembly=hg38`, as the example's comment says. With the local VEP, also set `VEP_ASSEMBLY=GRCh38` in its `.env`, which sets GRCh37 and which Docker Compose passes to the VEP container.
2. Check where your instance sends data. Its README says it uses the public Ensembl API for VEP unless `vep.url` points to a local VEP, and that its dbSNP endpoints, which rsID input uses, need the public Ensembl API. Its example settings (`web/src/main/resources/application.properties.EXAMPLE`) also point at other public services: Ensembl gene cross-references, MyVariant.info, RCSB PDB and OncoKB. A self-hosted instance isn't private just because it runs on your machine.
3. Point this server at it, per build, and turn off a build you don't host, so that nothing is sent to a public instance (see [Privacy](#privacy)). The default build must be one that's on: if you host only GRCh38, also set `GENOME_NEXUS_DEFAULT_BUILD=GRCh38`, or the server won't start.

For a GRCh37 instance run with Docker Compose, which serves it on port 8888 (run with `java -jar`, it uses `server.port` from its settings), set these in your client's configuration:

```json
"env": {
  "GENOME_NEXUS_BASE_URL_GRCH37": "http://localhost:8888",
  "GENOME_NEXUS_BASE_URL_GRCH38": "disabled"
}
```

`get_server_info` then reports which builds are on, and each one's versions and data sources.
