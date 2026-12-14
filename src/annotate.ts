// annotate_variant on genomic HGVS and chromosome/start/end/ref/alt input (docs/plan.md T2.3), on
// a gene plus a protein or cDNA change, resolved through the selected isoform's transcript (T3.1, I2), and on rsIDs (T3.3, I6, in rsid.ts):
// one upstream annotation through /annotation (U1), mapped to the fields of spec A1, with
// provenance (E1), the reference-mismatch diagnosis (B6), upstream errors mapped to E4 codes (E7),
// the protein-numbering warning (A8) and enrichments (A2–A4, E2).
import { path, type Deadline, type GenomeNexusClient, type UpstreamPath } from './client.js';
import type { Build, Config, IsoformSource } from './config.js';
import { GnError } from './errors.js';
import { isCoordinateInput, parseVariant, type VariantInput } from './input.js';
import { INCLUDES, dataSources, enrichments, sentBlocks, upstreamFields, type DataSource, type Enrichments, type Include } from './enrich.js';
import { startCrossCheck, withCrossCheck } from './hotspots.js';
import { num, record, text } from './fields.js';
import { geneTranscript, threeLetter, type GeneTranscript } from './resolve.js';
import { REF_MISMATCH, TRANSCRIPT_MISMATCH, otherTranscript, transcriptError, transcriptVariant } from './genomic.js';
import { fromSearch, substitution } from './search.js';
import { fromRsid } from './rsid.js';
import { ALPHAMISSENSE_NOTE, GRCH38_NOTE, upstreamHost, version, versionOf } from './provenance.js';

export interface AnnotateArgs {
  readonly variant: string;
  readonly genome_build?: Build | undefined;
  readonly isoform_source?: IsoformSource | undefined;
  readonly transcripts?: 'selected' | 'all' | undefined;
  readonly include?: readonly Include[] | undefined;
}

export interface Prediction {
  readonly score: number | null;
  readonly prediction: string | null;
}

export interface TranscriptRow {
  readonly transcript_id: string;
  readonly protein_change: string | null;
  readonly consequence: string | null;
  readonly selected: boolean;
}

export interface Candidate {
  /** HGVS-g, for I4's candidates; null for an rsID's alleles (I6), which are not annotated. */
  readonly hgvsg: string | null;
  /** What to pass back as `variant` to annotate this candidate. */
  readonly input: string;
  readonly chromosome: string | null;
  readonly start: number | null;
  readonly end: number | null;
  readonly ref: string | null;
  readonly alt: string | null;
  readonly hgvsc: string | null;
  readonly consequence: string | null;
  readonly protein_change: string | null;
}

export interface Annotation {
  /** `needs_disambiguation`: a protein change with several genomic candidates (I4), or an rsID with several alternate alleles (I6). */
  readonly status: 'annotated' | 'needs_disambiguation';
  readonly candidates?: readonly Candidate[] | undefined;
  readonly variant: {
    readonly hgvsg: string | null;
    readonly chromosome: string | null;
    readonly start: number | null;
    readonly end: number | null;
    readonly ref: string | null;
    readonly alt: string | null;
    readonly type: string | null;
  };
  readonly gene: { readonly symbol: string | null; readonly entrez_id: string | null };
  readonly transcript: {
    readonly transcript_id: string | null;
    readonly refseq_id: string | null;
    readonly hgvsc: string | null;
    readonly hgvsp: string | null;
    readonly protein_change: string | null;
    readonly consequence: string | null;
    readonly variant_classification: string | null;
    readonly exon: string | null;
  };
  readonly predictions: { readonly sift: Prediction; readonly polyphen: Prediction; readonly alphamissense: Prediction };
  readonly transcripts?: readonly TranscriptRow[] | undefined;
  readonly oncokb_link?: { readonly url: string; readonly label: string } | undefined;
  readonly enrichments?: Enrichments | undefined;
  readonly warnings: readonly string[];
  readonly provenance: {
    readonly build: Build;
    readonly build_defaulted: boolean;
    readonly upstream_host: string;
    readonly genome_nexus_version: string | null;
    readonly transcript_id: string | null;
    readonly isoform_source: IsoformSource;
    readonly data_notes: readonly string[];
    readonly data_sources: readonly DataSource[];
  };
}



