// Input and output schemas of annotate_variant (spec §5, X1, X2). Input errors are worded as
// INVALID_INPUT (E4), since the SDK returns a schema failure to the caller as its message.
import * as z from 'zod';
import { BUILDS, ISOFORMS } from './config.js';

const invalid = (message: string) => `INVALID_INPUT: ${message}`;

const BUILD = z
  .enum(BUILDS, { error: invalid('genome_build must be "GRCh37" or "GRCh38".') })
  .describe(
    'Genome build of the coordinates: "GRCh37" (hg19) or "GRCh38" (hg38). Required for genomic HGVS and chromosome,start,end,ref,alt input. Confirm it with the user when the variant\'s source does not state it.',
  );

const ISOFORM = z
  .enum(ISOFORMS, { error: invalid('isoform_source must be "mskcc" or "uniprot".') })
  .describe(
    'Which transcript defines the protein change: "mskcc" (default unless configured otherwise) or "uniprot". Protein numbering can differ between them, e.g. BRAF V600E is V640E on the GRCh38 uniprot transcript.',
  );

export const annotateVariantInput = z.strictObject(
  {
    variant: z
      .string({ error: invalid('variant must be a string, e.g. "7:g.140453136A>T".') })
      .describe(
        'One variant, as genomic HGVS (7:g.140453136A>T; a chr prefix is allowed) or chromosome,start,end,ref,alt (7,140453136,140453136,A,T or 7:140453136 A>T; - for an empty allele).',
      ),
    genome_build: BUILD.optional(),
    isoform_source: ISOFORM.optional(),
    transcripts: z
      .enum(['selected', 'all'], { error: invalid('transcripts must be "selected" or "all".') })
      .optional()
      .describe('"selected" (default) returns the selected transcript only; "all" adds one row per transcript.'),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? invalid(
            `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; this version takes variant, genome_build, isoform_source and transcripts.`,
          )
        : undefined,
  },
);

const nullableString = z.string().nullable();
const prediction = z.object({ score: z.number().nullable(), prediction: nullableString });

export const annotateVariantOutput = z.object({
  status: z.literal('annotated'),
  variant: z.object({
    hgvsg: nullableString.describe('Genomic HGVS, when upstream reports it.'),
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
  warnings: z.array(z.string()).describe('Read these before interpreting the result.'),
  provenance: z.object({
    build: z.enum(BUILDS),
    build_defaulted: z.boolean(),
    upstream_host: z.string(),
    genome_nexus_version: nullableString,
    transcript_id: nullableString,
    isoform_source: z.enum(ISOFORMS),
    data_notes: z.array(z.string()),
  }),
});
