#!/usr/bin/env node
/**
 * Import a Labs Practices Site checkout (Hugo) into Tracker's learning section.
 *
 *   node scripts/import-learning.mjs /path/to/labs-practices-site [--out learning] [--optimize]
 *
 * Produces:
 *   learning/catalog.json   workshops, guides and learning paths (Markdown bodies, metadata)
 *   learning/assets/...     images referenced by the content
 *   learning/LICENSE        the source's license (Apache-2.0), plus learning/NOTICE.md
 *
 * --optimize downsizes large images with ImageMagick (`magick` or `convert`) when available.
 *
 * Re-run whenever the site changes; the output is deterministic for a given checkout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import YAML from 'yaml';

const args = process.argv.slice(2);
const site = args.find((a) => !a.startsWith('--'));
if (!site) {
  console.error('usage: node scripts/import-learning.mjs <labs-practices-site> [--out learning] [--optimize]');
  process.exit(1);
}
const outIdx = args.indexOf('--out');
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.resolve(outIdx >= 0 ? args[outIdx + 1] : path.join(repoRoot, 'learning'));
const OPTIMIZE = args.includes('--optimize');
const CONTENT = path.join(site, 'content');
const ASSET_URL = '/api/v1/learn/assets';

// ---------------------------------------------------------------------------------------------
// Vocabularies

/** Engagement phases, taken from workshop tags. */
const PHASES = ['Kickoff', 'Discovery', 'Framing', 'Inception', 'Scoping', 'Delivery', 'Transition', 'Modernization'];

/**
 * Outcomes describe what a workshop is *for*. The site has no such field, so they are derived from
 * each workshop's title, description, "why" and "when" text with these rules. Edit and re-import to tune.
 */
const OUTCOMES = [
  ['Prioritization', /priorit|\brank|stack.?rank|2x2|valuation|\btrade.?off|most important|what to (build|focus)/i],
  ['Alignment', /\balign|shared understanding|\bagree|consensus|common language|working agreement|expectations|same page/i],
  ['User research', /\bresearch|interview|usability|\binsight|synthes|user test|talk(ing)? to users/i],
  ['Ideation', /\bideat|brainstorm|\bideas?\b|sketch|design studio|generate (many|lots of)? ?solutions|divergent/i],
  ['Risk & assumptions', /\brisk|assumption|pre-?mortem|mitigat|what could go wrong|unknowns/i],
  ['Planning & scoping', /\bplan(ning)?\b|\bscope|roadmap|backlog|story map|estimat|iteration|release/i],
  ['Retrospection & feedback', /\bretro|feedback|futurespective|reflect on (the|our|what|how)|lessons learned|post-?mortem|plus.?delta/i],
  ['Team health', /team (health|building|values)|morale|psychological safety|get to know|working style|user manual|trust/i],
  ['Mapping journeys & systems', /\bmap\b|mapping|journey|blueprint|value stream|ecosystem|path to production/i],
  ['Domain modeling', /\bdomain|bounded context|event storm|ubiquitous language|aggregate|\bboris\b|\bswift\b/i],
  ['Stakeholders & roles', /stakeholder|\broles?\b|accountabilit|leadership|decision.?mak/i],
  ['Goals & success measures', /\bgoals?\b|anti-?goals|\boutcomes?\b|objective|success (metric|measure|criteria)|north star|\bkpi/i],
  ['Personas & users', /\bpersonas?\b|target users?|user types|who (are )?our users/i],
  ['Problem definition', /problem (statement|space|definition|prioriti)|define the problem|pain points?|problems? (to solve|worth solving)|(define|understand|frame) the problem/i],
];

// ---------------------------------------------------------------------------------------------
// Helpers

const read = (f) => fs.readFileSync(f, 'utf8');
const exists = (f) => fs.existsSync(f);

function parseDoc(file) {
  const text = read(file);
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { fm: {}, body: text };
  let fm = {};
  try {
    fm = YAML.parse(m[1], { uniqueKeys: false }) ?? {}; // Hugo tolerates duplicate keys (last wins)
  } catch (e) {
    console.warn(`  ! could not parse front matter in ${path.relative(site, file)}: ${e.message}`);
  }
  return { fm, body: m[2] };
}