/** An allele as upstream gives it: bases or `-`, never capped (an allele isn't free text), else null. */
function allele(value: unknown): string | null {
  return typeof value === 'string' && /^(?:[ACGTN]+|-)$/.test(value) ? value : null;
}

function annotationPath(input: VariantInput, gene: GeneTranscript | null): UpstreamPath {
  if (input.kind === 'genomic_hgvs') return path`/annotation/${input.hgvsg}`;
  if (input.kind === 'coordinates') {
    return path`/annotation/genomic/${[input.chromosome, input.start, input.end, input.ref, input.alt].join(',')}`;
  }
  // I2: through the selected isoform's transcript, `ENSP…:p.` with three-letter codes or `ENST…:c.`.
  if (input.kind === 'gene_protein' && gene?.proteinId != null) return path`/annotation/${`${gene.proteinId}:${threeLetter(input.change)}`}`;
  if (input.kind === 'gene_cdna' && gene !== null) return path`/annotation/${`${gene.transcriptId}:${input.change}`}`;
  if (input.kind === 'transcript_hgvs') return path`/annotation/${input.hgvs}`;
  throw new Error('rsID input is resolved to coordinates first (I6).');
}

function describe(input: VariantInput): string {
  if (input.kind === 'genomic_hgvs') return input.hgvsg;
  if (input.kind === 'coordinates') return `${input.chromosome},${input.start},${input.end},${input.ref},${input.alt}`;
  if (input.kind === 'gene_protein' || input.kind === 'gene_cdna') return `${input.gene} ${input.change}`;
  if (input.kind === 'transcript_hgvs') return input.hgvs;
  return input.rsid;
}

type GeneInput = Extract<VariantInput, { kind: 'gene_protein' | 'gene_cdna' }>;
const isGene = (input: VariantInput): input is GeneInput => input.kind === 'gene_protein' || input.kind === 'gene_cdna';

export async function annotateVariant(
  client: GenomeNexusClient,
  config: Config,
  args: AnnotateArgs,
  deadline: Deadline,
): Promise<Annotation> {
  const input = parseVariant(args.variant);
  if (isCoordinateInput(input) && args.genome_build === undefined) {
    throw new GnError(
      'INVALID_INPUT',
      'genome_build is required for genomic HGVS, chromosome/start/end/ref/alt and rsID input: the same coordinates mean different variants on GRCh37 and GRCh38. Give "GRCh37" or "GRCh38".',
    );
  }
  const build = args.genome_build ?? config.defaultBuild;
  const defaulted = args.genome_build === undefined;
  try {
    if (input.kind === 'rsid') return await fromRsid(client, config, args, input.rsid, build, defaulted, deadline, (v) => annotate(client, config, args, v, build, defaulted, deadline));
    return await annotate(client, config, args, input, build, defaulted, deadline);
  } catch (err) {
    // B4: every error after the build was chosen says which build, and whether it was defaulted.
    if (err instanceof GnError) throw new GnError(err.code, err.message, { ...err.details, build, buildDefaulted: defaulted });
    throw err;
  }
}

