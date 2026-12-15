import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import fs from 'node:fs';
import path from 'node:path';
import { requireUser } from '../app.js';
import { notFound } from '../lib/errors.js';
import type { Guide, LearningPath, MatchReason, Workshop } from '../services/learning.js';

const Reason = Type.Object({ field: Type.String(), label: Type.String(), text: Type.String() });
const Facet = Type.Object({ name: Type.String(), count: Type.Integer() });

const workshopSummaryFields = {
  slug: Type.String(),
  title: Type.String(),
  description: Type.String(),
  phases: Type.Array(Type.String(), { description: 'Engagement phases the workshop is typically run in (Kickoff, Discovery, Framing, …)' }),
  outcomes: Type.Array(Type.String(), { description: 'What the workshop helps achieve (derived from its purpose at import time)' }),
  remote_friendly: Type.Boolean(),
  length: Type.Union([Type.Null(), Type.String()]),
  duration_minutes: Type.Union([Type.Null(), Type.Integer()], { description: 'Upper bound of the typical length, in minutes' }),
  participants: Type.Union([Type.Null(), Type.String()]),
  cover_url: Type.Union([Type.Null(), Type.String()]),
};

const WorkshopSummary = Type.Object({
  kind: Type.Literal('workshop'),
  ...workshopSummaryFields,
  why: Type.Array(Type.String()),
  when: Type.Array(Type.String()),
  score: Type.Number(),
  matches: Type.Array(Reason, { description: 'Why this workshop matched the query' }),
});

const WorkshopFull = Type.Object({
  kind: Type.Literal('workshop'),
  ...workshopSummaryFields,
  tags: Type.Array(Type.String()),
  why: Type.Array(Type.String()),
  when: Type.Array(Type.String()),
  what: Type.Array(Type.String(), { description: 'Materials (Markdown)' }),
  miro_template_url: Type.Union([Type.Null(), Type.String()]),
  body: Type.String({ description: 'How to run it (Markdown)' }),
  updated: Type.Union([Type.Null(), Type.String()]),
  used_in: Type.Array(
    Type.Object({ story_id: Type.Integer(), project_id: Type.Integer(), project_name: Type.String(), name: Type.String(), current_state: Type.String() }),
    { description: 'Stories in your projects tagged with this workshop' },
  ),
});

const DocSummary = Type.Object({
  kind: Type.String(),
  slug: Type.String(),
  title: Type.String(),
  description: Type.String(),
  topic: Type.Optional(Type.Union([Type.Null(), Type.String()])),
  pages: Type.Optional(Type.Integer()),
  score: Type.Number(),
  matches: Type.Array(Reason),
});

const summary = (w: Workshop, score = 0, matches: MatchReason[] = []) => ({
  kind: 'workshop' as const,
  slug: w.slug,
  title: w.title,
  description: w.description,
  phases: w.phases,
  outcomes: w.outcomes,
  remote_friendly: w.remote_friendly,
  length: w.length,
  duration_minutes: w.duration_minutes,
  participants: w.participants,
  cover_url: w.cover_url,
  why: w.why,
  when: w.when,
  score,
  matches,
});

const QUERY_HELP =
  'Free text (stemmed, every word must match): phases and outcomes rank highest, then title, then summary / why / when, then the body. Filters: `phase:discovery`, `outcome:prioritization` (quote multi-word values: `outcome:"user research"`), `remote:true`, `max:60` (fits in 60 minutes). Each result lists the reasons it matched.';

