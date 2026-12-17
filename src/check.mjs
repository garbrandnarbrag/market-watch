// Resolves every probe URL and classifies each locale. Writes:
//   state/latest.json   current state (the previous one is diffed first)
//   state/changes.json  what changed since the previous run (input for notify.mjs)
//   reports/latest.md   human-readable inventory
//
// Primary signal (decides "migrated"): the market's legacy home-appliance URLs
// redirect to home-appliances.philips.
// Secondary signals (early warning, and the only signal for markets without a
// legacy consumer site): the market's sitemap on home-appliances.philips has
// entries, and robots.txt no longer disallows /<cc>/.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { loadMarkets, ROOT } from './sheet.mjs';
import { resolve, getText, isTargetHost, isHomepage, mapLimit, TARGET_HOST } from './lib/http.mjs';

const STATE_FILE = `${ROOT}state/latest.json`;
const CHANGES_FILE = `${ROOT}state/changes.json`;
const REPORT_FILE = `${ROOT}reports/latest.md`;
const NEW_BASE = `https://www.${TARGET_HOST}`;

const readJson = async (f, fallback) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return fallback; } };

function classifyProbe(r) {
  if (r.error || r.status == null) return 'error';
  if (isTargetHost(r.finalHost)) return 'new';
  if (r.status === 404 || r.status === 410) return 'gone';
  if (r.status >= 200 && r.status < 300) return isHomepage(r.finalUrl) && !isHomepage(r.url) ? 'homepage' : 'legacy';
  return 'error';
}

function legacyStatus(results) {
  const n = results.length;
  if (!n) return 'no-probes';
  const count = (k) => results.filter((r) => r.kind === k).length;
  if (count('new') > n / 2) return 'migrated';
  if (count('legacy') > n / 2) return 'legacy';
  if (count('new') > 0) return 'partial';
  if (count('gone') === n) return 'gone';
  return 'error';
}

async function newDomainSignals() {
  const robots = await getText(`${NEW_BASE}/robots.txt`).catch(() => ({ text: '' }));
  const disallowed = new Set([...robots.text.matchAll(/^\s*Disallow:\s*\/([a-z]{2})\/\s*$/gim)].map((m) => m[1].toLowerCase()));
  const listed = new Set([...robots.text.matchAll(/^\s*Sitemap:\s*\S+\/([a-z]{2})\/sitemap\.xml/gim)].map((m) => m[1].toLowerCase()));
  return { disallowed, listed, ok: robots.text.length > 0 };
}

async function sitemapEntries(cc) {
  const r = await getText(`${NEW_BASE}/${cc}/sitemap.xml`).catch(() => ({ status: null, text: '' }));
  if (r.status !== 200) return null;
  return (r.text.match(/<loc>/g) || []).length;
}

const markets = await loadMarkets();
const probes = await readJson(`${ROOT}config/probes.json`, {});
const previous = await readJson(STATE_FILE, null);
const robots = await newDomainSignals();

// One sitemap lookup per country code.
const ccs = [...new Set(markets.map((m) => m.cc))];
const sitemapCounts = Object.fromEntries(await mapLimit(ccs, 4, async (cc) => [cc, await sitemapEntries(cc)]));

console.log(`Checking ${markets.length} locales…`);
const results = await mapLimit(markets, 8, async (m) => {
  const urls = probes[m.locale]?.urls || [];
  const probeResults = [];
  for (const url of urls) {
    const r = await resolve(url);
    probeResults.push({ url, status: r.status, finalUrl: r.finalUrl, hops: r.hops.length - 1, kind: classifyProbe(r), error: r.error });
  }
  const legacy = legacyStatus(probeResults);
  const entries = sitemapCounts[m.cc];
  const newDomain = {
    root: `${NEW_BASE}/${m.cc}/${m.lang}`,
    sitemapEntries: entries,
    robotsDisallowed: robots.disallowed.has(m.cc),
    robotsSitemapListed: robots.listed.has(m.cc),
  };
  newDomain.live = (entries ?? 0) > 0 && !newDomain.robotsDisallowed;

  // Overall status: legacy redirects decide; without a legacy site, fall back to the new-domain signals.
  let status = legacy;
  if (legacy === 'no-probes') status = newDomain.live ? 'migrated' : newDomain.robotsDisallowed ? 'staged' : 'no-legacy-site';
  // A run that cannot reach the market keeps the previous status (no notification); the report shows the error.
  const prevStatus = previous?.markets?.[m.locale]?.status;
  const checkError = status === 'error';
  if (checkError && prevStatus) status = prevStatus;

  const target = probeResults.find((p) => p.kind === 'new')?.finalUrl || null;
  const line = `${status.padEnd(14)} ${m.locale.padEnd(6)} ${m.country}${m.control ? ' (control)' : ''}${checkError ? '  ⚠ probes failed this run' : ''}`;
  console.log(line);
  return {
    locale: m.locale, country: m.country, code: m.code, platform: m.platform, control: m.control,
    legacyHost: m.host, status, legacyStatus: legacy, checkError, newDomain, target, probes: probeResults,
  };
});

