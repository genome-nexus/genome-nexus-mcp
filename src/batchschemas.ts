// annotate_variants_batch's description, input and output schemas (A10–A14), kept apart from schemas.ts for its length.
import * as z from 'zod';
import { BUILDS, ISOFORMS } from './config.js';
import { ERROR_CODES } from './errors.js';
import { RESEARCH_USE, WRONG_BUILD } from './meta.js';
import { annotateVariantInput, annotateVariantOutput, nullableString, withoutDialect } from './schemas.js';

export const ANNOTATE_VARIANTS_BATCH_DESCRIPTION = [
  'Annotate a list of human variants in one call: one row per variant, in the order given, each with its own status and error, so one bad variant does not fail the others. Each row holds what annotate_variant returns for it; provenance is given once for the call.',
  RESEARCH_USE,
  `Takes the same inputs and options as annotate_variant, for every variant in the list. genome_build applies to the whole list and is needed for genomic HGVS, chromosome,start,end,ref,alt and rsID rows (${WRONG_BUILD}). A row that fails with REF_MISMATCH gets no check on the other build; a warning says when the batch may be on the wrong build.`,
  'Whole files (MAF, VCF) belong in the Genome Nexus annotation pipeline (genome-nexus-annotation-pipeline on GitHub), not this tool.',
  'Read warnings[] and each row\'s annotation.warnings before interpreting the result.',
].join(' ');

const options = annotateVariantInput.omit({ variant: true }).shape;

export const annotateVariantsBatchInput = z.strictObject(
  {
    variants: z
      .array(z.string({ error: 'each item of variants must be a string, e.g. "7:g.140453136A>T".' }), {
        error: 'variants must be a list of variants, e.g. ["7:g.140453136A>T", "BRAF V600E"].',
      })
      .describe(`The variants, in any of annotate_variant's input formats, mixed as needed; at most the server's batch limit (200 unless configured otherwise).`),
    ...options,
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; annotate_variants_batch takes variants, genome_build, isoform_source, transcripts and include.`
        : undefined,
  },
);

export const annotateVariantsBatchAdvertisedInput = z
  .looseObject({})
  .meta(withoutDialect(z.toJSONSchema(annotateVariantsBatchInput, { io: 'input', target: 'draft-7' })));

const dataSources = annotateVariantOutput.shape.provenance.shape.data_sources;

export const annotateVariantsBatchOutput = z.object({
  rows: z
    .array(
      z.object({
        index: z.number().describe('The variant\'s position in variants, from 0.'),
        input: z.string(),
        status: z.enum(['annotated', 'needs_disambiguation', 'error']),
        error: z
          .object({
            code: z.enum(ERROR_CODES),
            message: z.string(),
            upstream_text: nullableString.describe('Upstream\'s own message, quoted as data; null when there is none.'),
          })
          .nullable()
          .describe('Set when status is "error".'),
        annotation: annotateVariantOutput.omit({ provenance: true }).nullable().describe('What annotate_variant returns for this variant, without provenance; null for an error.'),
        transcript_id: nullableString.describe('The transcript this row was annotated on; null for an error.'),
        data_sources: dataSources.describe('The sources of this row\'s data.'),
      }),
    )
    .describe('One row per variant, in input order.'),
  warnings: z.array(z.string()).describe('Warnings about the batch as a whole. Read these, and each row\'s annotation.warnings.'),
  provenance: z.object({
    build: z.enum(BUILDS),
    build_defaulted: z.boolean(),
    upstream_host: z.string(),
    genome_nexus_version: nullableString,
    isoform_source: z.enum(ISOFORMS),
    data_notes: z.array(z.string()),
    data_sources: dataSources.describe('Each source of data in any row, with the version upstream reports (null when it reports none) and a URL for its licence.'),
  }),
});
