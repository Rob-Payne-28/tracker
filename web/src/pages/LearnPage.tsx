import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs, type DocSummary, type Facet, type MatchReason, type WorkshopSummary } from '../api';
import { ErrorText, Spinner } from '../components/ui';
import { cx } from '../util';

type Tab = 'workshops' | 'guides' | 'paths';

interface WorkshopResults {
  total: number;
  results: WorkshopSummary[];
  facets: { phases: Facet[]; outcomes: Facet[] };
}

/** Highlight query words (by prefix, so "priorit" lights up "prioritize" and "prioritization"). */
export function Highlight({ text, words }: { text: string; words: string[] }) {
  const parts = useMemo(() => {
    const stems = words.map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, Math.max(3, Math.min(w.length, 6)))).filter((w) => w.length >= 3);
    if (!stems.length) return [text];
    const re = new RegExp(`\\b(${stems.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[a-z]*`, 'gi');
    const out: ReactNode[] = [];
    let last = 0;
    for (const m of text.matchAll(re)) {
      out.push(text.slice(last, m.index));
      out.push(<mark key={m.index}>{m[0]}</mark>);
      last = m.index! + m[0].length;
    }
    out.push(text.slice(last));
    return out;
  }, [text, words]);
  return <>{parts}</>;
}

const queryWords = (q: string) => q.replace(/[a-z_]+:("[^"]*"|\S+)/gi, ' ').split(/\s+/).filter(Boolean);

export function LearnPage() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'workshops';
  const query = params.get('q') ?? '';
  const phases = (params.get('phase') ?? '').split(',').filter(Boolean);
  const outcomes = (params.get('outcome') ?? '').split(',').filter(Boolean);
  const remote = params.get('remote') === 'true';
  const max = params.get('max') ?? '';
  const [draft, setDraft] = useState(query);
  const [workshops, setWorkshops] = useState<WorkshopResults | null>(null);
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next, { replace: true });
  };
  const toggle = (key: 'phase' | 'outcome', list: string[], value: string) =>
    set({ [key]: (list.includes(value) ? list.filter((x) => x !== value) : [...list, value]).join(',') || null });

  useEffect(() => setDraft(query), [query]);
  // Search as you type (debounced).
  useEffect(() => {
    const t = setTimeout(() => draft !== query && set({ q: draft || null }), 250);
    return () => clearTimeout(t);
  }, [draft]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setError(null);
    if (tab === 'workshops') {
      setWorkshops(null);
      api
        .get<WorkshopResults>(`/learn/workshops${qs({ query, phase: phases.join(','), outcome: outcomes.join(','), remote: remote || undefined, max_minutes: max || undefined })}`)
        .then(setWorkshops)
        .catch(setError);
    } else {
      setDocs(null);
      api.get<DocSummary[]>(`/learn/${tab}${qs({ query })}`).then(setDocs).catch(setError);
    }
  }, [tab, query, params.get('phase'), params.get('outcome'), remote, max]); // eslint-disable-line react-hooks/exhaustive-deps

  const words = queryWords(query);

  return (
    <div className="page learn-page">
      <div className="row gap wrap">
        <h1>Learn</h1>
        <div className="spacer" />
        <nav className="tabs small learn-tabs">
          {(['workshops', 'guides', 'paths'] as Tab[]).map((t) => (
            <button key={t} className={cx('tab', tab === t && 'active')} onClick={() => set({ tab: t === 'workshops' ? null : t })}>
              {t === 'paths' ? 'Learning paths' : t[0].toUpperCase() + t.slice(1)}
            </button>
          ))}
        </nav>
      </div>
      <input
        className="learn-search"
        type="search"
        autoFocus
        placeholder={tab === 'workshops' ? 'Search workshops — try "discovery", "prioritization", "risks", or phase:framing' : 'Search…'}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        aria-label="Search learning content"
      />

      {tab === 'workshops' && workshops && (
        <div className="facets">
          <FacetRow label="Phase" facets={workshops.facets.phases} selected={phases} onToggle={(v) => toggle('phase', phases, v)} />
          <FacetRow label="Outcome" facets={workshops.facets.outcomes} selected={outcomes} onToggle={(v) => toggle('outcome', outcomes, v)} />
          <div className="facet-row">
            <span className="facet-label">Format</span>
            <button className={cx('facet', remote && 'on')} onClick={() => set({ remote: remote ? null : 'true' })}>
              Remote-friendly
            </button>
            <select value={max} onChange={(e) => set({ max: e.target.value || null })} aria-label="Maximum length">
              <option value="">Any length</option>
              <option value="30">≤ 30 min</option>
              <option value="60">≤ 1 hour</option>
              <option value="120">≤ 2 hours</option>
            </select>
            {(phases.length > 0 || outcomes.length > 0 || remote || max) && (
              <button className="link-btn small" onClick={() => set({ phase: null, outcome: null, remote: null, max: null })}>
                Clear filters
              </button>
            )}
          </div>
        </div>
      )}

      <ErrorText error={error} />
      {tab === 'workshops' && !workshops && !error && <Spinner />}
      {tab === 'workshops' && workshops && (
        <>
          <div className="muted small result-count">
            {workshops.total} workshop{workshops.total === 1 ? '' : 's'}
            {query && <> for “{query}”</>}
          </div>
          <div className="learn-results">
            {workshops.results.map((w) => (
              <WorkshopCard key={w.slug} w={w} words={words} activePhases={phases} activeOutcomes={outcomes} />
            ))}
            {workshops.total === 0 && <div className="empty">No workshops match. Try fewer words or clear the filters.</div>}
          </div>
        </>
      )}
      {tab !== 'workshops' && !docs && !error && <Spinner />}
      {tab !== 'workshops' && docs && (
        <div className="learn-results">
          {docs.map((d) => (
            <Link key={d.slug} className="learn-card" to={`/learn/${tab}/${d.slug}`}>
              <div className="learn-card-title">{d.title}</div>
              {d.description && <div className="learn-card-desc">{d.description}</div>}
              <div className="learn-badges">
                {d.topic && <span className="badge-topic">{d.topic}</span>}
                {d.pages != null && <span className="muted small">{d.pages} chapters</span>}
              </div>
              <Reasons matches={d.matches} words={words} />
            </Link>
          ))}
          {docs.length === 0 && <div className="empty">Nothing matches.</div>}
        </div>
      )}
      <LearnSourceNote />
    </div>
  );
}

