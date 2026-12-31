// Subresource Integrity for local static assets referenced from the built
// dashboard/index HTML (v81 residual). Hashes are computed at build time from
// the exact bytes written to dist/, so they can never go stale in source.
//
// Scope: <script src> and <link rel="stylesheet|preload|modulepreload"> whose
// URL is local (same-origin path). Icon/manifest/preconnect links have no SRI
// semantics and are left alone.
//
// External dynamic resources are exempt, by necessity, not oversight:
// - Google Fonts CSS (fonts.googleapis.com) varies per user-agent and the
//   font files it references rotate; a pinned hash would break the font.
// - font.emtech.cc jfOpenHuninn CSS is likewise served dynamically.
// - The Turnstile script (challenges.cloudflare.com, loaded at runtime in
//   src/frontend/utils/turnstile.js) is versioned/rotated by Cloudflare.
// Those origins are instead constrained by the CSP built in src/utils/csp.js.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const SRI_REL = new Set(['stylesheet', 'preload', 'modulepreload']);

function attr(tag, name) {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? (match[1] ?? match[2] ?? '') : null;
}

function isLocalUrl(url) {
  return Boolean(url) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(url) && // http:, https:, data:, blob:, ...
    !url.startsWith('//') &&
    !url.startsWith('#');
}

export function sriHash(bytes) {
  return `sha384-${crypto.createHash('sha384').update(bytes).digest('base64')}`;
}

// Returns { html, applied, exemptExternal }. Throws when a local script/style
// referenced by the HTML is missing from distDir: shipping a page whose local
// asset 404s (or silently lacks SRI) must fail the build instead.
export function addSriToHtml(html, distDir) {
  const applied = [];
  const exemptExternal = [];
  const result = html.replace(/<(script|link)\b[^>]*>/gi, (tag, kind) => {
    const url = attr(tag, kind.toLowerCase() === 'script' ? 'src' : 'href');
    if (!url) return tag;
    if (kind.toLowerCase() === 'link') {
      const rel = (attr(tag, 'rel') || '').toLowerCase().split(/\s+/);
      if (!rel.some((value) => SRI_REL.has(value))) return tag;
      // SRI only applies to script/style preloads.
      if (rel.includes('preload') && !['script', 'style'].includes((attr(tag, 'as') || '').toLowerCase())) {
        return tag;
      }
    }
    if (!isLocalUrl(url)) {
      exemptExternal.push(url);
      return tag;
    }
    const cleanPath = decodeURIComponent(url.split(/[?#]/)[0]).replace(/^\.?\//, '');
    const filePath = path.join(distDir, cleanPath);
    if (!filePath.startsWith(path.resolve(distDir) + path.sep) || !fs.existsSync(filePath)) {
      throw new Error(`SRI: local asset referenced by HTML is missing from dist: ${url}`);
    }
    const integrity = sriHash(fs.readFileSync(filePath));
    applied.push(url);
    let next = /\sintegrity\s*=/i.test(tag)
      ? tag.replace(/\sintegrity\s*=\s*(?:"[^"]*"|'[^']*')/i, ` integrity="${integrity}"`)
      : tag.replace(/\s*\/?>$/, ` integrity="${integrity}">`);
    if (!/\scrossorigin(\s|=|>)/i.test(next)) {
      next = next.replace(/\s*\/?>$/, ' crossorigin="anonymous">');
    }
    return next;
  });
  return { html: result, applied, exemptExternal };
}
