// Enrichments requested with `include` (spec A2, A3) and the data sources a response lists (E2).
import type { Build } from './config.js';
import { num, record, text } from './fields.js';

export const INCLUDES = ['clinvar', 'hotspots', 'population_frequency', 'ptms', 'mutation_assessor'] as const;
export type Include = (typeof INCLUDES)[number];

/** The `fields` value upstream's /annotation takes for each enrichment. */
const UPSTREAM_FIELD: Record<Include, string> = {
  clinvar: 'clinvar',
  hotspots: 'hotspots',
  population_frequency: 'my_variant_info',
  ptms: 'ptms',
  mutation_assessor: 'mutation_assessor',
};

export function upstreamFields(includes: readonly Include[]): string {
  return ['annotation_summary', ...includes.map((i) => UPSTREAM_FIELD[i])].join(',');
}

/** The requested enrichments upstream sent a block for; with those found none without a block, their sources are in the response (E2). */
export function sentBlocks(body: Record<string, unknown>, includes: readonly Include[]): Include[] {
  return includes.filter((i) => UPSTREAM_FIELD[i] in body);
}

export type ClinvarEnrichment =
  | {
      readonly status: 'found';
      readonly clinical_significance: string | null;
      readonly conflicting_classifications: string | null;
      readonly variation_id: string | null;
      readonly link?: { readonly url: string; readonly label: string } | undefined;
      readonly note: string;
    }
  | { readonly status: 'none_found' }
  | Unavailable;

/** Upstream sent no block for the enrichment: not the same as "no record" (A4). */
export interface Unavailable {
  readonly status: 'unavailable';
}

export interface HotspotHit {
  readonly transcript_id: string | null;
  readonly residue: string | null;
  readonly type: string | null;
  readonly tumor_count: number | null;
  readonly version: string | null;
}

export type HotspotsEnrichment =
  // found_by: A5's cross-check found it, where upstream's own annotation found none.
  | { readonly status: 'found'; readonly hits: readonly HotspotHit[]; readonly found_by?: 'cross_check' | undefined }
  | { readonly status: 'possible'; readonly hits: readonly HotspotHit[]; readonly found_by: 'cross_check' }
  | { readonly status: 'none_found' }
  | Unavailable;

/** A3's warning for "none found" on GRCh38; A5 drops it when its cross-check finds a hotspot. */
export const GRCH38_HOTSPOTS_MISSED =
  "Upstream's GRCh38 hotspot annotation is known to miss hotspots (e.g. BRAF V600E, genome-nexus/genome-nexus#898), so \"none found\" on GRCh38 may be wrong.";

export interface AlleleFrequency {
  readonly allele_frequency: number | null;
  readonly allele_count: number | null;
  readonly allele_number: number | null;
}

export type PopulationFrequency =
  | { readonly status: 'found'; readonly gnomad_exome: AlleleFrequency | null; readonly gnomad_genome: AlleleFrequency | null }
  | { readonly status: 'none_found' }
  | Unavailable;

export interface Ptm {
  readonly type: string | null;
  readonly position: number | null;
  readonly uniprot_accession: string | null;
  readonly pubmed_ids: readonly string[];
}

export type PtmsEnrichment = { readonly status: 'found'; readonly ptms: readonly Ptm[] } | { readonly status: 'none_found' } | Unavailable;

export type MutationAssessor =
  | { readonly status: 'found'; readonly score: number | null; readonly impact: string | null; readonly protein_change: string | null }
  | { readonly status: 'none_found' }
  | Unavailable;

export interface Enrichments {
  readonly clinvar?: ClinvarEnrichment | undefined;
  readonly hotspots?: HotspotsEnrichment | undefined;
  readonly population_frequency?: PopulationFrequency | undefined;
  readonly ptms?: PtmsEnrichment | undefined;
  readonly mutation_assessor?: MutationAssessor | undefined;
}

const NAMES: Record<Include, string> = {
  clinvar: 'ClinVar',
  hotspots: 'Cancer hotspot',
  population_frequency: 'gnomAD',
  ptms: 'PTM',
  mutation_assessor: 'Mutation Assessor',
};