function FacetRow({ label, facets, selected, onToggle }: { label: string; facets: Facet[]; selected: string[]; onToggle: (v: string) => void }) {
  return (
    <div className="facet-row">
      <span className="facet-label">{label}</span>
      {facets
        .filter((f) => f.count > 0 || selected.includes(f.name))
        .map((f) => (
          <button key={f.name} className={cx('facet', selected.includes(f.name) && 'on')} onClick={() => onToggle(f.name)} aria-pressed={selected.includes(f.name)}>
            {f.name} <span className="facet-count">{f.count}</span>
          </button>
        ))}
    </div>
  );
}

function WorkshopCard({ w, words, activePhases, activeOutcomes }: { w: WorkshopSummary; words: string[]; activePhases: string[]; activeOutcomes: string[] }) {
  const matchedPhases = new Set([...activePhases, ...w.matches.filter((m) => m.field === 'phase').map((m) => m.text)]);
  const matchedOutcomes = new Set([...activeOutcomes, ...w.matches.filter((m) => m.field === 'outcome').map((m) => m.text)]);
  return (
    <Link className="learn-card" to={`/learn/workshops/${w.slug}`}>
      {w.cover_url && <img className="learn-cover" src={w.cover_url} alt="" loading="lazy" />}
      <div className="learn-card-main">
        <div className="learn-card-title">{w.title}</div>
        <div className="learn-card-desc">{w.description}</div>
        <div className="learn-badges">
          {w.phases.map((p) => (
            <span key={p} className={cx('badge-phase', matchedPhases.has(p) && 'hit')} title="Phase">
              {p}
            </span>
          ))}
          {w.outcomes.map((o) => (
            <span key={o} className={cx('badge-outcome', matchedOutcomes.has(o) && 'hit')} title="Outcome (derived from the workshop's purpose)">
              {o}
            </span>
          ))}
        </div>
        <div className="learn-meta muted small">
          {w.length && <span>⏱ {w.length}</span>}
          {w.participants && <span>👥 {w.participants}</span>}
          {w.remote_friendly && <span>💻 Remote-friendly</span>}
        </div>
        <Reasons matches={w.matches.filter((m) => m.field !== 'phase' && m.field !== 'outcome')} words={words} />
      </div>
    </Link>
  );
}

function Reasons({ matches, words }: { matches: MatchReason[]; words: string[] }) {
  if (!matches.length) return null;
  return (
    <ul className="reasons">
      {matches.slice(0, 3).map((m, i) => (
        <li key={i}>
          <span className="reason-label">{m.label}:</span> <Highlight text={m.text} words={words} />
        </li>
      ))}
    </ul>
  );
}

export function LearnSourceNote() {
  const [src, setSrc] = useState<{ name: string; repository: string | null; license: string } | null>(null);
  useEffect(() => {
    api.get<{ source: typeof src }>('/learn').then((r) => setSrc(r.source)).catch(() => {});
  }, []);
  if (!src || src.name === 'none') return null;
  return (
    <p className="muted small learn-source">
      Content from the {src.repository ? <a href={src.repository.replace(/\.git$/, '')}>{src.name}</a> : src.name}, licensed under {src.license}. Outcomes are derived automatically from each
      workshop's purpose.
    </p>
  );
}