const asList = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map((x) => String(x).trim()).filter(Boolean);
const strip = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Convert Hugo shortcodes into plain Markdown. */
function convertShortcodes(md) {
  return (
    md
      // callouts / asides → blockquotes
      .replace(/\{\{[<%]\s*(callout|aside)[^%>]*[%>]\}\}([\s\S]*?)\{\{[<%]\s*\/\s*(callout|aside)\s*[%>]\}\}/g, (_, _k, inner) =>
        inner
          .trim()
          .split('\n')
          .map((l) => `> ${l}`.trimEnd())
          .join('\n'),
      )
      .replace(/\{\{[<%]\s*youtube\s+(?:id=)?"?([\w-]+)"?[^%>]*[%>]\}\}/g, '[Watch on YouTube](https://www.youtube.com/watch?v=$1)')
      .replace(/\{\{[<%]\s*tweet\s+[^%>]*[%>]\}\}/g, '')
      // structural wrappers (section, table, …) are dropped, keeping their content
      .replace(/\{\{[<%]\s*\/?\s*[\w-]+[^%>]*[%>]\}\}/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

// ---------------------------------------------------------------------------------------------
// Assets & links

fs.rmSync(path.join(OUT, 'assets'), { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'assets'), { recursive: true });
let assetCount = 0;
let assetBytes = 0;

function copyAsset(src, rel) {
  const dest = path.join(OUT, 'assets', rel);
  if (!exists(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    assetCount++;
  }
  return `${ASSET_URL}/${rel.split(path.sep).map(encodeURIComponent).join('/')}`;
}

/** Rewrite image and link targets in a Markdown/HTML body. */
function rewrite(md, docDir, assetPrefix, aliases) {
  const resolveImage = (target) => {
    if (/^(https?:|data:|mailto:|#)/.test(target)) return target;
    const clean = decodeURIComponent(target.split(/[?#]/)[0]);
    const candidates = clean.startsWith('/')
      ? [path.join(site, 'static', clean), path.join(CONTENT, clean)]
      : [path.join(docDir, clean)];
    for (const c of candidates) {
      if (exists(c) && fs.statSync(c).isFile()) {
        const rel = clean.startsWith('/') ? path.join('static', clean) : path.join(assetPrefix, clean);
        return copyAsset(c, rel.replace(/^[/\\]+/, ''));
      }
    }
    return target;
  };
  const resolveLink = (target) => {
    if (/^(https?:|mailto:|#|data:)/.test(target)) return target;
    const [p, hash = ''] = target.split('#');
    const norm = ('/' + p.replace(/^\/+/, '')).replace(/\/+$/, '');
    const mapped = aliases.get(norm) ?? norm;
    let m;
    if ((m = mapped.match(/^\/practices\/([\w-]+)$/))) return `/learn/workshops/${m[1]}${hash ? '#' + hash : ''}`;
    if ((m = mapped.match(/^\/guides\/([\w-]+)$/))) return `/learn/guides/${m[1]}${hash ? '#' + hash : ''}`;
    if ((m = mapped.match(/^\/learningpaths\/([\w-]+)(?:\/([\w-]+))?$/))) return `/learn/paths/${m[1]}${m[2] ? '/' + m[2] : ''}${hash ? '#' + hash : ''}`;
    if (/\.(png|jpe?g|gif|svg|webp|pdf)$/i.test(p)) return resolveImage(target);
    return target;
  };
  return md
    .replace(/(!\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (_, a, t, b) => a + resolveImage(t) + b)
    .replace(/(<img[^>]*\ssrc=")([^"]+)(")/gi, (_, a, t, b) => a + resolveImage(t) + b)
    .replace(/((?<!!)\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (_, a, t, b) => a + resolveLink(t) + b)
    .replace(/(<a[^>]*\shref=")([^"]+)(")/gi, (_, a, t, b) => a + resolveLink(t) + b);
}

// ---------------------------------------------------------------------------------------------
// Collect documents

const listDirs = (d) => (exists(d) ? fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
const isDraft = (fm) => fm.draft === true || fm.draft === 'true';

// Alias table (old URLs → canonical), built from every document's `aliases`.
const aliases = new Map();
function noteAliases(fm, canonical) {
  for (const a of asList(fm.aliases ?? fm.alises)) aliases.set(('/' + a.replace(/^\/+/, '')).replace(/\/+$/, ''), canonical);
}

const workshopDocs = [];
for (const slug of listDirs(path.join(CONTENT, 'practices'))) {
  const file = path.join(CONTENT, 'practices', slug, 'index.md');
  if (!exists(file)) continue;
  const doc = parseDoc(file);
  if (isDraft(doc.fm)) continue;
  workshopDocs.push({ slug, file, ...doc });
  noteAliases(doc.fm, `/practices/${slug}`);
}

const guideDocs = [];
const guidesDir = path.join(CONTENT, 'guides');
for (const e of exists(guidesDir) ? fs.readdirSync(guidesDir, { withFileTypes: true }) : []) {
  let file;
  let slug;
  if (e.isDirectory() && exists(path.join(guidesDir, e.name, 'index.md'))) [file, slug] = [path.join(guidesDir, e.name, 'index.md'), e.name];
  else if (e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_') && !e.name.endsWith('.kr.md')) [file, slug] = [path.join(guidesDir, e.name), e.name.replace(/\.md$/, '')];
  else continue;
  const doc = parseDoc(file);
  if (isDraft(doc.fm)) continue;
  guideDocs.push({ slug, file, ...doc });
  noteAliases(doc.fm, `/guides/${slug}`);
}
guideDocs.sort((a, b) => a.slug.localeCompare(b.slug));

const pathDocs = [];
for (const slug of listDirs(path.join(CONTENT, 'learningpaths'))) {
  const dir = path.join(CONTENT, 'learningpaths', slug);
  const indexFile = path.join(dir, '_index.md');
  if (!exists(indexFile)) continue;
  const index = parseDoc(indexFile);
  if (isDraft(index.fm)) continue;
  noteAliases(index.fm, `/learningpaths/${slug}`);
  const pages = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.md') && n !== '_index.md' && !n.endsWith('.kr.md'))) {
    const doc = parseDoc(path.join(dir, f));
    if (isDraft(doc.fm)) continue;
    const pslug = f.replace(/\.md$/, '');
    pages.push({ slug: pslug, file: path.join(dir, f), ...doc });
    noteAliases(doc.fm, `/learningpaths/${slug}/${pslug}`);
  }
  pages.sort((a, b) => (a.fm.weight ?? 0) - (b.fm.weight ?? 0) || a.slug.localeCompare(b.slug));
  pathDocs.push({ slug, dir, index, pages });
}

// ---------------------------------------------------------------------------------------------
// Build catalog

const body = (doc, assetPrefix) => rewrite(convertShortcodes(doc.body), path.dirname(doc.file), assetPrefix, aliases);

const workshops = workshopDocs.map(({ slug, file, fm, body: raw }) => {
  const tags = asList(fm.tags);
  const why = asList(fm.why).map(strip);
  const when = asList(fm.when).map(strip);
  const what = asList(fm.what).map(strip);
  const description = strip(fm.description);
  const haystack = [fm.title, description, ...why, ...when].join(' \n ');
  const outcomes = OUTCOMES.filter(([, re]) => re.test(haystack)).map(([name]) => name);
  const cover = asList((fm.resources ?? []).filter?.((r) => r?.name === 'cover').map((r) => r.src))[0] ?? (fm.image || null);
  const assetPrefix = path.join('practices', slug);
  const coverUrl = cover ? rewrite(`![](${cover})`, path.dirname(file), assetPrefix, aliases).match(/\]\(([^)]+)\)/)?.[1] ?? null : null;
  return {
    slug,
    title: strip(fm.title) || slug,
    description,
    phases: tags.filter((t) => PHASES.includes(t)),
    tags,
    remote_friendly: tags.includes('Remote') || !!fm.remote,
    outcomes,
    length: strip(fm.length) || null,
    duration_minutes: parseDuration(fm.length),
    participants: strip(fm.participants) || null,
    why,
    when,
    what: what.map((w) => rewrite(w, path.dirname(file), assetPrefix, aliases)),
    miro_template_url: fm.miro_template_url || null,
    cover_url: coverUrl?.startsWith(ASSET_URL) ? coverUrl : null,
    body: body({ file, body: raw }, assetPrefix),
    source_path: path.relative(site, file),
    updated: fm.lastmod ? String(fm.lastmod) : fm.date ? String(fm.date) : null,
  };
});

/** "30-60 min" → 60, "1-2 hours" → 120, "2 hours" → 120 (upper bound, for "fits in N minutes" filters). */
function parseDuration(s) {
  if (!s) return null;
  const t = String(s).toLowerCase();
  const nums = [...t.matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  if (!nums.length) return null;
  const max = Math.max(...nums);
  return Math.round(/hour|hr/.test(t) ? max * 60 : /day/.test(t) ? max * 480 : max);
}

const guides = guideDocs.map(({ slug, file, fm, body: raw }) => ({
  slug,
  title: strip(fm.title) || slug,
  description: strip(fm.description),
  topic: strip(fm.level2 || fm.level1) || null,
  authors: asList(fm.team),
  body: body({ file, body: raw }, path.join('guides', slug)),
  source_path: path.relative(site, file),
  updated: fm.lastmod ? String(fm.lastmod) : fm.date ? String(fm.date) : null,
}));

const paths = pathDocs.map(({ slug, index, pages }) => ({
  slug,
  title: strip(index.fm.title) || slug,
  description: strip(index.fm.description),
  experience: strip(index.fm.experience) || null,
  duration_minutes: Number(index.fm.duration) || null,
  tags: asList(index.fm.tags),
  body: body({ file: path.join(CONTENT, 'learningpaths', slug, '_index.md'), body: index.body }, path.join('learningpaths', slug)),
  pages: pages.map((p) => ({
    slug: p.slug,
    title: strip(p.fm.title) || p.slug,
    description: strip(p.fm.description),
    body: body(p, path.join('learningpaths', slug)),
  })),
  source_path: path.relative(site, path.join(CONTENT, 'learningpaths', slug)),
}));

// ---------------------------------------------------------------------------------------------
// Optional image optimisation

if (OPTIMIZE) {
  const tool = ['magick', 'convert'].find((t) => {
    try {
      execFileSync(t, ['-version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
  if (!tool) console.warn('  ! --optimize: ImageMagick not found, images copied as-is');
  else {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(path.join(OUT, 'assets')).filter((f) => /\.(png|jpe?g)$/i.test(f))) {
      if (fs.statSync(f).size < 80_000) continue;
      const args = [f, '-resize', '1200x1200>', '-strip'];
      if (/\.png$/i.test(f)) args.push('-define', 'png:compression-level=9');
      else args.push('-quality', '78');
      execFileSync(tool, [...args, f]);
    }
  }
}

const walkSize = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? walkSize(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
assetBytes = walkSize(path.join(OUT, 'assets'));

// ---------------------------------------------------------------------------------------------
// Write output

let commit = null;
let remote = null;
try {
  commit = execFileSync('git', ['-C', site, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  remote = execFileSync('git', ['-C', site, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8' }).trim();
} catch {
  /* not a git checkout */
}

const catalog = {
  version: 1,
  source: { name: 'Labs Practices Site', repository: remote, commit, license: 'Apache-2.0' },
  phases: PHASES,
  outcomes: OUTCOMES.map(([name]) => name),
  workshops,
  guides,
  paths,
};
fs.writeFileSync(path.join(OUT, 'catalog.json'), JSON.stringify(catalog, null, 1) + '\n');
if (exists(path.join(site, 'LICENSE'))) fs.copyFileSync(path.join(site, 'LICENSE'), path.join(OUT, 'LICENSE'));
fs.writeFileSync(
  path.join(OUT, 'NOTICE.md'),
  `# Learning content

The workshops, guides and learning paths in this directory are imported from the
**Labs Practices Site**${remote ? ` (${remote}${commit ? `, commit ${commit.slice(0, 12)}` : ''})` : ''},
distributed under the Apache License, Version 2.0 (see \`LICENSE\` in this directory).

Modifications made by the import (\`scripts/import-learning.mjs\`): Hugo shortcodes converted to
Markdown, internal links and image paths rewritten for Tracker, images optionally resized, and
"outcomes" derived from each workshop's title, description, "why" and "when" text.
`,
);

console.log(
  `Imported ${workshops.length} workshops, ${guides.length} guides, ${paths.length} learning paths (${paths.reduce((n, p) => n + p.pages.length, 0)} pages), ` +
    `${assetCount} images (${(assetBytes / 1048576).toFixed(1)} MB) → ${path.relative(process.cwd(), OUT) || OUT}`,
);
const noOutcome = workshops.filter((w) => !w.outcomes.length).map((w) => w.slug);
if (noOutcome.length) console.log(`  workshops with no derived outcome: ${noOutcome.join(', ')}`);
