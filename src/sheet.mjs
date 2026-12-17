// Loads the canonical market list from the `Countries` tab of the Countries
// Google Sheet and turns it into a flat list of locales to watch.
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

export async function loadConfig() {
  return JSON.parse(await readFile(`${ROOT}config/markets.json`, 'utf8'));
}

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, newlines in quotes). */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function fetchSheet(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Countries sheet export failed: HTTP ${res.status}`);
  const text = await res.text();
  if (!text.includes('Country')) throw new Error('Countries sheet export did not look like the Countries tab (is it still shared?)');
  return parseCsv(text);
}

/**
 * Returns the in-scope markets:
 * [{ country, code, locale, lang, cc, host, platform, experience, remarks, control }]
 * One entry per locale.
 */
export async function loadMarkets({ includeControls = true } = {}) {
  const config = await loadConfig();
  const rows = await fetchSheet(config.sheetCsvUrl);

  // Header row is the one that starts with "Country" (row 2; row 1 holds group labels).
  const headerIdx = rows.findIndex((r) => r[0]?.trim() === 'Country');
  const header = rows[headerIdx].map((h) => h.trim());
  const col = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`Countries sheet is missing column "${name}"`);
    return i;
  };
  const C = {
    country: col('Country'), code: col('Code'), locales: col('Locales'),
    platform: col('Platform'), experience: col('Experience'), remarks: col('Remarks'),
  };

  const markets = [];
  const missingHost = [];
  for (const r of rows.slice(headerIdx + 1)) {
    const country = r[C.country]?.trim();
    if (!country) continue;
    const experience = (r[C.experience] || '').trim();
    if (experience !== config.experienceFilter) continue;

    const o = config.overrides[country] || {};
    const code = (o.code || r[C.code] || '').trim().toUpperCase();
    const locales = o.locales || (r[C.locales] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!o.host) missingHost.push(country);
    for (const locale of locales) {
      markets.push(entry({ country, code, locale, host: o.host || null,
        platform: r[C.platform]?.trim(), experience, remarks: r[C.remarks]?.trim(), control: false }));
    }
  }

  if (missingHost.length) {
    console.warn(`⚠ No legacy host configured for: ${missingHost.join(', ')} — add them to config/markets.json`);
  }

  if (includeControls) {
    for (const [country, c] of Object.entries(config.controls)) {
      if (country.startsWith('_')) continue;
      for (const locale of c.locales) {
        markets.push(entry({ country, code: c.code, locale, host: c.host, platform: 'Versuni',
          experience: 'control', remarks: 'control market (already migrated)', control: true }));
      }
    }
  }
  return markets;
}

function entry(m) {
  const [lang, region] = m.locale.split('_');
  return { ...m, lang: lang.toLowerCase(), cc: (m.code || region || '').toLowerCase() };
}

// CLI: print the in-scope list.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const markets = await loadMarkets();
  console.table(markets.map(({ country, code, locale, host, platform, control }) => ({ country, code, locale, host, platform, control })));
}