export async function learningRoutes(app: FastifyInstance) {
  const ctx = app.ctx;
  const learning = () => ctx.learning;

  app.get(
    '/learn',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Learning section overview',
        description: 'Vocabularies (phases, outcomes) and counts for the imported learning content, plus its source and license.',
        response: {
          200: Type.Object({
            source: Type.Object({ name: Type.String(), repository: Type.Union([Type.Null(), Type.String()]), commit: Type.Union([Type.Null(), Type.String()]), license: Type.String() }),
            phases: Type.Array(Facet),
            outcomes: Type.Array(Facet),
            counts: Type.Object({ workshops: Type.Integer(), guides: Type.Integer(), paths: Type.Integer() }),
          }),
        },
      },
    },
    async (req) => {
      requireUser(req);
      const c = learning().catalog;
      const all = learning().searchWorkshops('');
      return {
        source: c.source,
        phases: all.facets.phases,
        outcomes: all.facets.outcomes,
        counts: { workshops: c.workshops.length, guides: c.guides.length, paths: c.paths.length },
      };
    },
  );

  app.get(
    '/learn/workshops',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Search workshops',
        description: QUERY_HELP,
        querystring: Type.Object({
          query: Type.Optional(Type.String({ maxLength: 500 })),
          phase: Type.Optional(Type.String({ description: 'Comma separated phases' })),
          outcome: Type.Optional(Type.String({ description: 'Comma separated outcomes' })),
          remote: Type.Optional(Type.Boolean()),
          max_minutes: Type.Optional(Type.Integer({ minimum: 1 })),
        }),
        response: {
          200: Type.Object({
            total: Type.Integer(),
            results: Type.Array(WorkshopSummary),
            facets: Type.Object({ phases: Type.Array(Facet), outcomes: Type.Array(Facet) }),
          }),
        },
      },
    },
    async (req) => {
      requireUser(req);
      const q = req.query as any;
      const split = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
      const { results, facets } = learning().searchWorkshops(q.query ?? '', {
        phase: split(q.phase),
        outcome: split(q.outcome),
        remote: q.remote,
        maxMinutes: q.max_minutes,
      });
      return { total: results.length, results: results.map((r) => summary(r.item, r.score, r.matches)), facets };
    },
  );

  app.get(
    '/learn/workshops/:slug',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Get a workshop',
        description: 'Full workshop, including how to run it and the stories in your projects tagged with it.',
        params: Type.Object({ slug: Type.String() }),
        response: { 200: WorkshopFull },
      },
    },
    async (req) => {
      const u = requireUser(req);
      const w = learning().workshop((req.params as any).slug);
      if (!w) throw notFound('Workshop');
      const used_in = ctx.db.all(
        `SELECT s.id AS story_id, s.project_id, p.name AS project_name, s.name, s.current_state
           FROM story_workshops sw JOIN stories s ON s.id = sw.story_id JOIN projects p ON p.id = s.project_id
          WHERE sw.workshop_slug = ? AND (s.project_id IN (SELECT project_id FROM memberships WHERE user_id = ?) OR ? = 1)
          ORDER BY s.updated_at DESC LIMIT 50`,
        [w.slug, u.id, u.is_admin ? 1 : 0],
      );
      return {
        ...summary(w),
        tags: w.tags,
        what: w.what,
        miro_template_url: w.miro_template_url,
        body: w.body,
        updated: w.updated,
        used_in,
      };
    },
  );

  const docSummary = (kind: string, d: Guide | LearningPath, score: number, matches: MatchReason[]) => ({
    kind,
    slug: d.slug,
    title: d.title,
    description: d.description,
    ...('topic' in d ? { topic: d.topic } : {}),
    ...('pages' in d ? { pages: d.pages.length } : {}),
    score,
    matches,
  });

  app.get(
    '/learn/guides',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Search guides',
        querystring: Type.Object({ query: Type.Optional(Type.String({ maxLength: 500 })) }),
        response: { 200: Type.Array(DocSummary) },
      },
    },
    async (req) => {
      requireUser(req);
      return learning().searchGuides((req.query as any).query ?? '').map((r) => docSummary('guide', r.item, r.score, r.matches));
    },
  );

  app.get(
    '/learn/guides/:slug',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Get a guide',
        params: Type.Object({ slug: Type.String() }),
        response: {
          200: Type.Object({
            kind: Type.Literal('guide'),
            slug: Type.String(),
            title: Type.String(),
            description: Type.String(),
            topic: Type.Union([Type.Null(), Type.String()]),
            authors: Type.Array(Type.String()),
            body: Type.String(),
            updated: Type.Union([Type.Null(), Type.String()]),
          }),
        },
      },
    },
    async (req) => {
      requireUser(req);
      const g = learning().catalog.guides.find((x) => x.slug === (req.params as any).slug);
      if (!g) throw notFound('Guide');
      return { kind: 'guide' as const, slug: g.slug, title: g.title, description: g.description, topic: g.topic, authors: g.authors, body: g.body, updated: g.updated };
    },
  );

  app.get(
    '/learn/paths',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Search learning paths',
        querystring: Type.Object({ query: Type.Optional(Type.String({ maxLength: 500 })) }),
        response: { 200: Type.Array(DocSummary) },
      },
    },
    async (req) => {
      requireUser(req);
      return learning().searchPaths((req.query as any).query ?? '').map((r) => docSummary('learning_path', r.item, r.score, r.matches));
    },
  );

  const PathPage = Type.Object({ slug: Type.String(), title: Type.String(), description: Type.String(), body: Type.String() });
  app.get(
    '/learn/paths/:slug',
    {
      schema: {
        tags: ['Learning'],
        summary: 'Get a learning path',
        description: 'The overview and every chapter, in order.',
        params: Type.Object({ slug: Type.String() }),
        response: {
          200: Type.Object({
            kind: Type.Literal('learning_path'),
            slug: Type.String(),
            title: Type.String(),
            description: Type.String(),
            experience: Type.Union([Type.Null(), Type.String()]),
            duration_minutes: Type.Union([Type.Null(), Type.Integer()]),
            tags: Type.Array(Type.String()),
            body: Type.String(),
            pages: Type.Array(PathPage),
          }),
        },
      },
    },
    async (req) => {
      requireUser(req);
      const p = learning().catalog.paths.find((x) => x.slug === (req.params as any).slug);
      if (!p) throw notFound('Learning path');
      return { kind: 'learning_path' as const, ...p };
    },
  );

  // Images and files referenced by learning content. Not part of the documented API.
  app.get('/learn/assets/*', { schema: { hide: true } }, async (req, reply) => {
    const dir = learning().assetsDir;
    if (!dir) throw notFound('File');
    const rel = decodeURIComponent((req.params as any)['*'] ?? '');
    const file = path.resolve(dir, rel);
    // Contain the path to the assets directory (no ../ escapes, no absolute paths).
    if (!file.startsWith(path.resolve(dir) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw notFound('File');
    const ext = path.extname(file).toLowerCase();
    const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.pdf': 'application/pdf' }[ext];
    if (!type) throw notFound('File');
    reply.header('Content-Type', type);
    reply.header('Cache-Control', 'public, max-age=86400');
    reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    return reply.send(fs.createReadStream(file));
  });
}