/** A3: each requested enrichment, trimmed. Warnings about them go to `warnings`. */
export function enrichments(
  body: Record<string, unknown>,
  build: Build,
  includes: readonly Include[],
  selectedTranscript: string | null,
  warnings: string[],
): Enrichments {
  const out: {
    clinvar?: ClinvarEnrichment;
    hotspots?: HotspotsEnrichment;
    population_frequency?: PopulationFrequency;
    ptms?: PtmsEnrichment;
    mutation_assessor?: MutationAssessor;
  } = {};
  // Recorded on both builds (#48): upstream sends no hotspots or ptms block for an intergenic variant
  // (no transcript to key a record to), but sends ptms for every TP53 variant recorded (intronic, splice,
  // nonsense, synonymous, in-frame deletion, frameshift, start-lost, missense), and for the KRAS and SMIM1
  // ones. It sends no mutation_assessor block for those that aren't missense (KRAS 3'UTR and in-frame
  // insertion too), nor for the intergenic one, and none for some missense changes it does score (BRAF
  // V600E on GRCh38; KRAS p.G12D from a two-base change, which it scores from an SNV) or that it may not
  // (a SMIM1 missense SNV). Otherwise a missing block means unavailable.
  const selected = record(record(body['annotation_summary'])['transcriptConsequenceSummary']);
  // Mutation Assessor scores only missense changes: with no transcript, or a classification other than
  // missense, a missing block is "no score"; with no classification it can't be told, so it's unavailable.
  const classification = text(selected['variantClassification']);
  const notScored = selectedTranscript === null || (classification !== null && classification !== 'Missense_Mutation');
  const sent = (include: Include) =>
    UPSTREAM_FIELD[include] in body ||
    (include === 'mutation_assessor' && notScored) ||
    ((include === 'hotspots' || include === 'ptms') && selectedTranscript === null);
  for (const include of includes) {
    if (sent(include)) continue;
    warnings.push(`Upstream sent no ${NAMES[include]} data for this call, so it is unavailable here; that does not mean there is no record.`);
  }
  if (includes.includes('clinvar')) out.clinvar = 'clinvar' in body ? clinvar(record(body['clinvar'])['annotation']) : { status: 'unavailable' };
  if (includes.includes('hotspots')) {
    out.hotspots = sent('hotspots') ? hotspots(record(body['hotspots'])['annotation']) : { status: 'unavailable' };
    if (out.hotspots.status === 'none_found' && build === 'GRCh38') {
      warnings.push(GRCH38_HOTSPOTS_MISSED);
    }
    const keyed = out.hotspots.status === 'found' ? [...new Set(out.hotspots.hits.map((h) => h.transcript_id ?? 'an unnamed transcript'))] : [];
    if (keyed.length > 0 && (build === 'GRCh38' || keyed.some((t) => t !== selectedTranscript))) {
      warnings.push(
        `Hotspot residues use the numbering of the transcript each hit is keyed to (${keyed.join(', ')}), which can differ from the selected transcript's protein change, notably on GRCh38.`,
      );
    }
  }
  if (includes.includes('population_frequency')) {
    out.population_frequency = sent('population_frequency') ? frequency(record(record(body['my_variant_info'])['annotation'])) : { status: 'unavailable' };
  }
  if (includes.includes('ptms')) out.ptms = sent('ptms') ? ptms(record(body['ptms'])['annotation'], selected, warnings) : { status: 'unavailable' };
  if (includes.includes('mutation_assessor')) {
    out.mutation_assessor = sent('mutation_assessor') ? mutationAssessor(body['mutation_assessor']) : { status: 'unavailable' };
    const ours = text(selected['hgvspShort']);
    if (out.mutation_assessor.status === 'found' && out.mutation_assessor.protein_change !== null && ours !== null && out.mutation_assessor.protein_change !== ours) {
      warnings.push(
        `Mutation Assessor scored ${out.mutation_assessor.protein_change}, in its UniProt numbering, but the selected transcript's protein change is ${ours}; check they are the same residue before using the score.`,
      );
    }
  }
  return out;
}

function alleleFrequency(value: unknown): AlleleFrequency | null {
  if (typeof value !== 'object' || value === null) return null;
  const r = record(value);
  return {
    allele_frequency: num(record(r['alleleFrequency'])['af']),
    allele_count: num(record(r['alleleCount'])['ac']),
    allele_number: num(record(r['alleleNumber'])['an']),
  };
}

