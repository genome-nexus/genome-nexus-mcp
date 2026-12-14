// get_protein_domains's input and output schemas (A17), kept apart from schemas.ts for its length.
import * as z from 'zod';
import { BUILDS, ISOFORMS } from './config.js';
import { ENST_ID } from './domains.js';
import { GENE_SYMBOL } from './input.js';
import { nullableString, withoutDialect } from './schemas.js';

const proteinDomainsShape = z.strictObject(
  {
    gene: z
      .string({ error: 'gene must be a string, e.g. "BRAF".' })
      .regex(GENE_SYMBOL, { error: 'gene must be an HGNC gene symbol, e.g. "BRAF".' })
      .optional()
      .describe('HGNC gene symbol, e.g. "BRAF": the isoform source\'s transcript for it is used. Give gene or transcript_id, not both.'),
    transcript_id: z
      .string({ error: 'transcript_id must be a string, e.g. "ENST00000288602".' })
      .regex(ENST_ID, { error: 'transcript_id must be an Ensembl transcript ID, e.g. "ENST00000288602".' })
      .optional()
      .describe('Ensembl transcript ID, e.g. "ENST00000288602"; a version is dropped. Give gene or transcript_id, not both.'),
    genome_build: z
      .enum(BUILDS, { error: 'genome_build must be "GRCh37" or "GRCh38".' })
      .optional()
      .describe('Genome build: "GRCh37" (hg19) or "GRCh38" (hg38). Defaults to the server\'s default build.'),
    isoform_source: z
      .enum(ISOFORMS, { error: 'isoform_source must be "mskcc" or "uniprot".' })
      .optional()
      .describe('With gene, which isoform source picks the transcript: "mskcc" (default unless configured otherwise) or "uniprot". Leave it out with transcript_id.'),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown argument ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}; get_protein_domains takes gene or transcript_id, genome_build and isoform_source.`
        : undefined,
  },
);

export const getProteinDomainsInput = proteinDomainsShape.superRefine((args, ctx) => {
  if ((args.gene === undefined) === (args.transcript_id === undefined)) ctx.addIssue({ code: 'custom', message: 'Give gene or transcript_id, not both and not neither.' });
  else if (args.transcript_id !== undefined && args.isoform_source !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'isoform_source picks the transcript for a gene; leave it out with transcript_id.' });
  }
});

export const getProteinDomainsAdvertisedInput = z
  .looseObject({})
  .meta(withoutDialect(z.toJSONSchema(proteinDomainsShape, { io: 'input', target: 'draft-7' })));

export const getProteinDomainsOutput = z.object({
  gene: nullableString.describe('The official gene symbol on the transcript record.'),
  transcript_id: z.string(),
  protein_id: nullableString,
  protein_length: z.number().nullable().describe('In amino acids.'),
  domains: z
    .array(
      z.object({
        accession: z.string().describe('Pfam accession, e.g. PF07714.'),
        name: nullableString.describe("Pfam's short name; null when the Pfam endpoint has no entry for the accession (a warning says so)."),
        description: nullableString,
        start: z.number().nullable().describe("First residue, in this transcript's protein numbering."),
        end: z.number().nullable().describe('Last residue.'),
      }),
    )
    .nullable()
    .describe('By start. Empty, with a note, when the transcript has no domains; null when upstream gave no domain list for a protein-coding transcript (unavailable, with a warning).'),
  note: nullableString.describe('Set when the transcript has no domains: an empty list is a result, not an error.'),
  warnings: z.array(z.string()).describe('Read these before interpreting the result.'),
  provenance: z.object({
    build: z.enum(BUILDS),
    build_defaulted: z.boolean(),
    upstream_host: z.string(),
    genome_nexus_version: nullableString,
    transcript_id: z.string().describe('The transcript the domains are for.'),
    isoform_source: z.enum(ISOFORMS).nullable().describe('The isoform source that picked the transcript; null when transcript_id was given.'),
    data_notes: z.array(z.string()),
    data_sources: z
      .array(z.object({ source: z.string(), version: nullableString, licence_url: z.string() }))
      .describe('Each source of data in this response, with the version upstream reports (null when it reports none) and a URL for its licence.'),
  }),
});
