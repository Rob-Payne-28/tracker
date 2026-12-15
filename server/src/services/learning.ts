/**
 * Learning section: workshops, guides and learning paths imported from the Labs Practices Site
 * (see scripts/import-learning.mjs), with a search tuned for questions like "what do we run in
 * Discovery?" or "which workshops help with prioritization?".
 *
 * Search model
 *  - Text is tokenised and lightly stemmed, so "prioritize", "prioritizing" and "prioritization"
 *    match each other, as do "discover"/"discovery".
 *  - Every query word must match somewhere (AND). Fields are weighted: a workshop's phase or
 *    outcome outranks its title, which outranks its description / why / when, then the body.
 *  - Filters: phase:discovery, outcome:"user research", remote:true, max:60 (minutes), type:guide.
 *  - Each result lists the reasons it matched (e.g. "Phase: Discovery", or a snippet of the "why"),
 *    so you don't have to open every workshop to see whether it's relevant.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface Workshop {
  slug: string;
  title: string;
  description: string;
  phases: string[];
  tags: string[];
  remote_friendly: boolean;
  outcomes: string[];
  length: string | null;
  duration_minutes: number | null;
  participants: string | null;
  why: string[];
  when: string[];
  what: string[];
  miro_template_url: string | null;
  cover_url: string | null;
  body: string;
  source_path: string;
  updated: string | null;
}

export interface Guide {
  slug: string;
  title: string;
  description: string;
  topic: string | null;
  authors: string[];
  body: string;
  source_path: string;
  updated: string | null;
}

export interface LearningPath {
  slug: string;
  title: string;
  description: string;
  experience: string | null;
  duration_minutes: number | null;
  tags: string[];
  body: string;
  pages: { slug: string; title: string; description: string; body: string }[];
  source_path: string;
}

export interface Catalog {
  version: number;
  source: { name: string; repository: string | null; commit: string | null; license: string };
  phases: string[];
  outcomes: string[];
  workshops: Workshop[];
  guides: Guide[];
  paths: LearningPath[];
}

export interface MatchReason {
  field: string;
  label: string;
  text: string;
}

// ---------------------------------------------------------------------------------------------
// Text processing

const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'for', 'on', 'with', 'is', 'are', 'be', 'we', 'our', 'it', 'that', 'this', 'how', 'what', 'do']);

const SUFFIXES: [string, string][] = [
  ['izations', 'iz'], ['isations', 'iz'], ['ization', 'iz'], ['isation', 'iz'], ['izing', 'iz'], ['ising', 'iz'],
  ['ized', 'iz'], ['ised', 'iz'], ['izes', 'iz'], ['ises', 'iz'], ['ize', 'iz'], ['ise', 'iz'],
  ['ational', 'at'], ['ations', 'at'], ['ation', 'at'], ['ings', ''], ['ing', ''], ['ments', ''], ['ment', ''],
  ['ness', ''], ['ies', 'y'], ['ied', 'y'], ['ery', 'er'], ['ed', ''], ['es', ''], ['s', ''],
];

/** Light suffix-stripping stemmer (English, US and UK spellings). */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length <= 3) return w;
  for (const [suf, rep] of SUFFIXES) {
    if (w.endsWith(suf) && w.length - suf.length + rep.length >= 3) {
      w = w.slice(0, -suf.length) + rep;
      // mapping → mapp → map, planned → plann → plan (but not "fill", "pass", "buzz")
      if (['ing', 'ings', 'ed'].includes(suf) && /([^aeiouylsz])\1$/.test(w)) w = w.slice(0, -1);
      break;
    }
  }
  return w;
}

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => !STOP.has(t));
}

/**
 * Does a stemmed document token satisfy a stemmed query term? A query of 5+ letters also matches
 * longer words it is a prefix of ("discov" → "discovery"). The reverse is not allowed: "prior" in a
 * document must not satisfy a search for "prioritization".
 */
function termMatches(docStem: string, q: string): boolean {
  return docStem === q || (q.length >= 5 && docStem.startsWith(q));
}

interface Field {
  name: string;
  label: string;
  weight: number;
  values: string[];
  /** Facet fields show the value itself as the reason; text fields show a snippet. */
  facet?: boolean;
}

interface Indexed<T> {
  item: T;
  fields: (Field & { stems: string[][] })[];
}

function index<T>(item: T, fields: Field[]): Indexed<T> {
  return { item, fields: fields.map((f) => ({ ...f, stems: f.values.map((v) => tokens(v).map(stem)) })) };
}