async function annotate(
  client: GenomeNexusClient,
  config: Config,
  args: AnnotateArgs,
  input: VariantInput,
  build: Build,
  defaulted: boolean,
  deadline: Deadline,
  // False for I4's candidates: A8 doesn't apply to a needs_disambiguation row, so A5 compares the selected transcript alone.
  checkNumbering = true,
): Promise<Annotation> {
  const isoform = args.isoform_source ?? config.defaultIsoform;
  // In INCLUDES order, so the upstream request and data_sources don't depend on the caller's order.
  const includes = INCLUDES.filter((i) => args.include?.includes(i));
  const query = { isoformOverrideSource: isoform, fields: upstreamFields(includes) };
  // I2: a gene and change are resolved on the selected isoform's transcript, found first.
  const resolved = isGene(input) ? await geneTranscript(client, build, input.gene, isoform, deadline) : null;
  if (input.kind === 'gene_protein' && resolved?.proteinId === null) {
    throw new GnError('NOT_FOUND', `The ${isoform} transcript of ${input.gene} on ${build}, ${resolved.transcriptId}, has no protein, so ${input.change} can't be resolved on it.`);
  }
  const target = annotationPath(input, resolved);

  const main = client.request(build, { path: target, query }, deadline);
  // A5 compares mskcc's numbering when uniprot is selected, from A8's reference request.
  const mskccForA5 = checkNumbering && isoform === 'uniprot' && includes.includes('hotspots');
  // A8's reference request starts as soon as the main one is back, alongside /version.
  const numbering = main.then((r) => {
    const s = record(record(record(r)['annotation_summary'])['transcriptConsequenceSummary']);
    const change = proteinChangeOf(s);
    if (record(r)['successfully_annotated'] !== true || !checkNumbering || (change === null && !mskccForA5)) return null;
    // For a gene and change too: with the other isoform source, upstream annotates the same input on that source's transcript.
    const ids = { transcriptId: text(s['transcriptId']), proteinChange: change, gene: text(s['hugoGeneSymbol']) };
    return numberingWarning(client, build, target, isoform, ids, deadline);
  });
  numbering.catch(() => undefined); // the main request's own failure is handled below
  const [raw, versionBody] = await Promise.all([main, version(client, build, deadline)]);
  const body = record(raw);
  if (body['successfully_annotated'] !== true) {
    const message = text(body['errorMessage']);
    // I3: a protein substitution the transcript can't resolve, other than by a reference mismatch, goes to /search.
    const change = input.kind === 'gene_protein' ? substitution(input.change) : null;
    if (isGene(input) && resolved?.proteinId != null && change !== null && !(message !== null && TRANSCRIPT_MISMATCH.test(message))) {
      return fromSearch({
        client,
        build,
        isoform,
        args,
        described: describe(input),
        gene: { ...resolved, symbol: resolved.symbol ?? input.gene, proteinId: resolved.proteinId },
        change,
        message,
        lead: synonym(input, resolved),
        deadline,
        annotate: (hgvsg, rowArgs, checkNumbering) => annotate(client, config, rowArgs, parseVariant(hgvsg), build, defaulted, deadline, checkNumbering),
      });
    }
    if (isGene(input) && resolved !== null) throw geneError(input, resolved, build, isoform, message);
    if (input.kind === 'transcript_hgvs') throw await transcriptError(client, build, input.hgvs, query, message, deadline);
    throw await annotationError(client, config, build, target, query, input, text(body['errorMessage']), deadline);
  }

  const summary = record(body['annotation_summary']);
  const selected = record(summary['transcriptConsequenceSummary']);
  const transcriptId = text(selected['transcriptId']);
  // I2: the reported transcript is the one the change was resolved on; upstream picks it by isoform source.
  if (resolved !== null && unversioned(transcriptId) !== unversioned(resolved.transcriptId)) {
    throw new GnError(
      'UPSTREAM_ERROR',
      `Upstream annotated ${describe(input)} on ${transcriptId ?? 'no transcript'}, not on ${resolved.transcriptId}, the ${isoform} transcript it was resolved on, so the result is not reported.`,
    );
  }
  // I5, I5a: transcript-based input gets no HGVS-g from upstream (F16); its variant-level fields come from genomic.ts.
  const genomic = isGene(input) || input.kind === 'transcript_hgvs' ? await transcriptVariant(client, build, body, includes, isoform, describe(input), deadline) : null;
  const location = genomic?.location ?? record(summary['genomicLocation']);
  const gene = text(selected['hugoGeneSymbol']);
  const proteinChange = proteinChangeOf(selected);
  const prediction = (score: unknown, label: unknown): Prediction => ({ score: num(score), prediction: text(label) });
  const alphaMissense = record(selected['alphaMissense']);
  const warnings: string[] = [];
  if (transcriptId === null) warnings.push('Upstream reports no transcript for this variant (e.g. an intergenic variant), so no transcript-level fields are given.');
  if (isGene(input) && resolved !== null) warnings.push(...synonym(input, resolved));
  if (input.kind === 'transcript_hgvs') warnings.push(...otherTranscript(input.hgvs, transcriptId, text(selected['refSeq']), text(selected['hgvsp']), isoform));
  if (genomic !== null) warnings.push(...genomic.warnings);
  const strandUnsure = genomic?.allelesUnsure === true;
  const clinvarUnsure = genomic?.clinvarUnsure === true;
  const variantBody = genomic?.body ?? body;
  const mapped = includes.length > 0 ? enrichments(variantBody, build, includes, transcriptId, warnings) : null;
  let enriched: Enrichments | null = mapped !== null && clinvarUnsure ? { ...mapped, clinvar: { status: 'unavailable' } } : mapped;
  const sent = sentBlocks(variantBody, includes).filter((i) => !(clinvarUnsure && i === 'clinvar'));
  // A5 starts before A8's reference request is awaited, so a late reference request doesn't hold it up.
  const facts = { variantType: text(summary['variantType']), ref: text(location['referenceAllele']), alt: text(location['variantAllele']) };
  const crossChecking = enriched === null ? null : startCrossCheck(client, build, enriched, { gene, selected, facts }, mskccForA5, deadline);
  const reference = await numbering;
  if (reference?.note != null) warnings.push(reference.note);
  if (enriched !== null) {
    const mskcc = mskccForA5 && reference?.other?.gene === gene ? (reference?.other?.summary ?? null) : null;
    enriched = await withCrossCheck(build, enriched, { gene, selected, facts, mskcc }, crossChecking, warnings);
  }

  return {
    status: 'annotated',
    variant: {
      hgvsg: genomic !== null ? genomic.hgvsg : text(body['hgvsg']),
      chromosome: text(location['chromosome']),
      start: num(location['start']),
      end: num(location['end']),
      ref: strandUnsure ? null : allele(location['referenceAllele']),
      alt: strandUnsure ? null : allele(location['variantAllele']),
      type: text(summary['variantType']),
    },
    gene: { symbol: gene, entrez_id: text(selected['entrezGeneId']) },
    transcript: {
      transcript_id: transcriptId,
      refseq_id: text(selected['refSeq']),
      hgvsc: text(selected['hgvsc']),
      hgvsp: text(selected['hgvsp']),
      protein_change: proteinChange,
      // With no transcript, the variant-level consequence (e.g. intergenic_variant).
      consequence: text(selected['consequenceTerms']) ?? (transcriptId === null ? text(body['most_severe_consequence']) : null),
      variant_classification: text(selected['variantClassification']),
      exon: text(selected['exon']),
    },
    predictions: {
      sift: prediction(selected['siftScore'], selected['siftPrediction']),
      polyphen: prediction(selected['polyphenScore'], selected['polyphenPrediction']),
      alphamissense: prediction(alphaMissense['score'], alphaMissense['pathogenicity']),
    },
    ...(args.transcripts === 'all' ? { transcripts: transcriptRows(summary['transcriptConsequenceSummaries'], transcriptId) } : {}),
    // A9 needs a protein change: a synonymous (p.V600=) or unknown (p.M1?) one gets no link.
    ...(isoform === 'mskcc' && gene !== null && proteinChange !== null && !/[=?]$/.test(proteinChange)
      ? { oncokb_link: oncokbLink(gene, proteinChange) }
      : {}),
    ...(enriched === null ? {} : { enrichments: enriched }),
    warnings,
    provenance: {
      build,
      build_defaulted: defaulted,
      upstream_host: upstreamHost(config, build),
      genome_nexus_version: versionOf(versionBody),
      transcript_id: transcriptId,
      isoform_source: isoform,
      data_notes: build === 'GRCh38' ? [GRCH38_NOTE, ALPHAMISSENSE_NOTE] : [],
      data_sources: dataSources(
        {
          sift: num(selected['siftScore']) !== null || text(selected['siftPrediction']) !== null,
          polyphen: num(selected['polyphenScore']) !== null || text(selected['polyphenPrediction']) !== null,
          alphamissense: num(alphaMissense['score']) !== null || text(alphaMissense['pathogenicity']) !== null,
        },
        enriched,
        // E2: a source whose data this row doesn't report isn't listed.
        enriched?.hotspots?.status === 'unavailable' ? sent.filter((i) => i !== 'hotspots') : sent,
        versionBody,
      ),
    },
  };
}

