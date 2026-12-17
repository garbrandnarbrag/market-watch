// Builds config/probes.json: for every in-scope locale, a handful of legacy
// home-appliance URLs (c-m-ho categories + c-p household products) taken from
// the market's own B2C sitemaps. Run once for the baseline, and again when a
// market is added or probes go stale. Entries with "manual": true are kept.
//
//   node src/discover.mjs            # all locales
//   node src/discover.mjs en_IE ja_JP  # only these
import { readFile, writeFile } from 'node:fs/promises';
import { loadMarkets, ROOT } from './sheet.mjs';
import { getText, resolve, isHomepage, isTargetHost, mapLimit } from './lib/http.mjs';

const PROBES_FILE = `${ROOT}config/probes.json`;
const CATEGORY_PROBES = 3;
const PRODUCT_PROBES = 2;

const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
const isHoCategory = (u) => /\/c-m-ho\//.test(u);
const isHoProduct = (u) => /\/c-p\/[^/]+\/[^/]+$/.test(u) && !/\/support$/.test(u);

async function sitemapIndexes(m) {
  const base = `https://${m.host}`;
  const re = new RegExp(`sitemap-B2C-${m.locale}-(web|products)-index\\.xml`, 'i');
  const found = new Set();
  const robots = await getText(`${base}/robots.txt`).catch(() => ({ text: '' }));
  for (const line of robots.text.split('\n')) {
    const mm = line.match(/^\s*sitemap:\s*(\S+)/i);
    if (mm && re.test(mm[1])) found.add(mm[1]);
  }
  // Fall back to the conventional Philips locations.
  if (![...found].some((u) => /web-index/i.test(u))) found.add(`${base}/sitemap-B2C-${m.locale}-web-index.xml`);
  if (![...found].some((u) => /products-index/i.test(u))) found.add(`${base}/prx/sitemap-B2C-${m.locale}-products-index.xml`);
  return [...found];
}

/** Order candidates so different top-level categories come first, shortest paths first. */
function spreadOrder(urls) {
  const sorted = [...new Set(urls)].sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length);
  const seen = new Set(), first = [];
  for (const u of sorted) {
    const key = new URL(u).pathname.split('/').filter(Boolean).slice(0, 2).join('/');
    if (!seen.has(key)) { seen.add(key); first.push(u); }
  }
  return [...first, ...sorted.filter((u) => !first.includes(u))];
}

/** Pick n candidates that currently resolve to a real page (not 404, not a bounce to the homepage). */
async function pickValid(urls, n, maxTries = 12) {
  const picked = [];
  for (const u of spreadOrder(urls).slice(0, maxTries)) {
    const r = await resolve(u);
    const ok = r.status >= 200 && r.status < 300 && (isTargetHost(r.finalHost) || !isHomepage(r.finalUrl));
    if (ok) picked.push(u);
    if (picked.length === n) break;
  }
  return picked;
}

async function discover(m) {
  const categories = [], products = [], notes = [];
  for (const index of await sitemapIndexes(m)) {
    const res = await getText(index).catch((e) => ({ status: e.message, text: '' }));
    const children = locs(res.text);
    if (!children.length) { notes.push(`${index.split('/').pop()}: ${res.status}`); continue; }
    if (/web-index/i.test(index)) {
      const wanted = children.filter((u) => /(marketing-categories|marketing-plps|bu-homepages|ranges|web-all)\.xml$/i.test(u));
      for (const child of wanted) {
        const r = await getText(child).catch(() => ({ text: '' }));
        categories.push(...locs(r.text).filter(isHoCategory));
        if (categories.length >= 50) break;
      }
    } else {
      const ho = children.filter((u) => /product-catalog-ho\.xml$/i.test(u));
      for (const child of ho) {
        const r = await getText(child).catch(() => ({ text: '' }));
        products.push(...locs(r.text).filter(isHoProduct));
      }
    }
  }

  let source = 'sitemap';
  // Fallback: c-m-ho links on the homepage.
  if (categories.length === 0) {
    const home = await getText(`https://${m.host}/`).catch(() => ({ text: '', url: '' }));
    const hrefs = [...home.text.matchAll(/href="([^"]*\/c-m-ho\/[^"#?]*)"/g)]
      .map((x) => new URL(x[1], home.url || `https://${m.host}/`).toString())
      .filter((u) => new URL(u).host === m.host);
    if (hrefs.length) { categories.push(...hrefs); source = 'sitemap+homepage'; }
  }

  const urls = [...await pickValid(categories, CATEGORY_PROBES), ...await pickValid(products, PRODUCT_PROBES)];
  return {
    country: m.country, code: m.code, host: m.host, control: m.control,
    source: urls.length ? source : 'none', found: { categories: categories.length, products: products.length },
    notes: notes.length ? notes : undefined, generatedAt: new Date().toISOString(), urls,
  };
}

const only = process.argv.slice(2);
let probes = {};
try { probes = JSON.parse(await readFile(PROBES_FILE, 'utf8')); } catch {}

const markets = (await loadMarkets()).filter((m) => m.host && (!only.length || only.includes(m.locale)));
const todo = markets.filter((m) => !probes[m.locale]?.manual);
console.log(`Discovering probes for ${todo.length} locales (${markets.length - todo.length} manual entries kept)…`);

await mapLimit(todo, 6, async (m) => {
  const p = await discover(m);
  probes[m.locale] = p;
  const flag = p.urls.length >= 3 ? '✓' : p.urls.length ? '△' : '✗';
  console.log(`${flag} ${m.locale.padEnd(6)} ${m.host.padEnd(32)} ${p.urls.length} probes (${p.found.categories} cat / ${p.found.products} prod)`);
});

const sorted = Object.fromEntries(Object.entries(probes).sort(([a], [b]) => a.localeCompare(b)));
await writeFile(PROBES_FILE, JSON.stringify(sorted, null, 2) + '\n');
console.log(`Wrote ${PROBES_FILE}`);