/** A short excerpt centred on the first word whose stem matches the query term. */
function snippet(text: string, termStem: string, radius = 90): string {
  const plain = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\]\([^)]*\)/g, ']').replace(/[#*_`>[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  let at = -1;
  for (const m of plain.matchAll(/[A-Za-z0-9]+/g)) {
    if (termMatches(stem(m[0]), termStem)) {
      at = m.index!;
      break;
    }
  }
  if (at < 0) return plain.slice(0, radius * 2) + (plain.length > radius * 2 ? '…' : '');
  const start = Math.max(0, at - radius);
  const end = Math.min(plain.length, at + radius);
  return (start > 0 ? '…' : '') + plain.slice(start, end).trim() + (end < plain.length ? '…' : '');
}

export interface ParsedLearningQuery {
  terms: { raw: string; stem: string }[];
  phrases: string[];
  filters: Record<string, string[]>;
}

export function parseLearningQuery(q: string): ParsedLearningQuery {
  const out: ParsedLearningQuery = { terms: [], phrases: [], filters: {} };
  for (const m of q.matchAll(/([a-z_]+):(?:"([^"]*)"|(\S+))|"([^"]+)"|(\S+)/gi)) {
    if (m[1]) {
      const key = m[1].toLowerCase();
      (out.filters[key] ??= []).push(...(m[2] !== undefined ? [m[2]] : m[3].split(',')).map((v) => v.trim().toLowerCase()).filter(Boolean));
    } else if (m[4]) {
      out.phrases.push(m[4].toLowerCase());
      for (const t of tokens(m[4])) out.terms.push({ raw: t, stem: stem(t) });
    } else if (m[5]) {
      for (const t of tokens(m[5])) out.terms.push({ raw: t, stem: stem(t) });
    }
  }
  return out;
}

export interface Scored<T> {
  item: T;
  score: number;
  matches: MatchReason[];
}

/** Score items against a query: every term must match some field; phrases must appear verbatim. */
function score<T>(entries: Indexed<T>[], q: ParsedLearningQuery): Scored<T>[] {
  const results: Scored<T>[] = [];
  for (const e of entries) {
    let total = 0;
    const reasons = new Map<string, MatchReason>();
    let ok = true;
    for (const term of q.terms) {
      let best: { weight: number; field: (typeof e.fields)[number]; valueIdx: number } | null = null;
      for (const f of e.fields) {
        f.stems.forEach((st, vi) => {
          if (st.some((s) => termMatches(s, term.stem)) && (!best || f.weight > best.weight)) best = { weight: f.weight, field: f, valueIdx: vi };
        });
      }
      if (!best) {
        ok = false;
        break;
      }
      const b = best as { weight: number; field: (typeof e.fields)[number]; valueIdx: number };
      total += b.weight;
      // Every field that matches adds a little, so broader relevance breaks ties.
      for (const f of e.fields) if (f !== b.field && f.stems.some((st) => st.some((s) => termMatches(s, term.stem)))) total += f.weight * 0.15;
      // One reason per facet value, and one per text field and query word (so each word is explained).
      const key = b.field.facet ? `${b.field.name}:${b.field.values[b.valueIdx]}` : `${b.field.name}:${term.stem}`;
      if (!reasons.has(key)) {
        reasons.set(key, {
          field: b.field.name,
          label: b.field.label,
          text: b.field.facet ? b.field.values[b.valueIdx] : snippet(b.field.values[b.valueIdx], term.stem),
        });
      }
    }
    if (!ok) continue;
    for (const p of q.phrases) {
      const hay = e.fields.flatMap((f) => f.values).join(' \n ').toLowerCase();
      if (!hay.includes(p)) {
        ok = false;
        break;
      }
      total += 2;
    }
    if (!ok) continue;
    results.push({ item: e.item, score: Math.round(total * 100) / 100, matches: [...reasons.values()] });
  }
  return results.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------------------------
// Catalog

export class Learning {
  readonly catalog: Catalog;
  readonly assetsDir: string | null;
  private workshopIdx: Indexed<Workshop>[];
  private guideIdx: Indexed<Guide>[];
  private pathIdx: Indexed<LearningPath>[];
  private bySlug: Map<string, Workshop>;

  constructor(catalog: Catalog, assetsDir: string | null) {
    this.catalog = catalog;
    this.assetsDir = assetsDir;
    this.bySlug = new Map(catalog.workshops.map((w) => [w.slug, w]));
    this.workshopIdx = catalog.workshops.map((w) =>
      index(w, [
        { name: 'phase', label: 'Phase', weight: 10, values: w.phases, facet: true },
        { name: 'outcome', label: 'Outcome', weight: 9, values: w.outcomes, facet: true },
        { name: 'title', label: 'Title', weight: 7, values: [w.title, w.slug.replace(/-/g, ' ')] },
        { name: 'description', label: 'Summary', weight: 4, values: [w.description] },
        { name: 'why', label: 'Why', weight: 4, values: w.why },
        { name: 'when', label: 'When', weight: 3, values: w.when },
        { name: 'participants', label: 'Participants', weight: 2, values: w.participants ? [w.participants] : [] },
        { name: 'what', label: 'Materials', weight: 1, values: w.what },
        { name: 'body', label: 'How to run it', weight: 1, values: [w.body] },
      ]),
    );
    this.guideIdx = catalog.guides.map((g) =>
      index(g, [
        { name: 'title', label: 'Title', weight: 7, values: [g.title] },
        { name: 'topic', label: 'Topic', weight: 4, values: g.topic ? [g.topic] : [] },
        { name: 'description', label: 'Summary', weight: 4, values: [g.description] },
        { name: 'body', label: 'Guide', weight: 1, values: [g.body] },
      ]),
    );
    this.pathIdx = catalog.paths.map((p) =>
      index(p, [
        { name: 'title', label: 'Title', weight: 7, values: [p.title] },
        { name: 'description', label: 'Summary', weight: 4, values: [p.description] },
        { name: 'pages', label: 'Chapter', weight: 3, values: p.pages.map((pg) => pg.title) },
        { name: 'body', label: 'Content', weight: 1, values: [p.body, ...p.pages.map((pg) => pg.body)] },
      ]),
    );
  }

  static load(dir: string | null): Learning {
    const empty: Catalog = { version: 1, source: { name: 'none', repository: null, commit: null, license: '' }, phases: [], outcomes: [], workshops: [], guides: [], paths: [] };
    if (!dir) return new Learning(empty, null);
    const file = path.join(dir, 'catalog.json');
    if (!fs.existsSync(file)) return new Learning(empty, null);
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8')) as Catalog;
    const assets = path.join(dir, 'assets');
    return new Learning(catalog, fs.existsSync(assets) ? assets : null);
  }

  workshop(slug: string): Workshop | undefined {
    return this.bySlug.get(slug);
  }

  hasWorkshop(slug: string): boolean {
    return this.bySlug.has(slug);
  }

  searchWorkshops(query: string, extra: { phase?: string[]; outcome?: string[]; remote?: boolean; maxMinutes?: number } = {}) {
    const q = parseLearningQuery(query);
    const phases = [...(q.filters.phase ?? []), ...(extra.phase ?? []).map((p) => p.toLowerCase())];
    const outcomes = [...(q.filters.outcome ?? []), ...(extra.outcome ?? []).map((o) => o.toLowerCase())];
    const remote = extra.remote ?? (q.filters.remote ? q.filters.remote[0] === 'true' : undefined);
    const max = extra.maxMinutes ?? (q.filters.max ? Number(q.filters.max[0]) : undefined);
    const textMatched: Scored<Workshop>[] = q.terms.length || q.phrases.length ? score(this.workshopIdx, q) : this.workshopIdx.map((e) => ({ item: e.item, score: 0, matches: [] }));
    const filtered = textMatched.filter(({ item: w }) => {
      if (phases.length && !w.phases.some((p) => phases.includes(p.toLowerCase()))) return false;
      if (outcomes.length && !w.outcomes.some((o) => outcomes.includes(o.toLowerCase()))) return false;
      if (remote !== undefined && w.remote_friendly !== remote) return false;
      if (max != null && Number.isFinite(max) && (w.duration_minutes == null || w.duration_minutes > max)) return false;
      return true;
    });
    // Explicit facet filters are reasons too.
    for (const r of filtered) {
      for (const p of r.item.phases) if (phases.includes(p.toLowerCase()) && !r.matches.some((m) => m.field === 'phase' && m.text === p)) r.matches.unshift({ field: 'phase', label: 'Phase', text: p });
      for (const o of r.item.outcomes) if (outcomes.includes(o.toLowerCase()) && !r.matches.some((m) => m.field === 'outcome' && m.text === o)) r.matches.unshift({ field: 'outcome', label: 'Outcome', text: o });
    }
    if (!q.terms.length && !q.phrases.length) filtered.sort((a, b) => a.item.title.localeCompare(b.item.title));
    const count = (pick: (w: Workshop) => string[], vocab: string[]) =>
      vocab.map((name) => ({ name, count: textMatched.filter((r) => pick(r.item).includes(name)).length }));
    return {
      results: filtered,
      facets: { phases: count((w) => w.phases, this.catalog.phases), outcomes: count((w) => w.outcomes, this.catalog.outcomes) },
    };
  }

  searchGuides(query: string) {
    const q = parseLearningQuery(query);
    if (!q.terms.length && !q.phrases.length) return this.catalog.guides.map((g) => ({ item: g, score: 0, matches: [] as MatchReason[] })).sort((a, b) => a.item.title.localeCompare(b.item.title));
    return score(this.guideIdx, q);
  }

  searchPaths(query: string) {
    const q = parseLearningQuery(query);
    if (!q.terms.length && !q.phrases.length) return this.catalog.paths.map((p) => ({ item: p, score: 0, matches: [] as MatchReason[] }));
    return score(this.pathIdx, q);
  }
}