/**
 * A8: compare the selected transcript's protein change with the reference transcript's, which is the
 * one upstream selects by default (`uniprot`), or the `mskcc` one when `uniprot` is selected. A failed
 * or late reference request gives a warning and never fails the call (A8 takes precedence over E5b).
 * With no selected protein change, the request is only for A5's mskcc numbering, and gives no note.
 */
async function numberingWarning(
  client: GenomeNexusClient,
  build: Build,
  target: UpstreamPath,
  isoform: IsoformSource,
  selected: { readonly transcriptId: string | null; readonly proteinChange: string | null; readonly gene: string | null },
  deadline: Deadline,
): Promise<{ readonly note: string | null; readonly other: Reference | null }> {
  const reference: IsoformSource = isoform === 'uniprot' ? 'mskcc' : 'uniprot';
  const named = reference === 'uniprot' ? "the uniprot transcript (upstream's default)" : 'the mskcc transcript';
  let body: Record<string, unknown>;
  try {
    body = record(await client.request(build, { path: target, query: { isoformOverrideSource: reference, fields: 'annotation_summary' } }, deadline));
  } catch (e) {
    if (!(e instanceof GnError)) throw e;
    const why = e.code === 'UPSTREAM_TIMEOUT' ? "that request didn't finish in time" : 'that request failed';
    return { note: selected.proteinChange === null ? null : `Protein numbering wasn't checked against ${named}: ${why}.`, other: null };
  }
  if (body['successfully_annotated'] !== true) return { note: selected.proteinChange === null ? null : `Protein numbering wasn't checked against ${named}: that request failed.`, other: null };
  const other = record(record(body['annotation_summary'])['transcriptConsequenceSummary']);
  const otherChange = proteinChangeOf(other);
  const found: Reference = { transcriptId: text(other['transcriptId']), proteinChange: otherChange, gene: text(other['hugoGeneSymbol']), summary: other };
  return { note: selected.proteinChange === null ? null : numberingNote({ ...selected, proteinChange: selected.proteinChange }, found, isoform, reference), other: found };
}

