import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type WorkshopFull } from '../api';
import { ErrorText, Markdown, Spinner } from '../components/ui';
import { LearnSourceNote } from './LearnPage';
import { cx } from '../util';

function useDoc<T>(url: string) {
  const [doc, setDoc] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    setDoc(null);
    setError(null);
    api.get<T>(url).then(setDoc).catch(setError);
    window.scrollTo(0, 0);
  }, [url]);
  return { doc, error };
}

const Back = () => (
  <Link className="link-btn small" to="/learn">
    ← Learn
  </Link>
);

export function WorkshopPage() {
  const { slug } = useParams();
  const { doc: w, error } = useDoc<WorkshopFull>(`/learn/workshops/${slug}`);
  if (error) return <div className="page"><Back /><ErrorText error={error} /></div>;
  if (!w) return <div className="center-page"><Spinner /></div>;
  return (
    <div className="page learn-detail">
      <Back />
      <h1>{w.title}</h1>
      <p className="lead">{w.description}</p>
      <div className="learn-badges">
        {w.phases.map((p) => (
          <Link key={p} className="badge-phase" to={`/learn?phase=${encodeURIComponent(p)}`} title="More workshops for this phase">
            {p}
          </Link>
        ))}
        {w.outcomes.map((o) => (
          <Link key={o} className="badge-outcome" to={`/learn?outcome=${encodeURIComponent(o)}`} title="More workshops with this outcome">
            {o}
          </Link>
        ))}
      </div>
      <div className="workshop-facts">
        {w.length && (
          <div>
            <b>Length</b>
            <span>{w.length}</span>
          </div>
        )}
        {w.participants && (
          <div>
            <b>Participants</b>
            <span>{w.participants}</span>
          </div>
        )}
        <div>
          <b>Format</b>
          <span>{w.remote_friendly ? 'In person or remote' : 'In person'}</span>
        </div>
        {w.miro_template_url && (
          <div>
            <b>Template</b>
            <a href={w.miro_template_url} target="_blank" rel="noopener noreferrer">
              Miro board ↗
            </a>
          </div>
        )}
      </div>
      <div className="workshop-grid">
        <FactList title="Why" items={w.why} />
        <FactList title="When" items={w.when} />
        <FactList title="What you need" items={w.what} />
      </div>
      {w.used_in.length > 0 && (
        <div className="card used-in">
          <h3>Used in your stories</h3>
          <ul className="plain-list">
            {w.used_in.map((u) => (
              <li key={u.story_id}>
                <Link to={`/projects/${u.project_id}/stories/${u.story_id}`}>{u.name}</Link> <span className="muted small">· {u.project_name} · {u.current_state}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <h2>How to run it</h2>
      <Markdown text={w.body} className="learn-body" />
      <LearnSourceNote />
    </div>
  );
}

function FactList({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="card fact-list">
      <h3>{title}</h3>
      {items.map((t, i) => (
        <Markdown key={i} text={t} />
      ))}
    </div>
  );
}

interface GuideDoc {
  title: string;
  description: string;
  topic: string | null;
  authors: string[];
  body: string;
}

export function GuidePage() {
  const { slug } = useParams();
  const { doc: g, error } = useDoc<GuideDoc>(`/learn/guides/${slug}`);
  if (error) return <div className="page"><Back /><ErrorText error={error} /></div>;
  if (!g) return <div className="center-page"><Spinner /></div>;
  return (
    <div className="page learn-detail">
      <Back />
      <h1>{g.title}</h1>
      {g.description && <p className="lead">{g.description}</p>}
      <p className="muted small">
        {g.topic}
        {g.authors.length > 0 && <> · by {g.authors.join(', ')}</>}
      </p>
      <Markdown text={g.body} className="learn-body" />
      <LearnSourceNote />
    </div>
  );
}

interface PathDoc {
  title: string;
  description: string;
  experience: string | null;
  duration_minutes: number | null;
  body: string;
  pages: { slug: string; title: string; description: string; body: string }[];
}

export function PathPage() {
  const { slug, page } = useParams();
  const { doc: p, error } = useDoc<PathDoc>(`/learn/paths/${slug}`);
  useEffect(() => window.scrollTo(0, 0), [page]);
  if (error) return <div className="page"><Back /><ErrorText error={error} /></div>;
  if (!p) return <div className="center-page"><Spinner /></div>;
  const idx = page ? p.pages.findIndex((x) => x.slug === page) : -1;
  const current = idx >= 0 ? p.pages[idx] : null;
  return (
    <div className="page learn-detail path-layout">
      <aside className="path-toc">
        <Back />
        <h3>
          <Link to={`/learn/paths/${slug}`}>{p.title}</Link>
        </h3>
        <ol>
          {p.pages.map((x) => (
            <li key={x.slug} className={cx(x.slug === page && 'active')}>
              <Link to={`/learn/paths/${slug}/${x.slug}`}>{x.title}</Link>
            </li>
          ))}
        </ol>
      </aside>
      <article>
        <h1>{current ? current.title : p.title}</h1>
        {!current && (
          <p className="muted small">
            {p.experience && <>{p.experience} · </>}
            {p.duration_minutes && <>about {Math.round(p.duration_minutes / 60) || 1} h · </>}
            {p.pages.length} chapters
          </p>
        )}
        <Markdown text={current ? current.body : p.body} className="learn-body" />
        <div className="row gap path-nav">
          {idx > 0 && <Link to={`/learn/paths/${slug}/${p.pages[idx - 1].slug}`}>← {p.pages[idx - 1].title}</Link>}
          {idx === 0 && <Link to={`/learn/paths/${slug}`}>← Overview</Link>}
          <div className="spacer" />
          {idx + 1 < p.pages.length && <Link to={`/learn/paths/${slug}/${p.pages[idx + 1].slug}`}>{p.pages[idx + 1].title} →</Link>}
        </div>
        <LearnSourceNote />
      </article>
    </div>
  );
}
