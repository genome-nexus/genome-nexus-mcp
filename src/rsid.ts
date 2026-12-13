// rsID input (I6, T3.3). Upstream's annotation summary for an rsID gives no ref or alt and picks one allele
// by itself (F19), so the alleles come from the top-level allele_string of /annotation/dbsnp/{rsid}
// (/annotation/{rsid} doesn't annotate rsIDs, #60). One alternate allele is annotated as coordinates;
// several give a needs_disambiguation row, with each allele's protein change on the selected transcript
// taken from the same response's transcript consequences, and none annotated.
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Annotation, AnnotateArgs } from './annotate.js';
import type { Build, Config, IsoformSource } from './config.js';
import { INCLUDES, dataSources, type Enrichments, type Include } from './enrich.js';
import { GnError } from './errors.js';
import { num, record, text } from './fields.js';
import { parseVariant, type VariantInput } from './input.js';
import { THREE } from './resolve.js';
import { GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';

export interface RsidAllele {
  /** §4's chromosome,start,end,ref,alt form, which the agent can pass back as input. */
  readonly input: string;
  readonly variant: VariantInput;
  readonly alt: string;
  readonly hgvsc: string | null;
  readonly proteinChange: string | null;
}

export interface RsidSite {
  readonly chromosome: string;
  readonly start: number;
  readonly end: number;
  readonly ref: string;
  readonly alleles: readonly RsidAllele[];
  readonly gene: string | null;
  readonly entrezId: string | null;
  readonly transcriptId: string | null;
  readonly refseqId: string | null;
}

const ALLELES = /^(?:[ACGTN]+|-)(?:\/(?:[ACGTN]+|-))*$/;
const ONE: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(THREE).map(([one, three]) => [three, one]));

/** HGVS p. in three-letter codes (`ENSP…:p.Val600Gly`) as the one-letter protein change (`p.V600G`). */
function shortChange(hgvsp: string | null): string | null {
  if (hgvsp === null) return null;
  const change = hgvsp.slice(hgvsp.indexOf(':') + 1);
  return change.replace(/Ter/g, '*').replace(/[A-Z][a-z]{2}/g, (code) => ONE[code] ?? code);
}

/** I6: the site and its alternate alleles, each checked against §4's coordinate format; errors as I6 and E7 say. */
async function rsidSite(client: GenomeNexusClient, build: Build, rsid: string, isoform: IsoformSource, deadline: Deadline): Promise<RsidSite> {
  const query = { isoformOverrideSource: isoform, fields: 'annotation_summary' };
  const body = record(await client.request(build, { path: path`/annotation/dbsnp/${rsid}`, query }, deadline));
  const message = text(body['errorMessage']);
  const upstream = message === null ? {} : { upstreamText: message };
  if (body['successfully_annotated'] !== true) {
    if (message?.startsWith('No variant found with ID') === true) throw new GnError('NOT_FOUND', `Genome Nexus on ${build} has no variant ${rsid}. Check the rsID and the build.`, upstream);
    throw new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) could not look up ${rsid}. Check the rsID and the build.`, upstream);
  }
  const raw = body['allele_string'];
  const alleles = typeof raw === 'string' ? raw.split('/') : [];
  const [ref, ...alts] = alleles;
  if (ref === undefined || alts.length === 0) throw new GnError('NOT_FOUND', `Genome Nexus on ${build} lists no alternate allele for ${rsid}, so there is no variant to annotate.`);
  const chromosome = text(body['seq_region_name']);
  let start = num(body['start']);
  let end = num(body['end']);
  // VEP's convention puts an insertion's start one after its end; §4 wants the two flanking positions.
  if (ref === '-' && start !== null && end !== null && start === end + 1) [start, end] = [end, start];
  const unusable = new GnError('UPSTREAM_ERROR', `Genome Nexus (${build}) gave ${rsid} a location or alleles that aren't a valid variant, so it is not annotated.`);
  if (typeof raw !== 'string' || !ALLELES.test(raw) || chromosome === null || start === null || end === null) throw unusable;

  const summary = record(record(body['annotation_summary'])['transcriptConsequenceSummary']);
  const transcriptId = text(summary['transcriptId']);
  const consequences = (Array.isArray(body['transcript_consequences']) ? body['transcript_consequences'] : []).map(record);
  const site = { chromosome, start, end, ref };
  return {
    ...site,
    alleles: alts.map((alt) => {
      const input = [chromosome, start, end, ref, alt].join(',');
      const variant = coordinatesOf(input, site, alt);
      if (variant === null) throw unusable;
      // VEP gives each allele's consequence per transcript, with the allele on the forward strand, as allele_string does.
      const c = consequences.find((t) => transcriptId !== null && text(t['transcript_id']) === transcriptId && t['variant_allele'] === alt);
      return { input, variant, alt, hgvsc: text(c?.['hgvsc']), proteinChange: shortChange(text(c?.['hgvsp'])) };
    }),
    gene: text(summary['hugoGeneSymbol']),
    entrezId: text(summary['entrezGeneId']),
    transcriptId,
    refseqId: text(summary['refSeq']),
  };
}