/** The reference transcript's change, for A8's note and A5's mskcc numbering. */
interface Reference {
  readonly transcriptId: string | null;
  readonly proteinChange: string | null;
  readonly gene: string | null;
  readonly summary: Record<string, unknown>;
}

function numberingNote(
  selected: { readonly transcriptId: string | null; readonly proteinChange: string; readonly gene: string | null },
  found: Reference,
  isoform: IsoformSource,
  reference: IsoformSource,
): string | null {
  const otherChange = found.proteinChange;
  if (otherChange === null || otherChange === selected.proteinChange) return null;
  const otherId = found.transcriptId ?? 'its transcript';
  const here = `${selected.proteinChange} on ${selected.transcriptId ?? 'the selected transcript'} (${isoform})`;
  // Overlapping genes: the reference transcript is in another gene, so its change is not the same one.
  const otherGene = found.gene;
  if (selected.gene !== null && otherGene !== null && otherGene !== selected.gene) {
    return (
      `Protein change differs between isoform sources: ${here} is ${otherChange} on ${otherId}, in gene ${otherGene} (${reference}). ` +
      `The two isoform sources pick transcripts in different genes; use the gene and protein change that match your source.`
    );
  }
  // The same amino acids at another position is a numbering difference; anything else is a different change.
  const numberingOnly = selected.proteinChange.replace(/\d+/g, '#') === otherChange.replace(/\d+/g, '#');
  return (
    `${numberingOnly ? NUMBERING_DIFFERS : 'Protein change differs between isoforms'}: ${here} is ${otherChange} on ${otherId} (${reference}). ` +
    'Use the protein change that matches the transcript your source uses.'
  );
}

/** F23: the note that upstream resolved a synonym to the official symbol. */
function synonym(input: GeneInput, gene: GeneTranscript): string[] {
  return gene.symbol !== null && gene.symbol.toUpperCase() !== input.gene.toUpperCase() ? [`Genome Nexus resolved the gene symbol ${input.gene} to ${gene.symbol}.`] : [];
}

