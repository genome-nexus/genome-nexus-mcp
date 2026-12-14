// Input and output schemas of the tools (spec §5, X1, X2).
import * as z from 'zod';
import { BUILDS, ISOFORMS } from './config.js';
import { ERROR_CODES } from './errors.js';
import { INCLUDES } from './enrich.js';
import { ENTREZ_ID } from './genelookup.js';
import { GENE_SYMBOL } from './input.js';

const BUILD = z
  .enum(BUILDS, { error: 'genome_build must be "GRCh37" or "GRCh38".' })
  .describe(
    'Genome build: "GRCh37" (hg19) or "GRCh38" (hg38). Required for genomic HGVS and chromosome,start,end,ref,alt input; confirm it with the user when the variant\'s source does not state it. For a gene and change it defaults to the server\'s default build.',
  );

const ISOFORM = z
  .enum(ISOFORMS, { error: 'isoform_source must be "mskcc" or "uniprot".' })
  .describe(
    'Which transcript defines the protein change: "mskcc" (default unless configured otherwise) or "uniprot". Protein numbering can differ between transcripts: on GRCh38, BRAF V600E on the mskcc transcript is V640E on ENST00000288602.',
  );

export const annotateVariantInput = z.strictObject(
  {
    variant: z
      .string({ error: 'variant must be a string, e.g. "7:g.140453136A>T".' })
      .describe(
        'One variant, as genomic HGVS (7:g.140453136A>T; a chr prefix is allowed), chromosome,start,end,ref,alt (7,140453136,140453136,A,T or 7:140453136 A>T; - for an empty allele), a dbSNP rsID (rs113488022), a gene and a protein or cDNA change (BRAF V600E, TP53 p.R273H, KRAS c.35G>A), or a change on a transcript (ENST00000288602:c.1799T>A, NM_004333:c.1799T>A, ENSP00000288602:p.Val600Glu).',
      ),
    genome_build: BUILD.optional(),
    isoform_source: ISOFORM.optional(),
    transcripts: z
      .enum(['selected', 'all'], { error: 'transcripts must be "selected" or "all".' })
      .optional()
      .describe('"selected" (default) returns the selected transcript only; "all" adds one row per transcript.'),
    include: z
      .array(z.enum(INCLUDES, { error: `include takes ${INCLUDES.map((i) => `"${i}"`).join(', ')}.` }), {
        error: 'include must be a list, e.g. ["clinvar"].',
      })
      .optional()
      .describe(
        'Extra data to add, none by default. "clinvar": what clinical significance (e.g. pathogenic) has ClinVar recorded for it? (mostly germline classifications, not somatic oncogenicity; clinical significance, conflicting classifications, variation ID and a link to its ClinVar page). "hotspots": is it a cancer hotspot? (hotspot residue, type and tumour count). "population_frequency": how common is it in the general population? (gnomAD exome and genome allele frequencies). "ptms": does it hit a post-translational modification site? (PTMs at the affected residue). "mutation_assessor": how damaging is the protein change predicted to be? (Mutation Assessor score and impact).',
      ),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; this version takes variant, genome_build, isoform_source, transcripts and include.`
        : undefined,
  },
);

/**
 * What the tool registers: the JSON Schema of `annotateVariantInput` for `tools/list`, over a
 * schema that accepts any object. The handler then validates with `annotateVariantInput`, so a bad
 * argument comes back as the server's own `INVALID_INPUT` error, code first (E4), rather than
 * wrapped in the SDK's validation message.
 */
export const annotateVariantAdvertisedInput = z.looseObject({}).meta(withoutDialect(z.toJSONSchema(annotateVariantInput, { io: 'input', target: 'draft-7' })));

export function withoutDialect(schema: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...schema };
  delete rest['$schema'];
  return rest;
}

export const nullableString = z.string().nullable();
const hotspotHit = z.object({
  transcript_id: nullableString.describe("The transcript the hit is keyed to; its residue numbering can differ from the selected transcript's."),
  residue: nullableString,
  type: nullableString.describe('e.g. "single residue", "in-frame indel", or "3d" for a 3D Hotspots cluster.'),
  tumor_count: z.number().nullable(),
  version: nullableString.describe('Version of the hotspot data the hit comes from.'),
});
const unavailable = z.object({ status: z.literal('unavailable').describe('This enrichment could not be checked for this call (see warnings); this does not mean no record.') });
const prediction = z.object({ score: z.number().nullable(), prediction: nullableString });
const frequency = z.object({ allele_frequency: z.number().nullable(), allele_count: z.number().nullable(), allele_number: z.number().nullable() });

export const annotateVariantOutput = z.object({
  status: z
    .enum(['annotated', 'needs_disambiguation'])
    .describe('needs_disambiguation: the protein change is caused by several genomic variants, or the rsID has several alternate alleles, listed in candidates; the other fields are those they all share. Not an error.'),
  candidates: z
    .array(
      z.object({
        hgvsg: nullableString.describe('Null for an rsID\'s alleles, which are not annotated.'),
        input: z.string().describe('Pass this as variant to annotate the candidate.'),
        chromosome: nullableString,
        start: z.number().int().nullable(),
        end: z.number().int().nullable(),
        ref: nullableString,
        alt: nullableString,
        hgvsc: nullableString,
        consequence: nullableString.describe('On the selected transcript.'),
        protein_change: nullableString.describe('On the selected transcript; null when upstream gives no HGVS p. for it (e.g. a splice-site or intronic change): see hgvsc and consequence.'),
      }),
    )
    .optional()
    .describe('With needs_disambiguation, each genomic variant that causes the change, or each alternate allele of the rsID; annotate one by its input.'),
  variant: z.object({
    hgvsg: nullableString.describe(
      'Genomic HGVS. For a change given on a gene or transcript, built from the location and verified by annotating it; null when that change is not a single-nucleotide change, or upstream gives no location for it.',
    ),
    chromosome: nullableString,
    start: z.number().int().nullable(),
    end: z.number().int().nullable(),
    ref: nullableString.describe('Reference allele; "-" when empty.'),
    alt: nullableString.describe('Alternate allele; "-" when empty.'),
    type: nullableString.describe('Variant type, e.g. SNP, DEL, INS.'),
  }),
  gene: z.object({ symbol: nullableString, entrez_id: nullableString }),
  transcript: z
    .object({
      transcript_id: nullableString,
      refseq_id: nullableString,
      hgvsc: nullableString,
      hgvsp: nullableString,
      protein_change: nullableString.describe('Short protein change, e.g. p.V600E, on this transcript.'),
      consequence: nullableString,
      variant_classification: nullableString,
      exon: nullableString,
    })
    .describe('The selected transcript, from the isoform source in provenance.'),
  predictions: z.object({ sift: prediction, polyphen: prediction, alphamissense: prediction }),
  transcripts: z
    .array(
      z.object({
        transcript_id: z.string(),
        protein_change: nullableString,
        consequence: nullableString,
        selected: z.boolean(),
      }),
    )
    .optional()
    .describe('One row per transcript, when transcripts is "all".'),
  oncokb_link: z
    .object({ url: z.string(), label: z.string() })
    .optional()
    .describe('External link to the alteration on oncokb.org; no OncoKB data is included.'),
  enrichments: z
    .object({
      clinvar: z
        .discriminatedUnion('status', [
          z.object({
            status: z.literal('found'),
            clinical_significance: nullableString,
            conflicting_classifications: nullableString.describe('Counts per classification, when ClinVar\'s submitters disagree.'),
            variation_id: nullableString,
            link: z.object({ url: z.string(), label: z.string() }).optional().describe('External link to the ClinVar variation page.'),
            note: z.string(),
          }),
          z.object({ status: z.literal('none_found').describe('ClinVar has no record of this variant.') }),
          unavailable,
        ])
        .optional(),
      hotspots: z
        .discriminatedUnion('status', [
          z.object({
            status: z.literal('found'),
            hits: z.array(hotspotHit),
            found_by: z
              .literal('cross_check')
              .optional()
              .describe("Present when upstream's own hotspot annotation found none and the cross-check across the gene's transcripts found it on the transcript this variant was annotated on (GRCh37 only)."),
          }),
          z.object({
            status: z
              .literal('possible')
              .describe("Upstream's own annotation found none, but the cross-check matched a hotspot keyed to another transcript, in another numbering, or on GRCh38: not confirmed; see the warning."),
            hits: z.array(hotspotHit),
            found_by: z.literal('cross_check'),
          }),
          z.object({ status: z.literal('none_found') }),
          unavailable,
        ])
        .optional(),
      population_frequency: z
        .discriminatedUnion('status', [
          z.object({ status: z.literal('found'), gnomad_exome: frequency.nullable(), gnomad_genome: frequency.nullable() }),
          z.object({ status: z.literal('none_found').describe('gnomAD has no record of this variant.') }),
          unavailable,
        ])
        .optional(),
      ptms: z
        .discriminatedUnion('status', [
          z.object({
            status: z.literal('found'),
            ptms: z.array(
              z.object({
                type: nullableString,
                position: z.number().nullable().describe('UniProt position of the modified residue.'),
                uniprot_accession: nullableString,
                pubmed_ids: z.array(z.string()),
              }),
            ),
          }),
          z.object({ status: z.literal('none_found') }),
          unavailable,
        ])
        .optional()
        .describe('Post-translational modifications at the affected residue only.'),
      mutation_assessor: z
        .discriminatedUnion('status', [
          z.object({
            status: z.literal('found'),
            score: z.number().nullable(),
            impact: nullableString,
            protein_change: nullableString.describe('The protein change Mutation Assessor scored, in its UniProt numbering.'),
          }),
          z.object({ status: z.literal('none_found') }),
          unavailable,
        ])
        .optional(),
    })
    .optional()
    .describe('The data asked for with include.'),
  warnings: z.array(z.string()).describe('Read these before interpreting the result.'),
  provenance: z.object({
    build: z.enum(BUILDS),
    build_defaulted: z.boolean(),
    upstream_host: z.string(),
    genome_nexus_version: nullableString,
    transcript_id: nullableString,
    isoform_source: z.enum(ISOFORMS),
    data_notes: z.array(z.string()),
    data_sources: z
      .array(z.object({ source: z.string(), version: nullableString, licence_url: z.string() }))
      .describe(
        'Each source of data in this response, with the version upstream reports (null when it reports none) and a URL for its licence; where a source publishes no licence, its terms or home page.',
      ),
  }),
});

export const getServerInfoInput = z.strictObject(
  {
    genome_build: z
      .enum(BUILDS, { error: 'genome_build must be "GRCh37" or "GRCh38".' })
      .optional()
      .describe('The build to report on: "GRCh37" (hg19) or "GRCh38" (hg38). Both when absent.'),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; get_server_info takes only genome_build.`
        : undefined,
  },
);