function frequency(mvi: Record<string, unknown>): PopulationFrequency {
  const exome = alleleFrequency(mvi['gnomadExome']);
  const genome = alleleFrequency(mvi['gnomadGenome']);
  return exome === null && genome === null ? { status: 'none_found' } : { status: 'found', gnomad_exome: exome, gnomad_genome: genome };
}

/**
 * PTMs at the affected residue only. Upstream lists PTMs by UniProt position with the transcripts it maps
 * them to, so a PTM counts when it names the selected transcript at the same version (another version can
 * number the protein differently, e.g. ENST00000288602.11 on GRCh38), sits in the variant's protein
 * positions, and its sequence window (centred on the residue) shows the variant's reference amino acid there.
 */
function ptms(value: unknown, selected: Record<string, unknown>, warnings: string[]): PtmsEnrichment {
  const transcript = text(selected['transcriptId']);
  // The selected transcript's version, from its HGVSc (e.g. "ENST00000288602.6:c.1799T>A").
  const hgvsc = text(selected['hgvsc']);
  const versioned = transcript !== null && hgvsc?.startsWith(`${transcript}.`) ? hgvsc.slice(0, hgvsc.indexOf(':')) : transcript;
  const otherVersions = new Set<string>();
  const position = record(selected['proteinPosition']);
  const [start, end] = [num(position['start']), num(position['end'])];
  const ref = text(selected['aminoAcidRef']);
  const seen = new Set<string>();
  const found: Ptm[] = [];
  // An insertion (reference "-") changes no existing residue.
  if (transcript === null || start === null || end === null || ref?.includes('-') === true) return { status: 'none_found' };
  for (const list of Array.isArray(value) ? value : []) {
    for (const item of Array.isArray(list) ? list : []) {
      const r = record(item);
      const at = num(r['position']);
      const ids = Array.isArray(r['ensemblTranscriptIds']) ? r['ensemblTranscriptIds'].flatMap((id) => text(id) ?? []) : [];
      // An unversioned PTM ID matches on the ID alone; a versioned one needs the selected transcript's version.
      const same = (id: string) => id === versioned || (id === transcript);
      for (const id of ids) if (!same(id) && id.split('.')[0] === transcript) otherVersions.add(id);
      // dbPTM's window is 21 residues centred on the PTM; a shorter one can't be read from its centre.
      const window = typeof r['sequence'] === 'string' ? r['sequence'] : '';
      const residue = window.length === 21 ? window[10] : undefined;
      if (at === null || at < start || at > end || !ids.some(same)) continue;
      const expected = ref !== null && ref.length === end - start + 1 ? ref[at - start] : undefined;
      if (expected !== undefined && residue !== undefined && residue !== expected) continue;
      const pubmed = Array.isArray(r['pubmedIds']) ? r['pubmedIds'].flatMap((id) => (typeof id === 'string' && /^\d{1,9}$/.test(id) ? [id] : [])) : [];
      const ptm = { type: text(r['type']), position: at, uniprot_accession: text(r['uniprotAccession']), pubmed_ids: pubmed };
      const key = JSON.stringify(ptm);
      if (!seen.has(key)) {
        seen.add(key);
        found.push(ptm);
      }
    }
  }
  if (found.length === 0 && otherVersions.size > 0) {
    warnings.push(
      `Upstream maps this protein's PTMs to ${[...otherVersions].join(', ')}, not the selected ${versioned ?? 'transcript'}, whose numbering can differ, so PTMs at this residue couldn't be checked; there may be some.`,
    );
    return { status: 'unavailable' };
  }
  return found.length > 0 ? { status: 'found', ptms: found } : { status: 'none_found' };
}

function mutationAssessor(value: unknown): MutationAssessor {
  if (typeof value !== 'object' || value === null) return { status: 'none_found' };
  const r = record(value);
  return { status: 'found', score: num(r['functionalImpactScore']), impact: text(r['functionalImpactPrediction']), protein_change: text(r['hgvspShort']) };
}

const GERMLINE = ' ClinVar classifies mostly for inherited (germline) disease; its significance is not somatic oncogenicity.';

