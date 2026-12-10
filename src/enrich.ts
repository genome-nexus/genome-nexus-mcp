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

export type ClinvarEnrichment =
  | {
      readonly status: 'found';
      readonly clinical_significance: string | null;
      readonly conflicting_classifications: string | null;
      readonly variation_id: string | null;
      readonly link?: { readonly url: string; readonly label: string } | undefined;
      readonly note: string;
    }
  | { readonly status: 'none_found' };

export interface HotspotHit {
  readonly transcript_id: string | null;
  readonly residue: string | null;
  readonly type: string | null;
  readonly tumor_count: number | null;
}

export type HotspotsEnrichment = { readonly status: 'found'; readonly hits: readonly HotspotHit[] } | { readonly status: 'none_found' };

export interface Enrichments {
  readonly clinvar?: ClinvarEnrichment | undefined;
  readonly hotspots?: HotspotsEnrichment | undefined;
}

/** A3: each requested enrichment, trimmed. Warnings about them go to `warnings`. */
export function enrichments(body: Record<string, unknown>, build: Build, includes: readonly Include[], warnings: string[]): Enrichments {
  const out: { clinvar?: ClinvarEnrichment; hotspots?: HotspotsEnrichment } = {};
  if (includes.includes('clinvar')) out.clinvar = clinvar(record(body['clinvar'])['annotation']);
  if (includes.includes('hotspots')) {
    out.hotspots = hotspots(record(body['hotspots'])['annotation']);
    if (out.hotspots.status === 'none_found' && build === 'GRCh38') {
      warnings.push(
        "Upstream's GRCh38 hotspot annotation is known to miss hotspots (e.g. BRAF V600E, genome-nexus/genome-nexus#898), so \"none found\" on GRCh38 may be wrong.",
      );
    }
  }
  return out;
}

function clinvar(value: unknown): ClinvarEnrichment {
  if (typeof value !== 'object' || value === null) return { status: 'none_found' };
  const r = record(value);
  const raw = r['clinvarId'];
  const id = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : text(raw);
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
      ? "Review status and condition names aren't returned; they are on the ClinVar page linked."
      : "Review status and condition names aren't returned; look them up on ClinVar.",
  };
}

/** Upstream gives one list of hits per transcript; the same hit can appear under several. */
function hotspots(value: unknown): HotspotsEnrichment {
  const seen = new Set<string>();
  const hits: HotspotHit[] = [];
  for (const list of Array.isArray(value) ? value : []) {
    for (const item of Array.isArray(list) ? list : []) {
      const r = record(item);
      const hit = { transcript_id: text(r['transcriptId']), residue: text(r['residue']), type: text(r['type']), tumor_count: num(r['tumorCount']) };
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
} as const;

/** E2: every source whose data the response carries, with upstream's version for it (null if unknown). */
export function dataSources(build: Build, includes: readonly Include[], versionBody: unknown): DataSource[] {
  const v = record(versionBody);
  const info = new Map<string, string | null>();
  for (const s of Array.isArray(v['annotationSourcesInfo']) ? v['annotationSourcesInfo'] : []) {
    const r = record(s);
    const id = text(r['id']);
    if (id !== null) info.set(id, text(r['version']));
  }
  const cache = text(record(record(v['vep'])['cache'])['version']);
  const keys: (keyof typeof SOURCES)[] = ['vep', 'sift', 'polyphen', ...(build === 'GRCh37' ? (['alphamissense'] as const) : []), ...includes];
  return keys.map((k) => {
    const s = SOURCES[k];
    const version = k === 'vep' ? (cache === null || cache === 'NA' ? null : `cache ${cache}`) : s.id === null ? null : (info.get(s.id) ?? null);
    return { source: s.source, version, licence_url: s.licence };
  });
}