export const getServerInfoAdvertisedInput = z.looseObject({}).meta(withoutDialect(z.toJSONSchema(getServerInfoInput, { io: 'input', target: 'draft-7' })));

export const getServerInfoOutput = z.object({
  builds: z.array(
    z.object({
      build: z.enum(BUILDS),
      build_defaulted: z.boolean().describe('Always false: with no genome_build, every build is reported.'),
      status: z
        .enum(['reachable', 'unreachable', 'disabled'])
        .describe('disabled: turned off on this server. unreachable: Genome Nexus for this build did not answer usably (no answer, an error status or a non-JSON answer); error says how.'),
      upstream_host: nullableString,
      error: z.object({ code: z.enum(ERROR_CODES), message: z.string() }).nullable(),
      genome_nexus_version: nullableString,
      vep: z
        .object({ server_version: nullableString, cache_version: nullableString })
        .nullable()
        .describe('The VEP versions upstream reports (each null when it reports none); null when the build is not reachable or upstream reports no VEP block.'),
      data_sources: z
        .array(z.object({ id: nullableString, source: z.string(), version: nullableString, licence_url: nullableString, url: nullableString }))
        .nullable()
        .describe(
          "null when the build is not reachable, or when it lists no sources: which it serves is then unknown, not none. Otherwise every data source upstream lists for this build, with its version (null when it reports none); licence_url, the URL of its licence or terms, where this server lists the source (else null); and url, the link upstream gives for it, unchecked.",
        ),
      data_notes: z.array(z.string()),
    }),
  ),
  warnings: z.array(z.string()).describe('Read these before interpreting the result.'),
});

