import {
  THEME_STORE_CACHE_TTL_SECONDS,
  THEME_STORE_URL
} from '../utils/config.js'

let cachedThemeStore = null
let cacheTime = 0

const createEmptyThemeStore = () => ({ schema: 1, themes: [] })

const THEME_STORE_MAX_BYTES = 1024 * 1024;
const THEME_STORE_MAX_THEMES = 200;

function sanitizeThemeEntry(theme) {
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return null;
  const out = {};
  for (const [key, value] of Object.entries(theme).slice(0, 40)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (typeof value === 'string') {
      if (value.length > 2048) continue;
      // URL-bearing fields must be https; never pass javascript:/data: through.
      if (/url|link|href|preview|image|cover|screenshot/i.test(key) && value &&
          !value.startsWith('https://')) continue;
      out[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (Array.isArray(value)) {
      out[key] = value.filter(v => typeof v === 'string' && v.length <= 256).slice(0, 20);
    }
  }
  return Object.keys(out).length ? out : null;
}

const normalizeThemeStore = (data) => {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return {
      schema: Number.isInteger(data.schema) ? data.schema : 1,
      themes: (Array.isArray(data.themes) ? data.themes : [])
        .slice(0, THEME_STORE_MAX_THEMES).map(sanitizeThemeEntry).filter(Boolean)
    }
  }
  return createEmptyThemeStore()
}

const THEME_STORE_FAILURE_TTL_SECONDS = 60;
const THEME_STORE_STALE_MAX_SECONDS = 3600;
let failureCacheTime = 0;
let inFlightThemeFetch = null;

async function fetchThemeStore(now) {
  try {
    const res = await fetch(THEME_STORE_URL, {
      headers: { 'User-Agent': 'CFSM-Theme-Store' },
      signal: AbortSignal.timeout(5000),
      redirect: 'error'
    })

    if (!res.ok) {
      return { ok: false, status: res.status, error: 'themeStoreProxyFailed' }
    }
    const declared = Number(res.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > THEME_STORE_MAX_BYTES) {
      return { ok: false, status: 502, error: 'themeStoreProxyFailed' };
    }
    // Bounded read: never buffer an unbounded upstream body.
    const reader = res.body?.getReader();
    let text = '';
    if (reader) {
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > THEME_STORE_MAX_BYTES) {
          try { await reader.cancel(); } catch (_) {}
          return { ok: false, status: 502, error: 'themeStoreProxyFailed' };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } else {
      text = await res.text();
      if (text.length > THEME_STORE_MAX_BYTES) {
        return { ok: false, status: 502, error: 'themeStoreProxyFailed' };
      }
    }
    const data = JSON.parse(text)
    const themeStore = normalizeThemeStore(data)

    cachedThemeStore = themeStore
    cacheTime = now
    failureCacheTime = 0
    return { ok: true, themeStore, cached: false }
  } catch (e) {
    return { ok: false, status: 0, error: 'themeStoreProxyFailed' }
  }
}

export async function handleTheme() {
  const now = Math.floor(Date.now() / 1000)
  if (cachedThemeStore && (now - cacheTime) < THEME_STORE_CACHE_TTL_SECONDS) {
    return { ok: true, themeStore: cachedThemeStore, cached: true }
  }
  // Negative cache (#14): a failing upstream is retried at most once a
  // minute per isolate instead of once per request; a recent good copy is
  // served stale (bounded) rather than erroring the theme store.
  if (failureCacheTime && (now - failureCacheTime) < THEME_STORE_FAILURE_TTL_SECONDS) {
    if (cachedThemeStore && (now - cacheTime) < THEME_STORE_STALE_MAX_SECONDS) {
      return { ok: true, themeStore: cachedThemeStore, cached: true, stale: true }
    }
    return { ok: false, status: 502, error: 'themeStoreProxyFailed', cached: true }
  }
  if (!inFlightThemeFetch) {
    inFlightThemeFetch = fetchThemeStore(now).finally(() => { inFlightThemeFetch = null; });
  }
  const result = await inFlightThemeFetch;
  if (!result.ok) {
    failureCacheTime = Math.floor(Date.now() / 1000);
    if (cachedThemeStore && (now - cacheTime) < THEME_STORE_STALE_MAX_SECONDS) {
      return { ok: true, themeStore: cachedThemeStore, cached: true, stale: true }
    }
  }
  return result;
}