/** The values as §4's chromosome/start/end/ref/alt input, or null when they don't parse as exactly that. */
function coordinatesOf(input: string, site: { chromosome: string; start: number; end: number; ref: string }, alt: string): VariantInput | null {
  try {
    const v = parseVariant(input);
    return v.kind === 'coordinates' && v.start === site.start && v.end === site.end && v.ref === site.ref && v.alt === alt ? v : null;
  } catch {
    return null;
  }
}

/** I6: one alternate allele is annotated as chromosome/start/end/ref/alt input (`annotateAs`); several give a needs_disambiguation row. */
export async function fromRsid(
  client: GenomeNexusClient,
  config: Config,
  args: AnnotateArgs,
  rsid: string,
  build: Build,
  defaulted: boolean,
  deadline: Deadline,
  annotateAs: (variant: VariantInput) => Promise<Annotation>,
): Promise<Annotation> {
  const isoform = args.isoform_source ?? config.defaultIsoform;
  const site = await rsidSite(client, build, rsid, isoform, deadline);
  const [only] = site.alleles;
  if (only !== undefined && site.alleles.length === 1) {
    const a = await annotateAs(only.variant);
    return { ...a, warnings: [`${rsid} has one alternate allele on ${build}, so it is annotated as ${only.input}.`, ...a.warnings] };
  }
  const versionBody = await version(client, build, deadline);
  const includes = INCLUDES.filter((i) => args.include?.includes(i));
  return disambiguation(rsid, site, includes, args.transcripts === 'all', {
    build,
    build_defaulted: defaulted,
    upstream_host: upstreamHost(config, build),
    genome_nexus_version: versionOf(versionBody),
    transcript_id: site.transcriptId,
    isoform_source: isoform,
    data_notes: build === 'GRCh38' ? [GRCH38_NOTE] : [],
    data_sources: dataSources({ sift: false, polyphen: false, alphamissense: false }, null, [], versionBody),
  });
}

/** I6: several alternate alleles give a needs_disambiguation row; none of them is annotated. */
function disambiguation(
  rsid: string,
  site: RsidSite,
  includes: readonly Include[],
  allTranscripts: boolean,
  provenance: Annotation['provenance'],
): Annotation {
  const gene = site.gene === null ? '' : ` in ${site.gene}`;
  const warnings = [
    `${rsid} has ${site.alleles.length} alternate alleles on ${provenance.build}${gene}: ${site.alleles.map((a) => `${a.input} (${a.proteinChange ?? 'no protein change'})`).join(', ')}. Choose one and annotate it by its input: none is annotated here.`,
  ];
  if (includes.length > 0) warnings.push(`Enrichments depend on the allele, so ${includes.join(', ')} are unavailable here; annotate one candidate for them.`);
  if (allTranscripts) warnings.push('Transcript rows depend on the allele, so transcripts "all" is not given; annotate one candidate for it.');
  const none = { score: null, prediction: null };
  return {
    status: 'needs_disambiguation',
    candidates: site.alleles.map((a) => ({
      hgvsg: null,
      input: a.input,
      chromosome: site.chromosome,
      start: site.start,
      end: site.end,
      ref: site.ref,
      alt: a.alt,
      hgvsc: a.hgvsc,
      protein_change: a.proteinChange,
    })),
    variant: { hgvsg: null, chromosome: site.chromosome, start: site.start, end: site.end, ref: site.ref, alt: null, type: null },
    gene: { symbol: site.gene, entrez_id: site.entrezId },
    transcript: {
      transcript_id: site.transcriptId,
      refseq_id: site.refseqId,
      hgvsc: null,
      hgvsp: null,
      protein_change: null,
      consequence: null,
      variant_classification: null,
      exon: null,
    },
    predictions: { sift: none, polyphen: none, alphamissense: none },
    ...(includes.length === 0 ? {} : { enrichments: Object.fromEntries(includes.map((i) => [i, { status: 'unavailable' }])) as Enrichments }),
    warnings,
    provenance,
  };
}
