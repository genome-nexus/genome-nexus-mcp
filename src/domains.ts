// get_protein_domains (spec A17): the Pfam domains of a transcript, with ranges from the transcript record and
// names from the Pfam endpoint (F14). The transcript is the gene's isoform-source transcript
// (/ensembl/canonical-transcript/hgnc/{symbol}) or the one named (/ensembl/transcript/{id}, which answers an
// unknown ID with HTTP 200 and an empty body, and every versioned ID likewise, I7).
import { path, type Deadline, type GenomeNexusClient } from './client.js';
import type { Build, Config, IsoformSource } from './config.js';
import { domainSources, type DataSource } from './enrich.js';
import { GnError } from './errors.js';
import { num, record, text } from './fields.js';
import { GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';
import { canonicalTranscript } from './resolve.js';

export interface ProteinDomainsArgs {
  readonly gene?: string | undefined;
  readonly transcript_id?: string | undefined;
  readonly genome_build?: Build | undefined;
  readonly isoform_source?: IsoformSource | undefined;
}

export interface Domain {
  readonly accession: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly start: number | null;
  readonly end: number | null;
}

export interface ProteinDomainsResult {
  readonly gene: string | null;
  readonly transcript_id: string;
  readonly protein_id: string | null;
  readonly protein_length: number | null;
  /** null when the transcript record has a protein but no domain list: unavailable, not none. */
  readonly domains: readonly Domain[] | null;
  /** E9's note when the transcript has no domains; else null. */
  readonly note: string | null;
  readonly warnings: readonly string[];
  readonly provenance: {
    readonly build: Build;
    readonly build_defaulted: boolean;
    readonly upstream_host: string;
    readonly genome_nexus_version: string | null;
    /** E1: the transcript, as in the top-level `transcript_id`. */
    readonly transcript_id: string;
    /** null when a transcript ID was given: no isoform source picks it. */
    readonly isoform_source: IsoformSource | null;
    readonly data_notes: readonly string[];
    readonly data_sources: readonly DataSource[];
  };
}

/** An Ensembl transcript ID, with or without its version. */
export const ENST_ID = /^ENST[0-9]{11}(\.[0-9]{1,3})?$/;

export async function proteinDomains(client: GenomeNexusClient, config: Config, args: ProteinDomainsArgs, deadline: Deadline): Promise<ProteinDomainsResult> {
  // B3: a gene or a bare transcript ID takes the configured default build.
  const build = args.genome_build ?? config.defaultBuild;
  const defaulted = args.genome_build === undefined;
  const isoform = args.transcript_id === undefined ? (args.isoform_source ?? config.defaultIsoform) : null;
  const versionBody = version(client, build, deadline);
  try {
    const warnings: string[] = [];
    let body: Record<string, unknown>;
    if (args.transcript_id !== undefined) {
      body = await transcriptRecord(client, build, args.transcript_id, warnings, deadline);
    } else {
      body = await canonicalTranscript(client, build, args.gene ?? '', isoform ?? config.defaultIsoform, deadline);
    }
    const transcriptId = text(body['transcriptId']);
    if (transcriptId === null) throw new GnError('UPSTREAM_ERROR', `Genome Nexus for ${build} gave no transcript record. Try again later.`);
    const symbols = body['hugoSymbols'];
    const gene = Array.isArray(symbols) ? text(symbols[0]) : null;
    if (args.gene !== undefined && gene !== null && gene.toUpperCase() !== args.gene.toUpperCase()) warnings.push(`Genome Nexus resolved the gene symbol ${args.gene} to ${gene}.`);
    const proteinId = text(body['proteinId']);
    const ranges = body['pfamDomains'];
    let domains: Domain[] | null;
    let note: string | null = null;
    if (Array.isArray(ranges)) {
      domains = await named(client, build, transcriptId, ranges, warnings, deadline);
      if (domains !== null && domains.length === 0) note = `No Pfam domains are recorded for ${transcriptId} on ${build}.`;
    } else if (proteinId === null) {
      // Recorded: a transcript with no protein (MALAT1) has no proteinId and no pfamDomains (E9).
      domains = [];
      note = `${transcriptId} codes for no protein, so it has no Pfam domains.`;
    } else {
      domains = null;
      warnings.push(`Genome Nexus for ${build} gave no Pfam domain list for ${transcriptId}, which codes for a protein, so its domains are unavailable.`);
    }
    const versions = await versionBody;
    return {
      gene,
      transcript_id: transcriptId,
      protein_id: proteinId,
      protein_length: num(body['proteinLength']),
      domains,
      note,
      warnings,
      provenance: {
        build,
        build_defaulted: defaulted,
        upstream_host: upstreamHost(config, build),
        genome_nexus_version: versionOf(versions),
        transcript_id: transcriptId,
        isoform_source: isoform,
        data_notes: build === 'GRCh38' ? [GRCH38_NOTE] : [],
        data_sources: domainSources(versions, domains !== null && domains.length > 0),
      },
    };
  } catch (err) {
    // B4: an error after the build was chosen names it.
    if (err instanceof GnError && err.details.build === undefined) throw new GnError(err.code, err.message, { ...err.details, build, buildDefaulted: defaulted });
    throw err;
  }
}

/** A transcript record by ID, looked up without its version (I7); `NOT_FOUND` for the empty 200 that means unknown. */
async function transcriptRecord(client: GenomeNexusClient, build: Build, id: string, warnings: string[], deadline: Deadline): Promise<Record<string, unknown>> {
  const bare = id.replace(/\.[0-9]+$/, '');
  const lookedUp = id === bare ? '' : ` It was looked up as ${bare}, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown.`;
  const found = await client.request(build, { path: path`/ensembl/transcript/${bare}`, allowEmpty: true }, deadline);
  if (found === null) throw new GnError('NOT_FOUND', `Transcript ${id} is not known to Genome Nexus on ${build}.${lookedUp} Check the transcript ID and the build.`);
  const body = record(found);
  if (lookedUp !== '') {
    // E3: residue numbers can differ between versions of a transcript, so the version upstream has is checked.
    const asked = id.slice(bare.length + 1);
    const has = text(body['transcriptIdVersion']);
    const versionNote =
      has === null
        ? ` Genome Nexus on ${build} reports no version for ${bare}, so it can't be confirmed to be version ${asked}; residue numbers can differ between versions.`
        : Number(has) === Number(asked)
          ? ''
          : ` Genome Nexus on ${build} has version ${has} of ${bare}, not ${asked}; residue numbers can differ between versions.`;
    warnings.push(`${id} was looked up as ${bare}, without its version, because Genome Nexus's transcript lookup answers every versioned ID as unknown.${versionNote}`);
  }
  return body;
}

/**
 * The domains with their names from the Pfam endpoint, by start; an accession it doesn't know keeps a null name.
 * null, with a warning, when every entry lacks an accession: the domains are then unavailable.
 */
async function named(client: GenomeNexusClient, build: Build, transcriptId: string, all: readonly unknown[], warnings: string[], deadline: Deadline): Promise<Domain[] | null> {
  // Recorded: a protein-coding transcript with no domains has `pfamDomains: [{}]` (TP53's ENST00000576024 on GRCh37,
  // ENST00000714358 on GRCh38), so an empty entry is no domain.
  const ranges = all.filter((r) => Object.keys(record(r)).length > 0);
  const parsed = ranges.flatMap((r) => {
    const d = record(r);
    const accession = text(d['pfamDomainId']);
    return accession === null ? [] : [{ accession, start: num(d['pfamDomainStart']), end: num(d['pfamDomainEnd']) }];
  });
  const unnamed = ranges.length - parsed.length;
  if (unnamed > 0 && parsed.length === 0) {
    warnings.push(`Genome Nexus for ${build} gave Pfam domain entries for ${transcriptId} without accessions, so its domains are unavailable.`);
    return null;
  }
  if (unnamed > 0) warnings.push(`${unnamed} of the transcript's Pfam domain entries ${unnamed === 1 ? 'has' : 'have'} no accession and ${unnamed === 1 ? 'is' : 'are'} left out.`);
  if (parsed.length === 0) return [];
  const accessions = [...new Set(parsed.map((d) => d.accession))];
  const body = await client.request(build, { method: 'POST', path: path`/pfam/domain`, body: accessions }, deadline);
  if (!Array.isArray(body)) throw new GnError('UPSTREAM_ERROR', `Genome Nexus for ${build} answered the Pfam request in an unexpected form, so the domain names are unavailable. Try again later.`);
  const names = new Map<string, { name: string | null; description: string | null }>();
  for (const entry of body) {
    const e = record(entry);
    const accession = text(e['pfamAccession']);
    if (accession !== null) names.set(accession, { name: text(e['name']), description: text(e['description']) });
  }
  const missing = accessions.filter((a) => !names.has(a));
  // Recorded on both builds: the Pfam endpoint leaves out an accession it doesn't know (PF99999).
  if (missing.length > 0) warnings.push(`Genome Nexus's Pfam data has no entry for ${missing.join(', ')}, so ${missing.length === 1 ? 'its name is' : 'their names are'} unknown.`);
  return parsed
    .map((d) => ({ accession: d.accession, name: names.get(d.accession)?.name ?? null, description: names.get(d.accession)?.description ?? null, start: d.start, end: d.end }))
    .sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
}