/** E7 for a gene and change (I2): a reference mismatch on the transcript, or a change upstream couldn't resolve on it. */
function geneError(input: GeneInput, gene: GeneTranscript, build: Build, isoform: IsoformSource, message: string | null): GnError {
  const upstream = message === null ? {} : { upstreamText: message };
  const on = `${gene.symbol ?? input.gene}'s ${isoform} transcript ${gene.transcriptId} on ${build}`;
  if (message !== null && TRANSCRIPT_MISMATCH.test(message)) {
    return new GnError(
      'REF_MISMATCH',
      `${describe(input)} doesn't match the reference sequence of ${on}. Check the change; protein numbering can differ between isoforms (e.g. BRAF V600E is V640E on GRCh38's uniprot transcript), so the other isoform_source may match.`,
      upstream,
    );
  }
  // Not necessarily a bad change: upstream's message, passed on as data, says what failed.
  return new GnError('NOT_FOUND', `Genome Nexus could not resolve ${describe(input)} on ${on}. Check the change and upstream's message.`, upstream);
}

const unversioned = (id: string | null): string | null => id?.replace(/\.\d+$/, '') ?? null;

/** Starts A8's warning when only the position differs; other warnings key off it. */
const NUMBERING_DIFFERS = 'Protein numbering differs between isoforms';

/** A7: one row per transcript, marking the selected one. */
function transcriptRows(value: unknown, selectedId: string | null): TranscriptRow[] {
  const rows = Array.isArray(value) ? value : [];
  return rows.flatMap((row): TranscriptRow[] => {
    const r = record(row);
    const id = text(r['transcriptId']);
    if (id === null) return [];
    return [{ transcript_id: id, protein_change: proteinChangeOf(r), consequence: text(r['consequenceTerms']), selected: id === selectedId }];
  });
}

/**
 * The short protein change, or null. Upstream fills `hgvspShort` with a placeholder such as
 * `p.*126*` for intronic and other non-coding variants, with `hgvsp` null; only a splice-site
 * change (`p.X126_splice`) is real without `hgvsp`.
 */
function proteinChangeOf(summary: Record<string, unknown>): string | null {
  const short = text(summary['hgvspShort']);
  return text(summary['hgvsp']) !== null || summary['variantClassification'] === 'Splice_Site' ? short : null;
}

/** A9: a link only, labelled as external, with no OncoKB data. */
function oncokbLink(gene: string, proteinChange: string): { url: string; label: string } {
  const alteration = proteinChange.replace(/^p\./, '');
  return {
    url: `https://www.oncokb.org/gene/${encodeURIComponent(gene)}/${encodeURIComponent(alteration)}`,
    label: `External link: ${gene} ${alteration} on oncokb.org. No OncoKB data is included in this response.`,
  };
}

/** E7: map `successfully_annotated: false`; for a reference mismatch, check the other build once (B6). */
async function annotationError(
  client: GenomeNexusClient,
  config: Config,
  build: Build,
  target: UpstreamPath,
  query: Readonly<Record<string, string>>,
  input: VariantInput,
  message: string | null,
  deadline: Deadline,
): Promise<GnError> {
  const upstream = message === null ? {} : { upstreamText: message };
  if (message === null || !REF_MISMATCH.test(message)) {
    return new GnError(
      'UPSTREAM_ERROR',
      `Genome Nexus (${build}) could not annotate ${describe(input)}. Check the variant and the build.`,
      upstream,
    );
  }
  const other: Build = build === 'GRCh37' ? 'GRCh38' : 'GRCh37';
  let diagnosis: string;
  if (config.baseUrls[other] === null) {
    diagnosis = `${other} is turned off on this server, so it was not checked.`;
  } else {
    // B6: the one request sent to the other build's URL. A failure here is reported, not thrown.
    const there = await client.request(other, { path: target, query: { ...query, fields: 'annotation_summary' } }, deadline).then(
      (r) => record(r),
      (err: unknown) => {
        if (deadline.signal.aborted) throw err; // E5b counts this request too.
        return null;
      },
    );
    const thereMessage = there === null ? null : text(there['errorMessage']);
    if (there?.['successfully_annotated'] === true) {
      diagnosis = `It matches ${other}: if the variant comes from ${other}, call again with genome_build "${other}".`;
    } else if (thereMessage !== null && REF_MISMATCH.test(thereMessage)) {
      diagnosis = `It doesn't match ${other} either; check the position and alleles.`;
    } else {
      diagnosis = `Checking ${other} failed, so it is unknown whether it matches there.`;
    }
  }
  return new GnError(
    'REF_MISMATCH',
    `The reference allele of ${describe(input)} doesn't match ${build}. ${diagnosis} The server doesn't switch builds by itself.`,
    upstream,
  );
}
