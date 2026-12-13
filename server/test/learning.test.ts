/** Learning section: workshop search (phase / outcome / purpose), detail pages, assets, and tagging workshops on stories. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, signup, type Client } from './helpers.js';
import { stem, parseLearningQuery } from '../src/services/learning.js';

let app: Awaited<ReturnType<typeof testApp>>;
let a: Client;
let outsider: Client;
let pid: number;

before(async () => {
  app = await testApp();
  a = await signup(app, 'Learner One');
  outsider = await signup(app, 'Learner Outsider');
  pid = (await a.post('/projects', { name: 'Learning project' })).id;
});
after(async () => app.cleanup());

const search = async (q: string, extra = '') => (await a.get(`/learn/workshops?query=${encodeURIComponent(q)}${extra}`)) as { total: number; results: any[]; facets: any };

test('the imported catalog is available', async () => {
  const info = await a.get('/learn');
  assert.ok(info.counts.workshops >= 40, `workshops: ${info.counts.workshops}`);
  assert.ok(info.counts.guides >= 20);
  assert.ok(info.counts.paths >= 10);
  assert.equal(info.source.license, 'Apache-2.0');
  assert.ok(info.phases.some((p: any) => p.name === 'Discovery' && p.count > 10));
  assert.ok(info.outcomes.some((o: any) => o.name === 'Prioritization' && o.count > 5));
});

test('searching a phase brings up the workshops run in that phase first, with the reason shown', async () => {
  const r = await search('Discovery');
  const tagged = r.results.filter((w) => w.phases.includes('Discovery'));
  assert.ok(tagged.length >= 15);
  // Every Discovery-phase workshop ranks above every workshop that merely mentions the word.
  const firstUntagged = r.results.findIndex((w) => !w.phases.includes('Discovery'));
  assert.ok(firstUntagged === -1 || firstUntagged >= tagged.length, 'phase matches come first');
  for (const w of tagged) assert.ok(w.matches.some((m: any) => m.field === 'phase' && m.text === 'Discovery'), `${w.slug} explains its match`);
});

test('searching an outcome finds workshops by purpose, whatever the spelling', async () => {
  const us = await search('prioritization');
  const uk = await search('prioritise');
  assert.deepEqual(uk.results.map((w) => w.slug), us.results.map((w) => w.slug));
  const top = us.results.slice(0, 5);
  for (const w of top) assert.ok(w.outcomes.includes('Prioritization'), `${w.slug} is about prioritization`);
  assert.ok(top.some((w) => w.matches.some((m: any) => m.field === 'outcome' && m.text === 'Prioritization')));
  assert.ok(us.results.some((w) => w.slug === 'story-mapping'), 'found by purpose even without the word in its title');
});

test('combining words narrows results (every word must match)', async () => {
  const both = await search('discovery prioritization');
  assert.ok(both.total > 0);
  for (const w of both.results) {
    const reasons = w.matches.map((m: any) => `${m.field}:${m.text}`).join(' ');
    assert.ok(/discover/i.test(reasons + JSON.stringify(w)) && /priorit/i.test(reasons + JSON.stringify(w)), w.slug);
  }
  assert.ok(both.total < (await search('discovery')).total);
});

test('filters: phase, outcome, remote and duration', async () => {
  const delivery = await search('', '&phase=Delivery');
  assert.ok(delivery.total > 0 && delivery.results.every((w) => w.phases.includes('Delivery')));
  const viaQuery = await search('phase:delivery');
  assert.equal(viaQuery.total, delivery.total);
  const research = await search('outcome:"user research"');
  assert.ok(research.total > 0 && research.results.every((w) => w.outcomes.includes('User research')));
  const short = await search('', '&max_minutes=30');
  assert.ok(short.results.every((w) => w.duration_minutes != null && w.duration_minutes <= 30));
  const remote = await search('remote:true');
  assert.ok(remote.results.every((w) => w.remote_friendly));
});

test('workshop details include how to run it; unknown slugs 404', async () => {
  const w = await a.get('/learn/workshops/event-storming');
  assert.equal(w.slug, 'event-storming');
  assert.ok(w.body.length > 500);
  assert.ok(!/\{\{[<%]/.test(w.body), 'Hugo shortcodes are converted');
  assert.ok(Array.isArray(w.used_in));
  assert.equal((await a.req('GET', '/learn/workshops/not-a-workshop')).status, 404);
});

test('guides and learning paths are searchable and readable', async () => {
  const guides = await a.get('/learn/guides?query=discovery');
  assert.ok(guides.length > 0 && guides[0].matches.length > 0);
  const paths = await a.get('/learn/paths');
  assert.ok(paths.length >= 10);
  const p = await a.get(`/learn/paths/${paths[0].slug}`);
  assert.ok(p.pages.length > 0);
  assert.equal(p.pages.length, paths[0].pages);
});

test('internal links and images are rewritten to Tracker routes', async () => {
  const all = await a.get('/learn/workshops');
  let images = 0;
  for (const s of all.results.slice(0, 15)) {
    const w = await a.get(`/learn/workshops/${s.slug}`);
    assert.ok(!/\]\(\/practices\//.test(w.body), `${s.slug} has an un-rewritten /practices/ link`);
    for (const m of w.body.matchAll(/\/api\/v1\/learn\/assets\/[^)"\s]+/g)) {
      images++;
      const res = await app.inject({ method: 'GET', url: m[0] });
      assert.equal(res.statusCode, 200, m[0]);
      assert.match(String(res.headers['content-type']), /^(image\/|application\/pdf)/);
    }
  }
  assert.ok(images > 0, 'some workshops embed images');
});

test('asset paths cannot escape the assets directory', async () => {
  for (const url of [
    '/api/v1/learn/assets/../catalog.json',
    '/api/v1/learn/assets/..%2Fcatalog.json',
    '/api/v1/learn/assets/%2e%2e/%2e%2e/server/package.json',
    '/api/v1/learn/assets/..%2F..%2F..%2Fetc%2Fpasswd',
  ]) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 404, url);
  }
});

test('learning API requires sign-in', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/learn/workshops' })).statusCode, 401);
});

test('workshops can be tagged on stories, searched, and seen from the workshop', async () => {
  const s = await a.post(`/projects/${pid}/stories`, { name: 'Run an event storm with the domain experts', workshop_slugs: ['event-storming'] });
  assert.deepEqual(s.workshops.map((w: any) => w.slug), ['event-storming']);
  assert.ok(s.workshops[0].title.length > 3);

  const bad = await a.req('POST', `/projects/${pid}/stories`, { name: 'x', workshop_slugs: ['made-up-workshop'] });
  assert.equal(bad.status, 400);

  const updated = await a.put(`/projects/${pid}/stories/${s.id}`, { workshop_slugs: ['event-storming', 'ubiquitous-language'] });
  assert.deepEqual(updated.workshops.map((w: any) => w.slug), ['event-storming', 'ubiquitous-language']);
  const history = await a.get(`/projects/${pid}/stories/${s.id}/activity`);
  assert.deepEqual(history[0].changes[0].new_values.workshop_slugs, ['event-storming', 'ubiquitous-language'], 'tagging is recorded in history');

  const found = await a.get(`/projects/${pid}/search?query=${encodeURIComponent('workshop:ubiquitous-language')}`);
  assert.deepEqual(found.stories.map((x: any) => x.id), [s.id]);
  const byTitle = await a.get(`/projects/${pid}/search?query=${encodeURIComponent('workshop:"event storm"')}`);
  assert.deepEqual(byTitle.stories.map((x: any) => x.id), [s.id]);

  const w = await a.get('/learn/workshops/event-storming');
  assert.ok(w.used_in.some((u: any) => u.story_id === s.id && u.project_name === 'Learning project'));
  const theirs = await outsider.get('/learn/workshops/event-storming');
  assert.ok(!theirs.used_in.some((u: any) => u.story_id === s.id), 'other people do not see stories from projects they are not in');

  const clone = await a.post(`/projects/${pid}/stories/${s.id}/clone`);
  assert.equal(clone.workshops.length, 2, 'clones keep their workshops');
  const cleared = await a.put(`/projects/${pid}/stories/${s.id}`, { workshop_slugs: [] });
  assert.deepEqual(cleared.workshops, []);
});

test('stemming and query parsing', () => {
  for (const [a, b] of [
    ['prioritization', 'prioritize'],
    ['prioritising', 'prioritized'],
    ['discovery', 'discover'],
    ['interviews', 'interview'],
    ['mapping', 'map'],
    ['planning', 'plans'],
  ]) {
    assert.equal(stem(a), stem(b), `${a}→${stem(a)} vs ${b}→${stem(b)}`);
  }
  assert.notEqual(stem('prior'), stem('prioritization'), 'no false friends');
  const q = parseLearningQuery('phase:discovery outcome:"user research" "story map" kickoff');
  assert.deepEqual(q.filters, { phase: ['discovery'], outcome: ['user research'] });
  assert.deepEqual(q.phrases, ['story map']);
  assert.deepEqual(q.terms.map((t) => t.raw), ['story', 'map', 'kickoff']);
});