export const getCancerHotspotsInput = z.strictObject(
  {
    gene: z
      .string({ error: 'gene must be a string, e.g. "BRAF".' })
      .regex(GENE_SYMBOL, { error: 'gene must be an HGNC gene symbol, e.g. "BRAF".' })
      .describe('HGNC gene symbol, e.g. "BRAF". Synonyms are resolved to the official symbol.'),
    genome_build: z
      .enum(BUILDS, { error: 'genome_build must be "GRCh37" or "GRCh38".' })
      .optional()
      .describe('Genome build: "GRCh37" (hg19) or "GRCh38" (hg38). Defaults to the server\'s default build.'),
    isoform_source: ISOFORM.optional(),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; get_cancer_hotspots takes gene, genome_build and isoform_source.`
        : undefined,
  },
);

export const getCancerHotspotsAdvertisedInput = z
  .looseObject({})
  .meta(withoutDialect(z.toJSONSchema(getCancerHotspotsInput, { io: 'input', target: 'draft-7' })));

export const getCancerHotspotsOutput = z.object({
  gene: z.string().describe('The official gene symbol.'),
  hotspots: z.array(
    hotspotHit.extend({
      numbering_note: nullableString.describe(
        "Set when this hotspot's residue numbering may differ from the selected transcript's: it is keyed to another transcript, or the build is GRCh38.",
      ),
    }),
  ),
  note: nullableString.describe('Set when no hotspot was found: an empty list is a result, not an error.'),
  warnings: z.array(z.string()).describe('Read these before interpreting the result.'),
  provenance: z.object({
    build: z.enum(BUILDS),
    build_defaulted: z.boolean(),
    upstream_host: z.string(),
    genome_nexus_version: nullableString,
    transcript_id: z.string().describe("The selected isoform source's transcript for the gene."),
    isoform_source: z.enum(ISOFORMS),
    data_notes: z.array(z.string()),
    data_sources: z
      .array(z.object({ source: z.string(), version: nullableString, licence_url: z.string() }))
      .describe('Each source of data in this response, with the version upstream reports (null when it reports none) and a URL for its licence.'),
  }),
});

export const lookupGeneInput = z.strictObject(
  {
    gene: z
      .string({ error: 'gene must be a string, e.g. "BRAF" or "673".' })
      .regex(new RegExp(`^(?:${GENE_SYMBOL.source.slice(1, -1)}|${ENTREZ_ID.source.slice(1, -1)})$`), {
        error: 'gene must be an HGNC gene symbol, e.g. "BRAF", or an Entrez gene ID, e.g. "673".',
      })
      .describe('HGNC gene symbol, e.g. "BRAF", or Entrez gene ID, e.g. "673". Synonyms are resolved to the official symbol.'),
    genome_build: z
      .enum(BUILDS, { error: 'genome_build must be "GRCh37" or "GRCh38".' })
      .optional()
      .describe('Genome build: "GRCh37" (hg19) or "GRCh38" (hg38). Defaults to the server\'s default build.'),
    isoform_source: z
      .enum(ISOFORMS, { error: 'isoform_source must be "mskcc" or "uniprot".' })
      .optional()
      .describe('Which isoform source picks the gene\'s transcript: "mskcc" (default unless configured otherwise) or "uniprot". The other source\'s transcript is returned too when it differs.'),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; lookup_gene takes gene, genome_build and isoform_source.`
        : undefined,
  },
);