function clinvar(value: unknown): ClinvarEnrichment {
  if (typeof value !== 'object' || value === null) return { status: 'none_found' };
  const r = record(value);
  const raw = r['clinvarId'];
  const id = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : text(raw);
  if (id === null && text(r['clinicalSignificance']) === null) return { status: 'none_found' };
  const linked = id !== null && /^\d+$/.test(id);
  return {
    status: 'found',
    clinical_significance: text(r['clinicalSignificance']),
    conflicting_classifications: text(r['conflictingClinicalSignificance']),
    variation_id: id,
    ...(linked
      ? {
          link: {
            url: `https://www.ncbi.nlm.nih.gov/clinvar/variation/${id}/`,
            label: `External link: ClinVar variation ${id} on ncbi.nlm.nih.gov.`,
          },
        }
      : {}),
    note: linked
      ? `Review status and condition names aren't returned; they are on the ClinVar page linked.${GERMLINE}`
      : `Review status and condition names aren't returned; look them up on ClinVar.${GERMLINE}`,
  };
}

/** Upstream gives one list of hits per transcript; the same hit can appear under several. */
export function hotspots(value: unknown): HotspotsEnrichment {
  const seen = new Set<string>();
  const hits: HotspotHit[] = [];
  for (const list of Array.isArray(value) ? value : []) {
    for (const item of Array.isArray(list) ? list : []) {
      const r = record(item);
      const hit = {
        transcript_id: text(r['transcriptId']),
        residue: text(r['residue']),
        type: text(r['type']),
        tumor_count: num(r['tumorCount']),
        version: text(r['version']),
      };
      const key = JSON.stringify(hit);
      if (!seen.has(key)) {
        seen.add(key);
        hits.push(hit);
      }
    }
  }
  return hits.length > 0 ? { status: 'found', hits } : { status: 'none_found' };
}

export interface DataSource {
  readonly source: string;
  readonly version: string | null;
  readonly licence_url: string;
}

/**
 * E2's sources: `id` is upstream's key in /version's annotationSourcesInfo, for the version. Licence URLs
 * were checked on each source's site on 2026-12-10; where a source publishes no licence for its data,
 * the URL is the page that states its terms or its own home page.
 */
const SOURCES = {
  vep: { source: 'Ensembl VEP', id: null, licence: 'https://www.ebi.ac.uk/about/terms-of-use/' },
  sift: { source: 'SIFT', id: 'sift', licence: 'https://siftdna.org/' },
  polyphen: { source: 'PolyPhen-2', id: 'polyphen', licence: 'https://genetics.bwh.harvard.edu/wiki/!pph2/downloads' },
  alphamissense: { source: 'AlphaMissense', id: null, licence: 'https://creativecommons.org/licenses/by/4.0/' },
  clinvar: { source: 'ClinVar', id: 'clinvar', licence: 'https://www.ncbi.nlm.nih.gov/home/about/policies/' },
  hotspots: { source: 'Cancer Hotspots', id: 'cancer_hotspots', licence: 'https://opendatacommons.org/licenses/odbl/1-0/' },
  hotspots3d: { source: '3D Hotspots', id: '3d_hotspots', licence: 'https://opendatacommons.org/licenses/odbl/1-0/' },
  population_frequency: { source: 'gnomAD, through MyVariant.info', id: null, licence: 'https://creativecommons.org/publicdomain/zero/1.0/' },
  ptms: { source: 'dbPTM', id: 'ptm', licence: 'https://biomics.lab.nycu.edu.tw/dbPTM/' },
  mutation_assessor: { source: 'Mutation Assessor', id: 'mutation_assessor', licence: 'https://creativecommons.org/licenses/by/4.0/' },
  // lookup_gene (A16): transcripts, proteins and RefSeq IDs from Genome Nexus's Ensembl data, whose release
  // upstream doesn't report; symbols and Entrez IDs from HGNC.
  ensembl: { source: 'Ensembl', id: null, licence: 'https://www.ensembl.org/info/about/legal/disclaimer.html' },
  hgnc: { source: 'HGNC', id: 'hgnc', licence: 'https://www.genenames.org/about/license/' },
  // get_protein_domains (A17): domain ranges from Genome Nexus's Ensembl data, names from its Pfam mirror.
  pfam: { source: 'Pfam', id: 'pfam', licence: 'https://pfam-docs.readthedocs.io/en/latest/' },
} as const;

/** E2's licence URL for a source by upstream's id in /version's annotationSourcesInfo, or null for one this server doesn't list. */
export function licenceOf(upstreamId: string): string | null {
  if (upstreamId === 'vep') return SOURCES.vep.licence;
  return Object.values(SOURCES).find((s) => s.id === upstreamId)?.licence ?? null;
}

