// find_variants's input and output schemas (A15), kept apart from schemas.ts for its length.
import * as z from 'zod';
import { BUILDS, ISOFORMS } from './config.js';
import { nullableString, withoutDialect } from './schemas.js';

export const findVariantsInput = z.strictObject(
  {
    query: z
      .string({ error: 'query must be a string, e.g. "BRAF V600E".' })
      .describe('A gene and a protein or cDNA change, e.g. "BRAF V600E", "TP53 p.R273H" or "KRAS c.35G>A".'),
    genome_build: z
      .enum(BUILDS, { error: 'genome_build must be "GRCh37" or "GRCh38".' })
      .optional()
      .describe('Genome build: "GRCh37" (hg19) or "GRCh38" (hg38). Defaults to the server\'s default build.'),
    isoform_source: z
      .enum(ISOFORMS, { error: 'isoform_source must be "mskcc" or "uniprot".' })
      .optional()
      .describe(
        'Which isoform source\'s transcript the change is read on: "mskcc" (default unless configured otherwise) or "uniprot". Protein numbering can differ between transcripts: on GRCh38, BRAF V600E on the mskcc transcript is V640E on ENST00000288602.',
      ),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; find_variants takes query, genome_build and isoform_source.`
        : undefined,
  },
);

export const findVariantsAdvertisedInput = z.looseObject({}).meta(withoutDialect(z.toJSONSchema(findVariantsInput, { io: 'input', target: 'draft-7' })));

export const findVariantsOutput = z.object({
  query: z.string(),
  gene: z.string().describe('The official gene symbol.'),
  candidates: z
    .array(
      z.object({
        hgvsg: nullableString.describe('Genomic HGVS, verified by annotating it; null for a change that is not a single-nucleotide change (a warning says so).'),
        chromosome: nullableString,
        start: z.number().nullable(),
        end: z.number().nullable(),
        ref: nullableString.describe('null on GRCh38 for a change that is not a single-nucleotide change, whose alleles upstream may give on the transcript strand.'),
        alt: nullableString,
        transcript_id: z.string().describe('The transcript the change was read on.'),
        hgvsc: nullableString,
        protein_change: nullableString,
      }),
    )
    .describe('Every genomic variant found that causes the change on the selected transcript. Empty, with a note, when none was found.'),
  found_by: z
    .enum(['transcript', 'search'])
    .nullable()
    .describe('"transcript" when upstream resolved the change on the selected transcript; "search" when Genome Nexus search found the candidates; null when none was found.'),
  note: nullableString.describe('Set when no candidate was found: an empty list is a result, not an error.'),
  warnings: z.array(z.string()).describe('Read these before using the candidates.'),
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