export const lookupGeneAdvertisedInput = z.looseObject({}).meta(withoutDialect(z.toJSONSchema(lookupGeneInput, { io: 'input', target: 'draft-7' })));

const transcriptInfo = {
  transcript_id: z.string(),
  protein_id: nullableString,
  refseq_mrna_id: nullableString.describe('The RefSeq mRNA ID upstream maps the transcript to; upstream often gives it without a version, on both builds.'),
  protein_length: z.number().nullable().describe('In amino acids.'),
};

export const lookupGeneOutput = z.object({
  gene: z.object({ symbol: z.string().describe('The official HGNC symbol.'), entrez_gene_id: nullableString, ensembl_gene_id: nullableString }),
  transcript: z.object(transcriptInfo).describe("The selected isoform source's transcript for the gene."),
  reference_transcript: z
    .object({ ...transcriptInfo, isoform_source: z.enum(ISOFORMS), note: z.string() })
    .nullable()
    .describe(
      "The other isoform source's transcript (uniprot, upstream's default, or mskcc when uniprot is selected), when it differs from the selected one: protein positions on it may be numbered differently. null when it is the same transcript, or when its lookup failed (a warning then says so).",
    ),
  warnings: z.array(z.string()).describe('Read these before interpreting the result.'),
  provenance: z.object({
    build: z.enum(BUILDS),
    build_defaulted: z.boolean(),
    upstream_host: z.string(),
    genome_nexus_version: nullableString,
    transcript_id: z.string().describe("The selected isoform source's transcript for the gene."),
    isoform_source: z.enum(ISOFORMS),
    data_notes: z.array(z.string()),
    data_sources: z
      .array(z.object({ source: z.string(), version: nullableString, licence_url: z.string() }))
      .describe('Each source of data in this response, with the version upstream reports (null when it reports none) and a URL for its licence.'),
  }),
});