/** The data sources named for a field, for E2: a needs_disambiguation row leaves out those it doesn't report. */
export function sourcesOf(field: Include | 'sift' | 'polyphen' | 'alphamissense'): string[] {
  return field === 'hotspots' ? [SOURCES.hotspots.source, SOURCES.hotspots3d.source] : [SOURCES[field].source];
}

/** What the response carries, beyond VEP's own fields, for E2. */
export interface Carried {
  readonly sift: boolean;
  readonly polyphen: boolean;
  readonly alphamissense: boolean;
}

/**
 * E2: every source whose data the response carries, with upstream's version for it (null if unknown). An
 * enrichment's source is listed when upstream sent its block, even if that block holds no record, and when
 * the enrichment is "none found" without a block (A4's exceptions, #48); not when it is unavailable for want
 * of one. Hotspot hits carry their own data versions, which win over /version's: every version they carry is listed.
 */
export function dataSources(carried: Carried, enriched: Enrichments | null, sent: readonly Include[], versionBody: unknown): DataSource[] {
  const hits = enriched?.hotspots?.status === 'found' || enriched?.hotspots?.status === 'possible' ? enriched.hotspots.hits : [];
  const listed = INCLUDES.filter((i) => sent.includes(i) || enriched?.[i]?.status === 'none_found');
  const keys: (keyof typeof SOURCES)[] = [
    'vep',
    ...(carried.sift ? (['sift'] as const) : []),
    ...(carried.polyphen ? (['polyphen'] as const) : []),
    ...(carried.alphamissense ? (['alphamissense'] as const) : []),
    ...listed,
    // Upstream's hotspots block covers both datasets, so "none found" rests on 3D Hotspots too.
    ...(listed.includes('hotspots') ? (['hotspots3d'] as const) : []),
  ];
  return listSources(keys, hits, versionBody);
}

/** E2 for get_cancer_hotspots (A18): Cancer Hotspots and 3D Hotspots, whose data the gene's hotspots come from. */
export function hotspotSources(hits: readonly HotspotHit[], versionBody: unknown): DataSource[] {
  return listSources(['hotspots', 'hotspots3d'], hits, versionBody);
}

/** E2 for lookup_gene (A16): Ensembl for the transcripts, HGNC for the gene's symbol and IDs. */
export function geneSources(versionBody: unknown): DataSource[] {
  return listSources(['ensembl', 'hgnc'], [], versionBody);
}
/** E2 for find_variants: VEP resolves and checks the change, on Ensembl's transcripts. */
export function variantSources(versionBody: unknown): DataSource[] {
  return listSources(['vep', 'ensembl'], [], versionBody);
}
/** E2 for get_protein_domains: Ensembl for the transcript record, and Pfam when a domain name was asked for. */
export function domainSources(versionBody: unknown, pfam: boolean): DataSource[] {
  return listSources(pfam ? ['ensembl', 'pfam'] : ['ensembl'], [], versionBody);
}

function listSources(keys: readonly (keyof typeof SOURCES)[], hits: readonly HotspotHit[], versionBody: unknown): DataSource[] {
  const v = record(versionBody);
  const info = new Map<string, string | null>();
  for (const s of Array.isArray(v['annotationSourcesInfo']) ? v['annotationSourcesInfo'] : []) {
    const r = record(s);
    const id = text(r['id']);
    if (id !== null) info.set(id, text(r['version']));
  }
  const cache = text(record(record(v['vep'])['cache'])['version']);
  const hitVersion = (three: boolean) => {
    const versions = new Set(hits.filter((h) => (h.type === '3d') === three).flatMap((h) => (h.version === null ? [] : [h.version])));
    // Hits that disagree name every version they carry, rather than /version's one (E2).
    return versions.size === 0 ? undefined : [...versions].sort().join(', ');
  };
  return keys.map((k) => {
    const s = SOURCES[k];
    const upstream = s.id === null ? null : (info.get(s.id) ?? null);
    const fromHits = k === 'hotspots' ? hitVersion(false) : k === 'hotspots3d' ? hitVersion(true) : undefined;
    const version = k === 'vep' ? (cache === null || cache === 'NA' ? null : `cache ${cache}`) : (fromHits ?? upstream);
    return { source: s.source, version, licence_url: s.licence };
  });
}
