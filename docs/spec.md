# genome-nexus-mcp — Specification (v1)

Status: **approved at gate G1** (#11); later changes come as PRs. How the project is run is in `docs/process.md`; the findings cited as F1–F24 are in #1.

Acceptance criteria use EARS forms: ubiquitous ("THE SERVER SHALL …"), event ("WHEN …"), state ("WHILE …"), unwanted behaviour ("IF … THEN …") and optional feature ("WHERE …"). Criteria in §10 are about the published package rather than the running server. Each has an ID, used by evals, tests and the plan. Criteria marked **[open Qn]** depend on an open question (§11) and are written as the recommended answer.

## 1. Goal and users

An MCP server that lets an AI agent answer variant-interpretation questions with the public [Genome Nexus](https://www.genomenexus.org) REST API, on GRCh37 and GRCh38. Examples: "What protein change does 7:g.140453136A>T cause?", "Is KRAS G12D a cancer hotspot?", "What is the MSK transcript for TP53?"

Three users count equally:
- **Researchers and curators** asking an assistant about one variant or a few.
- **Pipeline agents** annotating many variants in a workflow.
- **cBioPortal companions:** agents that take mutations from cBioPortal (e.g. through cbioportal-mcp) and interpret them here.

**Research use only.** The server is not a diagnostic device and says so (E8).

## 2. Scope

**In v1:** the seven read-only tools in §5; one workflow skill served over MCP (§5a); the input formats in §4; both builds; stdio transport; streamable HTTP criteria (§9), released once the hosting questions in §11 are answered; npm package `@genome-nexus/mcp`.

**Not in v1:** OncoKB data (a link only, A9); SIGNAL data, until its terms allow redistribution (§12; A19 still lists SIGNAL among a build's sources); fusions (a separate MCP server exists); liftover; PDB structures; write operations; a raw API passthrough tool (the tool surface stays curated); file upload and download (the MCP files extension is experimental; revisit once it is a SEP); changes to the Genome Nexus backend (upstream bugs are reported upstream, e.g. genome-nexus/genome-nexus#898).

## 3. Genome builds and transcripts

- **B1** THE SERVER SHALL send requests for GRCh37 to the configured GRCh37 base URL and requests for GRCh38 to the configured GRCh38 base URL, and never send a request for one build to the other's URL, except the diagnostic call in B6.
- **B2** IF a variant is coordinate input (§4) and `genome_build` is absent, THEN THE SERVER SHALL return `INVALID_INPUT` stating that the build is required for that input, without calling upstream.
- **B3** WHEN the input is a gene, a gene plus a protein or cDNA change, a transcript-based HGVS or a bare transcript ID (`transcript_id`) and `genome_build` is absent, THE SERVER SHALL use the configured default build (GRCh37 unless configured otherwise).
- **B4** THE SERVER SHALL state the build used and whether it was defaulted in every successful response, and in every error returned after a build was chosen.
- **B5** THE SERVER SHALL send `isoformOverrideSource` on every upstream request that accepts it, using the caller's `isoform_source` (`mskcc` or `uniprot`) or else the configured default (`mskcc` unless configured otherwise), except A8's and A16's reference requests, which send the reference's source; and SHALL report the transcript and isoform source used. (F6, F15)
- **B6** IF upstream reports a reference-allele mismatch for genomic HGVS or chromosome/start/end/ref/alt input, THEN THE SERVER SHALL return `REF_MISMATCH`, and WHERE the other build is configured and the call is `annotate_variant`, SHALL make one diagnostic call to it and say whether the variant's reference allele matches there. THE SERVER SHALL NOT switch builds by itself. Rows of `annotate_variants_batch` get no diagnostic call; E7 warns when a batch may be on the wrong build. (F4)
- **B7** THE SERVER SHALL state in every description of a tool that takes coordinates that a wrong build can annotate silently when the reference base matches by chance, so the agent confirms the build when the variant's source doesn't state it.
- **B8** WHEN a response comes from GRCh38, THE SERVER SHALL include a data note that GRCh38 uses older server software and data and live Ensembl VEP, so results can change. (F1, F21)
- **B9** IF a build is disabled in configuration, THEN THE SERVER SHALL return `BUILD_UNAVAILABLE` for calls to it, without falling back to the other build.

## 4. Variant input

THE SERVER SHALL accept these inputs wherever a tool takes a variant. **Coordinate input** means the first three formats (genomic HGVS, chromosome/start/end/ref/alt, rsID); B6 and A12 name the subset they apply to.

| Format | Examples |
|---|---|
| Genomic HGVS, optional `chr`/`Chr` prefix | `7:g.140453136A>T`, `chr17:g.41242962_41242963insGA` |
| Chromosome, start, end, ref, alt (`-` for an empty allele) | `7,140453136,140453136,A,T`, `7:140453136 A>T`, `17,41242962,41242963,-,GA` |
| dbSNP rsID | `rs113488022` |
| Transcript HGVS | `NM_004333.4:c.1799T>A`, `ENST00000288602:c.1799T>A`, `ENSP00000288602:p.Val600Glu` |
| Gene + protein change | `BRAF V600E`, `BRAF p.V600E`, `TP53 p.Arg273Cys` |
| Gene + cDNA change | `BRAF c.1799T>A` |

- **I1** IF an input matches none of the formats, THEN THE SERVER SHALL return `INVALID_INPUT` listing the accepted formats with one example each.
- **I2** WHEN the input is a gene plus a protein or cDNA change, THE SERVER SHALL resolve it through the selected isoform's transcript (`ENSP…:p.` with three-letter codes, or `ENST…:c.`), so the reported transcript is the one the change was resolved on. (F15, F16)
- **I3** IF upstream returns `successfully_annotated: false` for the transcript-based query of I2 with an error other than a reference mismatch, THEN, for a gene plus a protein substitution only, THE SERVER SHALL fall back to `/search` with the query normalized to `GENE p.X123Y`; keep only candidates whose ID matches the genomic-HGVS format in this section; normalize the `chr`/`Chr` prefix and remove duplicates by HGVS-g; WHEN at least one single-nucleotide candidate remains, drop multi-nucleotide (`delins`) candidates; and keep only candidates whose HGVS p. on the selected isoform equals the queried change. WHEN exactly one candidate remains, THE SERVER SHALL annotate it with a warning that search was used; WHEN none remains, it SHALL return `NOT_FOUND`; WHEN several remain, I4 applies. For any other input it SHALL return `NOT_FOUND` naming the transcript tried, without searching. (F7, F8, F20)
- **I4** WHEN a gene plus a protein change maps to more than one genomic variant (I3), THE SERVER SHALL return the protein-level annotation, set `status: needs_disambiguation`, list every candidate with its HGVS-g, and leave out genomic-level fields (ClinVar, population frequency, rsID) with a warning in `warnings[]` to choose a candidate. Ambiguity among I3's candidates is not an error. (F20)
- **I4a** IF the input is a transcript HGVS (a change on a transcript or protein ID, §4) and upstream returns `successfully_annotated: false` with an `errorMessage` containing "Could not uniquely determine nucleotide change", THEN THE SERVER SHALL return `NOT_FOUND` saying that more than one nucleotide change may cause it, and asking for the gene and change (I3, I4) or one variant as genomic HGVS, without searching. (F20)
- **I5** WHEN the server builds a genomic HGVS for an SNV from a response's `genomicLocation`, THE SERVER SHALL verify it by annotating it, and IF upstream reports a reference mismatch, THEN SHALL retry once with both alleles complemented and say that it did. IF both fail, THEN THE SERVER SHALL return `UPSTREAM_ERROR` naming the location. (F18)
- **I5a** WHEN a transcript-based input or resolved change is not an SNV, THE SERVER SHALL annotate it as given and report its location without building a genomic HGVS, with a note saying so. WHEN such input is transcript-based on GRCh38, THE SERVER SHALL leave out its ref and alt alleles and say that upstream may report them on the transcript strand (genome-nexus/genome-nexus#898). (F18)
- **I6** WHEN the input is an rsID, THE SERVER SHALL take its alleles from the top-level `allele_string` of upstream's `/annotation/dbsnp/{rsid}` response (reference first, `-` for an empty allele) and its chromosome, start and end from that response's top-level `seq_region_name`, `start` and `end`, and SHALL NOT report the ref, alt or protein change from upstream's annotation summary, which gives no ref or alt at a multi-allelic site and picks one allele by itself. (`/annotation/{rsid}` answers an rsID with `successfully_annotated: false` and no message, on both builds.) WHEN the reference allele is `-` and start is end + 1 (VEP's convention for an insertion), THE SERVER SHALL swap start and end, giving the two positions that flank the insertion (end = start + 1), which is how chromosome/start/end/ref/alt input (§4) takes an insertion. IF any of these values, after that swap, doesn't match the chromosome/start/end/ref/alt format of §4, in which start and end span the reference bases (for reference `-`, the two flanking positions), THEN THE SERVER SHALL return `UPSTREAM_ERROR` and send nothing further upstream. WHEN the site has more than one alternate allele, THE SERVER SHALL set `status: needs_disambiguation`, which is not an error; return the chromosome, start, end and, where upstream reports them, the gene and selected transcript; list one candidate per alternate allele with its ref, alt, protein change on the selected isoform (or none) and a chromosome/start/end/ref/alt identifier, built from those values, that the agent can pass back as input; annotate none of the candidates; and add a warning in `warnings[]` to choose one. WHEN the site has one alternate allele, THE SERVER SHALL annotate it as chromosome/start/end/ref/alt input. IF upstream doesn't know the rsID (`errorMessage` "No variant found with ID …") or returns no `allele_string`, or one with no alternate allele, THEN THE SERVER SHALL return `NOT_FOUND`. (F19, F22, #60)
- **I7** IF upstream reports a gene symbol, Entrez gene ID or transcript ID as unknown, THEN THE SERVER SHALL return `NOT_FOUND` naming the identifier and build. Upstream says so differently per endpoint, on both builds: `/ensembl/canonical-gene/hgnc/{symbol}` and `/ensembl/canonical-gene/entrez/{id}` with HTTP 404 and an empty body, `/ensembl/canonical-transcript/hgnc/{symbol}` with HTTP 404 and a JSON `message` ending `not found: {symbol}`, and `/ensembl/transcript/{id}` with HTTP 200 and an empty body. THE SERVER SHALL read only these responses, from these endpoints, as an unknown gene symbol, Entrez gene ID or transcript ID: upstream also answers a route it doesn't have with HTTP 404 and an empty body, so a 404 from anywhere else is `UPSTREAM_ERROR` (E5a). WHEN a transcript ID carries a version (`ENST00000288602.11`), THE SERVER SHALL look it up without the version and say so in a note, since `/ensembl/transcript/{id}` answers every versioned ID with the same empty body. THE SERVER SHALL NOT suggest alternatives, since upstream has no suggestion source (Q5). (F23, F24)
- **I8** IF a RefSeq version doesn't exist in the selected build, THEN THE SERVER SHALL return `NOT_FOUND` saying that the version is missing from that build, rather than `INVALID_INPUT`. (F16)

## 5. Tools

Every tool is read-only and idempotent (`readOnlyHint`, `idempotentHint`), declares an `outputSchema`, and returns `structuredContent` plus a short text summary and, for clients that don't read `structuredContent`, the same JSON as a second text block.

**`annotate_variant`** — one variant. Input: `variant`, `genome_build?`, `isoform_source?`, `transcripts?` (`selected` default, or `all`), `include?` ⊆ {`clinvar`, `hotspots`, `population_frequency`, `ptms`, `mutation_assessor`}.
- **A1** THE SERVER SHALL return by default, except in rows with `needs_disambiguation` (I4, I6): the variant (HGVS-g when known, chromosome, position, ref, alt, type), gene, transcript and RefSeq ID, HGVS c. and p., consequence, variant classification, exon, SIFT, PolyPhen and AlphaMissense, and no enrichment unless listed in `include`.
- **A2** THE SERVER SHALL state in the `annotate_variant` description which question each `include` value answers (e.g. "is it a hotspot" → `hotspots`), so an agent knows to request it.
- **A3** WHEN `include` lists an enrichment, THE SERVER SHALL return it trimmed: ClinVar clinical significance, the breakdown of conflicting classifications when there is one, and the ClinVar variation ID with a link to its ClinVar page (built only from an all-digit ID, as `https://www.ncbi.nlm.nih.gov/clinvar/variation/<id>/`, and labelled as an external link) and a note that review status and condition names aren't returned and are on that page; hotspot hits with type and tumour count; gnomAD exome and genome allele frequencies; PTMs at the affected residue only; Mutation Assessor score and impact. For ClinVar: IF the variant has no ClinVar record, THEN THE SERVER SHALL say that none was found, with no note; IF the variation ID isn't all digits, THEN THE SERVER SHALL still return it (capped and cleaned as X3 says), leave out the link, and name ClinVar in the note without one. (F9, [#28](https://github.com/genome-nexus/genome-nexus-mcp/issues/28#issuecomment-7585528171))
- **A4** IF an enrichment is not available on the selected build (none is, in v1), or upstream sends no block for it, THEN THE SERVER SHALL report it as unavailable, with a warning, never as "no data"; except that hotspots and PTMs for a variant with no transcript, and Mutation Assessor for a variant with no transcript or one whose selected transcript classifies it as anything but missense (it scores only missense changes), are reported as none found when their block is missing (Q6). PTMs are unavailable too when none is at the residue and some of upstream's records are for another version of the selected transcript, or for a version that can't be confirmed as the selected one. (F2)
- **A5** WHEN `include` lists `hotspots` and upstream returns no hotspot, THE SERVER SHALL cross-check the gene's hotspots across all its transcripts (as `get_cancer_hotspots` does) and compare each hotspot with the variant on the selected isoform's transcript (and on the `mskcc` isoform's when another source is selected), as upstream's own hotspot annotation does: a hotspot matches WHEN its residue numbers (V600, X224, 745-759) overlap the variant's protein position range on that transcript (that transcript's `proteinPosition` in upstream's summary, which already takes a duplication's or a splice change's range from its protein change: 770-771 for p.D770_N771insG, 767-769 for p.A767_V769dup, 224 for p.X224_splice) AND its type matches any one of that transcript's consequence terms, classified as upstream classifies them: `single residue` and `3d` match `missense_variant`, `conservative_missense_variant`, `rare_amino_acid_variant` or `coding_transcript_variant`; `splice site` matches `splice_acceptor_variant`, `splice_donor_variant`, `splice_region_variant`, `splice_donor_region_variant`, `splice_donor_5th_base_variant`, `transcript_ablation` or `exon_loss_variant`; `in-frame indel` matches `inframe_insertion`, `inframe_deletion`, `disruptive_inframe_insertion` or `disrupting_inframe_deletion`; and a `protein_altering_variant` or `coding_sequence_variant` term counts as in-frame when upstream's variant type is an insertion or deletion whose genomic alleles differ in length by a multiple of three, counting `-` as empty (EGFR c.2311_2312insGGT, p.N771delinsRY, matches 764-774), as neither for any other insertion or deletion, and as missense otherwise; WHEN upstream gives no variant type, only the splice terms count. Unlike upstream, a hotspot of any other type matches none. Unlike upstream, THE SERVER SHALL also require, for a `single residue` or `3d` hotspot, that the transcript's reference amino acid at the hotspot's position is the hotspot's and its variant amino acid there differs, reading `aminoAcidRef` and `aminoAcidAlt` at that position's offset from the range's start; WHERE either doesn't give one amino acid per position, this check is skipped and the overlap and type decide. So BRAF p.V600E matches V600; MET p.D1010N, a missense change in a splice region, matches D1010 and X1010; TP53 c.672G>A, a synonymous change in a splice region (p.E224= on GRCh37), matches X224; EGFR p.D770_N771insG matches 764-774; on GRCh38, the two-base change 7:g.140753334_140753335delinsCT (`mskcc` p.K601E, residues 600-601, VK to VE) matches K601 but not V600; and a change with no missense, splice or in-frame classification, such as BRAF p.V600=, or a nonsense change or a frameshift outside a splice region, matches none (TP53 p.E224*, a nonsense change in a splice region, matches X224). THE SERVER SHALL report a match as a confirmed hotspot only WHEN the build is GRCh37, the hotspot is keyed to the transcript the variant was annotated on, and the match is in that transcript's own numbering; it SHALL report every other match only as a possible hotspot, with a warning naming the transcripts and saying that their numbering may differ. Either way it SHALL say that the cross-check found it. IF a request for the gene's transcripts or hotspots fails (E5–E7), or hasn't finished when the E5b or A13 budget runs out, THEN THE SERVER SHALL report hotspots as unavailable, with a warning that the cross-check failed; the row counts as finished and the call doesn't fail. IF the `mskcc` transcript's summary isn't available (its annotation request fails or hasn't finished, as A8 says for its reference request, or upstream annotates the variant in another gene with `mskcc`), THEN THE SERVER SHALL compare the variant on the selected transcript alone, with a warning that the `mskcc` transcript wasn't compared, or, WHEN only the `mskcc` comparison was possible, report hotspots as unavailable, with a warning. (F13, F17)
- **A6** THE SERVER SHALL never return COSMIC fields.
- **A7** WHEN `transcripts` is `all`, THE SERVER SHALL return one row per transcript with transcript ID, HGVS p. and consequence, marking the selected one.
- **A8** WHEN a row (the result for one input variant; with `transcripts: all`, its selected transcript, A7) has a protein change on both the selected transcript and the reference transcript, and the two protein changes differ, THE SERVER SHALL add a warning showing both and naming the reference's isoform source (e.g. on GRCh38, BRAF p.V600E with `mskcc` vs p.V640E with `uniprot`). WHEN only one of the two has a protein change, THE SERVER SHALL add no A8 warning. The reference transcript is the one upstream selects by default (the `uniprot` source), or the `mskcc` one when `uniprot` is selected. A8 applies to batch rows too, and not to `needs_disambiguation` rows (I4, I6); in a batch, every row's reference comes from one more `POST /annotation`, by the row's HGVS-g, or, for a row with none (I5a), by the variant it was annotated by. IF the reference request fails (E5–E7), or hasn't finished when the E5b or A13 budget runs out, THEN THE SERVER SHALL return the row with a warning that the numbering wasn't checked; the row counts as finished and the call doesn't fail. (F6, [#28](https://github.com/genome-nexus/genome-nexus-mcp/issues/28#issuecomment-7585528171), [#89](https://github.com/genome-nexus/genome-nexus-mcp/pull/89))
- **A9** WHEN the selected isoform source is `mskcc` and the variant has a gene and a protein change that doesn't end in `=` (synonymous, `p.X123=`) or `?` (unknown, e.g. `p.M1?` or a frameshift with an unknown stop), THE SERVER SHALL include a link to the alteration's page on oncokb.org, labelled as an external link, with no OncoKB data.

**`annotate_variants_batch`** — `variants[]`, `genome_build?` and the same options as `annotate_variant`.
- **A10** IF `variants` is empty or has more than `GENOME_NEXUS_BATCH_MAX` items (default 200), THEN THE SERVER SHALL return `INVALID_INPUT` stating the limit, without calling upstream.
- **A11** THE SERVER SHALL return one row per input in input order, each with its own status and error, so one invalid item doesn't fail the others. (F5)
- **A12** THE SERVER SHALL send genomic HGVS and chromosome/start/end/ref/alt inputs to upstream in batch requests (`POST /annotation` for genomic HGVS, `POST /annotation/genomic` for chromosome/start/end/ref/alt), except E7's single re-queries, resolve rsID, gene and transcript inputs individually, and keep at most `GENOME_NEXUS_UPSTREAM_CONCURRENCY` upstream requests in flight. (F5, [#89](https://github.com/genome-nexus/genome-nexus-mcp/pull/89))
- **A13** IF the batch exceeds its time budget (`GENOME_NEXUS_BATCH_TIMEOUT_MS`), THEN THE SERVER SHALL return finished rows and mark the rest `UPSTREAM_TIMEOUT`.
- **A14** THE SERVER SHALL state in the description that whole files (MAF, VCF) belong in the Genome Nexus annotation pipeline, not this tool.

**`find_variants`** — `query` (gene + protein or cDNA change), `genome_build?`, `isoform_source?`.
- **A15** WHEN called, THE SERVER SHALL return the candidate genomic variants for the change (from I2, else I3) with HGVS-g (verified by I5 wherever the server builds it), ref, alt and the transcript used, and no annotation fields.

**`lookup_gene`** — `gene` (HGNC symbol or Entrez ID), `genome_build?`, `isoform_source?`.
- **A16** THE SERVER SHALL return the gene's symbol, Entrez and Ensembl IDs; the selected isoform's transcript, protein, RefSeq ID and protein length; and, WHEN it differs from the selected transcript, A8's reference transcript (upstream's default, the `uniprot` source, or the `mskcc` one when `uniprot` is selected) with a note that protein positions on it may be numbered differently. IF the reference lookup fails (E5–E7), or hasn't finished when the E5b budget runs out, THEN THE SERVER SHALL return the rest with a warning that the reference wasn't checked, and not fail the call. (F15, [#28](https://github.com/genome-nexus/genome-nexus-mcp/issues/28#issuecomment-7585528171))

**`get_protein_domains`** — `gene` or `transcript_id`, `genome_build?`, `isoform_source?`.
- **A17** THE SERVER SHALL return the Pfam domains of the transcript (accession, name, start, end), with ranges from the transcript record and names from the Pfam endpoint. (F14)

**`get_cancer_hotspots`** — `gene`, `genome_build?`, `isoform_source?`.
- **A18** THE SERVER SHALL query hotspots for all of the gene's transcripts and return each hotspot residue with its type and tumour count, the transcript it is keyed to, and a note that its numbering may differ WHEN that transcript is not the selected isoform's or the build is GRCh38, since the transcript record can't show which version the hotspot data uses (on GRCh38, ENST00000288602 annotates BRAF as V640 while its hotspots use V600). (F13, F17)

**`get_server_info`** — `genome_build?` (both when absent).
- **A19** THE SERVER SHALL return, per build: whether it is disabled (B9) or reachable, the Genome Nexus server version, the VEP version, each data source's version, and the data notes (B8). (F1, F2)

## 5a. Workflow skill

A skill served through the MCP skills extension (`io.modelcontextprotocol/skills`, SEP-2640, beta), so clients that support it can load guidance on using the tools well only when it is needed.

- **K1** WHERE the client supports the skills extension, THE SERVER SHALL declare it and serve one skill through `skills/list` and `skills/get`, with the skill's files as `skill://` resources.
- **K2** THE SERVER SHALL include in the skill: confirming the build for coordinate input, which `include` value answers which question, what to do with `needs_disambiguation`, why protein numbering differs between isoforms, and the research-use statement (E8).
- **K3** THE SERVER SHALL keep the descriptions and warnings required by A2, B7, E3 and E8 whether or not the client loads the skill; the skill adds to them and replaces none.

Changes to the skill's text are behaviour changes, like tool descriptions: they come with the eval comparison (`docs/process.md` §8).

## 6. Response and error contract

- **E1** THE SERVER SHALL include provenance in every successful response: build and whether defaulted, upstream host, Genome Nexus server version, transcript and isoform source where applicable, and data notes.
- **E2** THE SERVER SHALL list each data source included in a response with its version and licence URL.
- **E3** THE SERVER SHALL put warnings that affect interpretation (build, isoform numbering, candidates to choose from, workarounds used) in the response's `warnings[]`, not only in server instructions, because many clients don't show server instructions.
- **E4** IF a call fails, THEN THE SERVER SHALL return `isError: true` with one code from {`INVALID_INPUT`, `REF_MISMATCH`, `NOT_FOUND`, `BUILD_UNAVAILABLE`, `UPSTREAM_TIMEOUT`, `UPSTREAM_ERROR`, `UPSTREAM_NON_JSON`, `RATE_LIMITED`} and a message saying what the caller can change.
- **E5** IF an upstream request doesn't complete within `GENOME_NEXUS_TIMEOUT_MS` (default 30 s), or fails with a network error or HTTP 502, 503 or 504, THEN THE SERVER SHALL retry it once, and IF that fails too, return `UPSTREAM_TIMEOUT` when the last attempt timed out, or `UPSTREAM_ERROR` when it failed with a network error or HTTP status. (F10)
- **E5a** IF upstream returns HTTP 429, THEN THE SERVER SHALL return `RATE_LIMITED`, with the upstream `Retry-After` when present, without retrying; IF it returns any other non-2xx status not covered by E5 or I7, THEN THE SERVER SHALL return `UPSTREAM_ERROR` with the status, without retrying.
- **E5b** IF a single tool call other than `annotate_variants_batch` hasn't finished within `GENOME_NEXUS_CALL_TIMEOUT_MS` (default 60 s), counting every upstream request it makes (I5, B6, A5, A8 and A16 included), THEN THE SERVER SHALL return `UPSTREAM_TIMEOUT`, unless every request still pending is an A5 cross-check request or an A8 or A16 reference request (A5's `mskcc` summary comes from A8's reference request), in which case A5, A8 or A16 applies.
- **E6** IF upstream returns a 2xx response whose body isn't JSON, THEN THE SERVER SHALL return `UPSTREAM_NON_JSON`, except for the empty 200 body that I7 reads as not found. Non-2xx responses fall under E5, E5a and I7, whatever their body. (F3, F23, F24)
- **E7** WHEN upstream returns `successfully_annotated: false`, THE SERVER SHALL map its `errorMessage` to a code in E4 (a reference-allele mismatch → `REF_MISMATCH`), and IF the message matches no known pattern, THEN return `UPSTREAM_ERROR` with the message quoted (X4). WHEN a batch item fails with an `errorMessage` of the form `Error from VEP for: <variant>`, which gives no cause, THE SERVER SHALL annotate that item alone once and map that result instead, within the batch's time budget (A13). IF three of these single annotations in one batch give `REF_MISMATCH`, THEN THE SERVER SHALL start no more of them (keeping the results of those already in flight), return the remaining such items as `UPSTREAM_ERROR` with the message quoted, and add a warning in `warnings[]` that the batch may be on the wrong build. (F4, F24)
- **E8** THE SERVER SHALL state in its server instructions and in the description of `annotate_variant` that it is for research use only and is not a diagnostic device.
- **E9** WHEN a lookup succeeds but finds nothing (no candidates from `find_variants`, no hotspots for a gene, no Pfam domains for a transcript), THE SERVER SHALL return an empty list with a note, not an error.

## 7. Upstream use

- **U1** THE SERVER SHALL annotate through `/annotation` endpoints and never call `/annotation/summary`. (F3, F5)
- **U2** THE SERVER SHALL cache `/version` responses for at most one hour and cache nothing else.

## 8. Untrusted input and output

Tool arguments come from an agent that may be carrying injected text, and upstream data flows back into that agent's context.

- **X1** THE SERVER SHALL validate every tool argument against its schema and the input formats in §4 before calling upstream, and SHALL build upstream URLs only from validated values, URL-encoded.
- **X2** THE SERVER SHALL return only the fields declared in each tool's `outputSchema`; unknown upstream fields are dropped.
- **X3** THE SERVER SHALL cap each free-text field taken from upstream (e.g. `errorMessage`, ClinVar's conflicting-classification breakdown, Pfam descriptions) at 500 characters and remove control characters from it.
- **X4** WHEN an error message includes upstream text, THE SERVER SHALL quote it as upstream data, separate from the server's own message.
- **X5** THE SERVER SHALL NOT write variant contents, tool arguments or user identities to logs, traces, observability spans or error reports.

## 9. Configuration and transports

| Variable | Default |
|---|---|
| `GENOME_NEXUS_DEFAULT_BUILD` | `GRCh37` (`GRCh37` or `GRCh38`) |
| `GENOME_NEXUS_BASE_URL_GRCH37` | `https://www.genomenexus.org` (`disabled` turns the build off) |
| `GENOME_NEXUS_BASE_URL_GRCH38` | `https://grch38.genomenexus.org` (`disabled` turns the build off) |
| `GENOME_NEXUS_DEFAULT_ISOFORM` | `mskcc` (`mskcc` or `uniprot`) |
| `GENOME_NEXUS_TIMEOUT_MS` | `30000` (per upstream request) |
| `GENOME_NEXUS_CALL_TIMEOUT_MS` | `60000` (per tool call, E5b) |
| `GENOME_NEXUS_BATCH_MAX` | `200` |
| `GENOME_NEXUS_BATCH_TIMEOUT_MS` | `60000` |
| `GENOME_NEXUS_UPSTREAM_CONCURRENCY` | `4` |

- **C1** IF a configuration value is invalid (e.g. `GENOME_NEXUS_DEFAULT_BUILD=hg19`, a non-numeric timeout, a malformed URL), THEN THE SERVER SHALL refuse to start, naming the variable and the accepted values.
- **C2** WHILE running over stdio, THE SERVER SHALL write only protocol messages to stdout and all logging to stderr.

**Streamable HTTP** (criteria for the hosted release; not released in the first stdio version):
- **H1** WHERE the HTTP transport is enabled, THE SERVER SHALL serve MCP at `/mcp`. An optional `?build=` parameter, validated like `GENOME_NEXUS_DEFAULT_BUILD`, SHALL set only the default build of B3 and SHALL NOT satisfy B2.
- **H2** WHERE the HTTP transport is enabled, THE SERVER SHALL cap upstream requests across all clients at a configured global concurrency, and apply a per-client rate limit **[open Q3]**, returning `RATE_LIMITED` with the number of seconds after which to retry.
- **H3** WHERE the HTTP transport is enabled, THE SERVER SHALL reject requests whose `Origin` header is present and not an allowed origin, and WHERE it is bound to localhost, SHALL also reject requests whose `Host` header isn't an allowed host (DNS-rebinding protection).
- **H4** WHERE the HTTP transport is enabled, THE SERVER SHALL serve a health endpoint reporting each build's reachability, and report a degraded build there rather than failing calls to the other build.
- **H5** WHERE the HTTP transport is enabled, THE SERVER SHALL write logs as JSON to stdout with tool, build, latency and status only (X5).

## 10. Release

- **R1** THE SERVER SHALL be published to npm as `@genome-nexus/mcp` and run with `npx @genome-nexus/mcp`.
- **R2** THE PACKAGE'S README SHALL state that queries are forwarded to the public Genome Nexus instances and that sensitive data calls for a self-hosted instance.

## 11. Open questions

| # | Question | Recommendation | Needed by |
|---|---|---|---|
| Q2 | Who owns and hosts the hosted instance, at which hostname, with anonymous access or tokens? | Anonymous with rate limits to start | HTTP release |
| Q3 | What identity do hosted rate limits use? Stateless SDK mode has no MCP session IDs, and connector traffic shares infrastructure addresses, so per-IP limits don't work. | Decide with Q2 | HTTP release |
| Q4 | Rate limits and terms of use for the public Genome Nexus instances | Ask the Genome Nexus operators | HTTP release |
| Q5 | Which upstream source can suggest gene symbols or transcript IDs for I7? | **Answered at G2 (#14):** none. Upstream resolves synonyms but has no fuzzy match, so I7 returns no suggestions (F23). | G2 |
| Q6 | Does upstream leave out the `ptms` block for every variant with no protein position (intronic, splice), and the `mutation_assessor` block exactly when it has no score, on both builds? A4's none-found exceptions rest on this ([#48](https://github.com/genome-nexus/genome-nexus-mcp/issues/48)). | **Answered by recordings (#48):** no, on both builds. Upstream sends `ptms` for the TP53 intronic, splice, nonsense, synonymous, in-frame deletion, frameshift, start-lost and missense variants recorded, and leaves it out for an intergenic variant (no transcript). It leaves `mutation_assessor` out for the intronic, splice, nonsense, synonymous, in-frame deletion, frameshift, start-lost and intergenic variants recorded, which Mutation Assessor doesn't score, but also for BRAF V600E on GRCh38, which it scores on GRCh37. So a missing `ptms` block with a transcript, and a missing `mutation_assessor` block for a missense change or one with no classification, are unavailable (A4). | M3 |

**Before the first release (G4):** secure the `genome-nexus` npm org for R1.

**Deferred:** OncoKB data with a user-supplied token (v1.1 candidate; F11), with credential redaction in logs; tagging eval traffic on a hosted instance.

## 12. Decisions behind this spec

Made in the G1 interview (session, 2026-12-10): all three users count equally; the build is required for coordinate inputs and defaults to GRCh37 otherwise; default isoform `mskcc`; all six input formats; seven curated tools; one workflow skill over MCP, with file upload and download out of v1; core annotation by default with enrichments opt-in; work around and disclose the GRCh38 upstream bugs; stdio first with HTTP criteria in the spec; npm name `@genome-nexus/mcp`; allowlisted output with capped free text; batch limit 200, configurable; OncoKB as a link only; for a gene plus a protein change with several genomic candidates, protein-level facts plus the candidate list (I4); an rsID with several alternate alleles is ambiguous too, with one candidate per allele (I6; decided in session after F22), and an rsID insertion's positions are converted from VEP's convention to §4's (I6; decided in session on 2026-12-13, https://claude.ai/code/session_01NZwWQxctxkc3MerAVrMEr2, #60); a hotspot cross-check match is confirmed only on GRCh37 in the annotated transcript's own numbering, and possible otherwise (A5); and, decided in session on #28 after G1: ClinVar returns what Genome Nexus serves plus a link to the ClinVar page (A3), and protein numbering is compared with upstream's default transcript, or with `mskcc` when `uniprot` is selected (A8, A16); and, decided in session on 2026-12-10: SIGNAL is left out of `include` until its terms allow redistribution ([#28](https://github.com/genome-nexus/genome-nexus-mcp/issues/28#issuecomment-7588246068)); and, decided in session on 2026-12-13 (https://claude.ai/code/session_01NZwWQxctxkc3MerAVrMEr2), from #58's review: a change given on a transcript or protein ID that upstream can't resolve to one nucleotide change is `NOT_FOUND`, asking for the gene and change or a genomic HGVS, rather than searched from a gene looked up for the protein (I4a); and, decided in session on 2026-12-14 (https://claude.ai/code/session_01NZwWQxctxkc3MerAVrMEr2), for T3.4: A5's cross-check matches a hotspot by position and mutation type as upstream's annotation does, plus the reference amino acid, since position and reference amino acid alone would report a synonymous change at a hotspot residue (BRAF p.V600=) as a hotspot ([#67](https://github.com/genome-nexus/genome-nexus-mcp/issues/67)); and a failed or late cross-check request leaves the annotation intact, with hotspots unavailable, as A8 does for its reference request, rather than failing the call ([#69](https://github.com/genome-nexus/genome-nexus-mcp/pull/69) review round 3).
