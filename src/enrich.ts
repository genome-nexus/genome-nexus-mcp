// Enrichments requested with `include` (spec A2, A3) and the data sources a response lists (E2).
import type { Build } from './config.js';
import { num, record, text } from './fields.js';

export const INCLUDES = ['clinvar', 'hotspots'] as const;
export type Include = (typeof INCLUDES)[number];

/** The `fields` value upstream's /annotation takes for each enrichment. */
const UPSTREAM_FIELD: Record<Include, string> = { clinvar: 'clinvar', hotspots: 'hotspots' };

export function upstreamFields(includes: readonly Include[]): string {
  return ['annotation_summary', ...includes.map((i) => UPSTREAM_FIELD[i])].join(',');
}

/** The requested enrichments upstream sent a block for: only their sources are in the response (E2). */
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
  | { readonly status: 'found'; readonly hits: readonly HotspotHit[] }
  | { readonly status: 'none_found' }
  | Unavailable;

export interface Enrichments {
  readonly clinvar?: ClinvarEnrichment | undefined;
  readonly hotspots?: HotspotsEnrichment | undefined;
}

const NAMES: Record<Include, string> = { clinvar: 'ClinVar', hotspots: 'Cancer hotspot' };

/** A3: each requested enrichment, trimmed. Warnings about them go to `warnings`. */
export function enrichments(
  body: Record<string, unknown>,
  build: Build,
  includes: readonly Include[],
  selectedTranscript: string | null,
  warnings: string[],
): Enrichments {
  const out: { clinvar?: ClinvarEnrichment; hotspots?: HotspotsEnrichment } = {};
  // With no transcript (intergenic), upstream sends no hotspots block: there is nothing to key a hit to.
  const sent = (include: Include) => include in body || (include === 'hotspots' && selectedTranscript === null);
  for (const include of includes) {
    if (sent(include)) continue;
    warnings.push(`Upstream sent no ${NAMES[include]} data for this call, so it is unavailable here; that does not mean there is no record.`);
  }
  if (includes.includes('clinvar')) out.clinvar = 'clinvar' in body ? clinvar(record(body['clinvar'])['annotation']) : { status: 'unavailable' };
  if (includes.includes('hotspots')) {
    out.hotspots = sent('hotspots') ? hotspots(record(body['hotspots'])['annotation']) : { status: 'unavailable' };
    if (out.hotspots.status === 'none_found' && build === 'GRCh38') {
      warnings.push(
        "Upstream's GRCh38 hotspot annotation is known to miss hotspots (e.g. BRAF V600E, genome-nexus/genome-nexus#898), so \"none found\" on GRCh38 may be wrong.",
      );
    }
    const keyed = out.hotspots.status === 'found' ? [...new Set(out.hotspots.hits.map((h) => h.transcript_id ?? 'an unnamed transcript'))] : [];
    if (keyed.length > 0 && (build === 'GRCh38' || keyed.some((t) => t !== selectedTranscript))) {
      warnings.push(
        `Hotspot residues use the numbering of the transcript each hit is keyed to (${keyed.join(', ')}), which can differ from the selected transcript's protein change, notably on GRCh38.`,
      );
    }
  }
  return out;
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
function hotspots(value: unknown): HotspotsEnrichment {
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
} as const;

/** What the response carries, beyond VEP's own fields, for E2. */
export interface Carried {
  readonly sift: boolean;
  readonly polyphen: boolean;
  readonly alphamissense: boolean;
}

/**
 * E2: every source whose data the response carries, with upstream's version for it (null if unknown). An
 * enrichment's source is listed only when upstream sent its block, even if that block holds no record.
 * Hotspot hits carry their own data version, which wins over /version's when they agree.
 */
export function dataSources(carried: Carried, enriched: Enrichments | null, sent: readonly Include[], versionBody: unknown): DataSource[] {
  const v = record(versionBody);
  const info = new Map<string, string | null>();
  for (const s of Array.isArray(v['annotationSourcesInfo']) ? v['annotationSourcesInfo'] : []) {
    const r = record(s);
    const id = text(r['id']);
    if (id !== null) info.set(id, text(r['version']));
  }
  const cache = text(record(record(v['vep'])['cache'])['version']);
  const hits = enriched?.hotspots?.status === 'found' ? enriched.hotspots.hits : [];
  const hitVersion = (three: boolean) => {
    const versions = new Set(hits.filter((h) => (h.type === '3d') === three).map((h) => h.version));
    return versions.size === 1 ? [...versions][0] : undefined;
  };
  const keys: (keyof typeof SOURCES)[] = [
    'vep',
    ...(carried.sift ? (['sift'] as const) : []),
    ...(carried.polyphen ? (['polyphen'] as const) : []),
    ...(carried.alphamissense ? (['alphamissense'] as const) : []),
    ...sent,
    // Upstream's hotspots block covers both datasets, so "none found" rests on 3D Hotspots too.
    ...(sent.includes('hotspots') ? (['hotspots3d'] as const) : []),
  ];
  return keys.map((k) => {
    const s = SOURCES[k];
    const upstream = s.id === null ? null : (info.get(s.id) ?? null);
    const fromHits = k === 'hotspots' ? hitVersion(false) : k === 'hotspots3d' ? hitVersion(true) : undefined;
    const version = k === 'vep' ? (cache === null || cache === 'NA' ? null : `cache ${cache}`) : (fromHits ?? upstream);
    return { source: s.source, version, licence_url: s.licence };
  });
}