const state = {
  generatedAt: new Date().toISOString(),
  robotsOk: robots.ok,
  markets: Object.fromEntries(results.map((r) => [r.locale, r])),
};

// ---- diff against the previous run ----
const changes = [];
if (previous) {
  for (const r of results) {
    const p = previous.markets?.[r.locale];
    if (!p) { changes.push({ kind: 'added', locale: r.locale, country: r.country, control: r.control, to: r.status }); continue; }
    if (p.status !== r.status) {
      changes.push({ kind: 'status', locale: r.locale, country: r.country, control: r.control, from: p.status, to: r.status,
        regression: p.status === 'migrated', target: r.target });
    }
    if (p.newDomain?.live !== r.newDomain.live && r.legacyStatus !== 'no-probes') {
      changes.push({ kind: 'new-domain', locale: r.locale, country: r.country, control: r.control,
        from: p.newDomain?.live ? 'live' : 'not live', to: r.newDomain.live ? 'live' : 'not live',
        sitemapEntries: r.newDomain.sitemapEntries, root: r.newDomain.root });
    }
  }
  for (const locale of Object.keys(previous.markets || {})) {
    if (!state.markets[locale]) changes.push({ kind: 'removed', locale, country: previous.markets[locale].country, control: previous.markets[locale].control });
  }
}

await mkdir(`${ROOT}state`, { recursive: true });
await mkdir(`${ROOT}reports`, { recursive: true });
await writeFile(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
await writeFile(CHANGES_FILE, JSON.stringify({ generatedAt: state.generatedAt, baseline: !previous, changes }, null, 2) + '\n');
await writeFile(REPORT_FILE, report(state));

console.log(previous ? `${changes.length} change(s) since ${previous.generatedAt}` : 'Baseline written (no previous state).');
if (!robots.ok) console.warn('⚠ Could not read home-appliances.philips/robots.txt; new-domain signals may be incomplete.');

function report(s) {
  const rows = Object.values(s.markets).sort((a, b) => Number(a.control) - Number(b.control) || a.country.localeCompare(b.country));
  const counts = rows.filter((r) => !r.control).reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {});
  const out = [
    `# Home-appliances market inventory`,
    '',
    `Generated ${s.generatedAt}. Scope: Countries sheet rows with Experience = "Catalog + Care", plus controls.`,
    '',
    `**Status (in-scope locales):** ${Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(' · ')}`,
    '',
    'Status is decided by the legacy probe URLs: `migrated` = most redirect to home-appliances.philips, `legacy` = most still serve on the legacy host (a redirect to the legacy homepage does not count as serving). Markets without a legacy consumer site fall back to the new-domain sitemap (`staged` = disallowed in robots.txt).',
    '',
    '| Country | Locale | Platform | Status | Serves home appliances at | New-domain sitemap | robots | Sample probe |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const where = r.status === 'migrated' ? (r.target ? new URL(r.target).origin + new URL(r.target).pathname.split('/').slice(0, 3).join('/') : r.newDomain.root) : (r.probes.length ? `https://${r.legacyHost}` : '—');
    const sample = r.probes[0] ? `${r.probes[0].url} → ${r.probes[0].status ?? r.probes[0].error}${r.probes[0].hops ? ` (${r.probes[0].finalUrl})` : ''}` : '—';
    const robotsCell = r.newDomain.robotsDisallowed ? 'disallowed' : r.newDomain.robotsSitemapListed ? 'listed' : '—';
    out.push(`| ${r.country}${r.control ? ' *(control)*' : ''} | ${r.locale} | ${r.platform} | **${r.status}**${r.checkError ? ' ⚠ unreachable this run' : ''} | ${where} | ${r.newDomain.sitemapEntries ?? 'n/a'} | ${robotsCell} | ${sample} |`);
  }
  return out.join('\n') + '\n';
}
