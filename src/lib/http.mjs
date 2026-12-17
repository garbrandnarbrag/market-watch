// HTTP helpers: per-host rate limiting, retries with backoff, manual redirect
// following that records every hop. Retry/rate-limit approach adapted from
// ../Inventory-check/check-url-resolution.mjs.

export const TARGET_HOST = 'home-appliances.philips';

const USER_AGENT = 'Mozilla/5.0 (compatible; market-watch/1.0; +https://www.home-appliances.philips)';
const MIN_INTERVAL_MS = Number(process.env.MIN_REQUEST_INTERVAL_MS || 500);
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 20000);
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS || 3);
const MAX_HOPS = 10;

const lastRequestByHost = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isTargetHost(host) {
  host = (host || '').toLowerCase();
  return host === TARGET_HOST || host.endsWith(`.${TARGET_HOST}`);
}

/** True for a site root or locale root such as /, /en/, /fr-ca/. */
export function isHomepage(url) {
  try { return /^\/([a-z]{2}([-_][a-z]{2})?\/?)?$/i.test(new URL(url).pathname); } catch { return false; }
}

async function politeFetch(url, options = {}) {
  const host = new URL(url).host;
  // Reserve the slot synchronously so concurrent callers queue up per host.
  const now = Date.now();
  const slot = Math.max(now, (lastRequestByHost.get(host) || 0) + MIN_INTERVAL_MS);
  lastRequestByHost.set(host, slot);
  if (slot > now) await sleep(slot - now);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, 'accept-language': 'en', ...(options.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function withRetries(fn) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fn();
      // Retry on throttling and transient server errors.
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) await sleep(1000 * 2 ** attempt);
    }
  }
  throw lastErr;
}

/** GET a URL and return its body as text (follows redirects). */
export async function getText(url) {
  const res = await withRetries(() => politeFetch(url, { redirect: 'follow' }));
  return { status: res.status, url: res.url, text: res.ok ? await res.text() : '' };
}

/**
 * Resolve a URL hop by hop. Returns
 * { url, status, finalUrl, finalHost, hops: [{url, status}], error }
 */
export async function resolve(url) {
  const hops = [];
  let current = url;
  try {
    for (let i = 0; i <= MAX_HOPS; i++) {
      const res = await withRetries(() => politeFetch(current, { redirect: 'manual' }));
      hops.push({ url: current, status: res.status });
      // Drain the body so the connection can be reused.
      await res.arrayBuffer().catch(() => {});
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        current = new URL(location, current).toString();
        continue;
      }
      return { url, status: res.status, finalUrl: current, finalHost: new URL(current).host, hops };
    }
    return { url, status: null, finalUrl: current, finalHost: new URL(current).host, hops, error: 'too many redirects' };
  } catch (err) {
    return { url, status: null, finalUrl: current, finalHost: null, hops, error: err.cause?.code || err.name || String(err) };
  }
}

/** Run async fn over items with a fixed concurrency. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
