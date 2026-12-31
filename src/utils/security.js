// Shared backend hardening helpers (v81 audit).
// No external dependencies; everything here must stay Workers-free-tier friendly.

const encoder = new TextEncoder();

// ---------- SHA-256 (sync, for app-password hash verification + HMAC derivation) ----------
const SHA256_K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
];
const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

export function sha256Bytes(input) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : new Uint8Array(input);
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bitLen >>> 0);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >>> 3);
      const s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >>> 10);
      w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0;
    }
    h = h.map((v,i) => (v + [a,b,c,d,e,f,g,hh][i]) >>> 0);
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  h.forEach((v,i) => ov.setUint32(i*4, v));
  return out;
}
export const bytesToHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
export const sha256Hex = input => bytesToHex(sha256Bytes(input));

export function hmacSha256Hex(key, message) {
  let k = typeof key === 'string' ? encoder.encode(key) : new Uint8Array(key);
  if (k.length > 64) k = sha256Bytes(k);
  const ipad = new Uint8Array(64).fill(0x36);
  const opad = new Uint8Array(64).fill(0x5c);
  k.forEach((b,i) => { ipad[i] ^= b; opad[i] ^= b; });
  const msg = typeof message === 'string' ? encoder.encode(message) : new Uint8Array(message);
  const inner = new Uint8Array(64 + msg.length);
  inner.set(ipad); inner.set(msg, 64);
  const outer = new Uint8Array(64 + 32);
  outer.set(opad); outer.set(sha256Bytes(inner), 64);
  return bytesToHex(sha256Bytes(outer));
}

// Constant-time for equal-length digests; hashing first removes length leak.
export function constantTimeEqual(a, b) {
  const left = sha256Bytes(String(a ?? ''));
  const right = sha256Bytes(String(b ?? ''));
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= left[i] ^ right[i];
  return diff === 0 && String(a ?? '').length > 0;
}

// ---------- Secret splitting / per-server agent secret ----------
// Root secret stays env.API_SECRET for compatibility. Derived keys are
// domain-separated so one leaked derived value cannot be replayed elsewhere.
export function deriveSecret(root, label) {
  if (!root) return '';
  return hmacSha256Hex(String(root), `cfsm:v1:${label}`);
}
export function perServerAgentSecret(env, serverId) {
  const root = env?.AGENT_SECRET || env?.API_SECRET || '';
  if (!root || !serverId) return '';
  return deriveSecret(root, `agent:${serverId}`);
}
// Auto-discovery agents have no server id yet; they get their own
// domain-separated derived secret instead of the global API_SECRET, so
// install commands never embed the root secret. Accepted only for
// empty-id reports (see verifyAgentSecret).
export function autoDiscoveryAgentSecret(env) {
  const root = env?.AGENT_SECRET || env?.API_SECRET || '';
  if (!root) return '';
  return deriveSecret(root, 'agent:auto-discovery');
}
// Legacy global-secret acceptance is a migration bridge only. It stays on
// while the setting is absent (existing agents keep reporting), and the
// operator flips settings.legacy_agent_secret_enabled to 'false' once every
// agent carries its per-server secret; from then on only the per-server
// derived secret is accepted. loadSiteSettings publishes the stored flag
// here so sync callers (update handler, DO) honour it without a DB read;
// callers that already hold settings may pass { legacyEnabled } explicitly.
let legacyAgentSecretEnabled = true;
export function setLegacyAgentSecretEnabled(value) {
  if (value === undefined || value === null || value === '') return;
  legacyAgentSecretEnabled = !(value === false || value === 'false' || value === '0');
}
export function isLegacyAgentSecretEnabled(env, options = {}) {
  if (options.legacyEnabled !== undefined) return Boolean(options.legacyEnabled);
  const envFlag = env?.LEGACY_AGENT_SECRET_ENABLED;
  if (envFlag !== undefined && envFlag !== '') {
    return !(envFlag === false || envFlag === 'false' || envFlag === '0');
  }
  return legacyAgentSecretEnabled;
}
export function verifyAgentSecret(env, serverId, provided, options = {}) {
  if (!provided || typeof provided !== 'string' || provided.length > 512) return false;
  const candidates = [perServerAgentSecret(env, serverId)];
  if (!serverId) candidates.push(autoDiscoveryAgentSecret(env));
  if (isLegacyAgentSecretEnabled(env, options)) {
    candidates.push(env?.API_SECRET, env?.AGENT_SECRET);
  }
  const unique = candidates.filter((v, i, arr) => v && arr.indexOf(v) === i);
  let ok = false;
  for (const candidate of unique) ok = constantTimeEqual(provided, candidate) || ok;
  return ok;
}

// ---------- Client IP / rate limiting ----------
export function clientIp(request) {
  const raw = String(request?.headers?.get?.('CF-Connecting-IP') || '').trim();
  if (raw.length <= 45 && /^[0-9a-fA-F:.]+$/.test(raw)) return raw.toLowerCase();
  return 'unknown';
}

const memoryBuckets = new Map();
const MEMORY_BUCKET_MAX = 10000;
function pruneMemoryBuckets(now) {
  if (memoryBuckets.size <= MEMORY_BUCKET_MAX) return;
  for (const [key, bucket] of memoryBuckets) {
    if (now >= bucket.resetAt) memoryBuckets.delete(key);
    if (memoryBuckets.size <= MEMORY_BUCKET_MAX) return;
  }
  // Still oversized: drop oldest entries (Map insertion order).
  while (memoryBuckets.size > MEMORY_BUCKET_MAX) {
    memoryBuckets.delete(memoryBuckets.keys().next().value);
  }
}
// Returns {allowed, remaining, retryAfterSeconds}. Counts this hit.
export function memoryRateLimit(key, limit, windowMs, now = Date.now()) {
  const bucketKey = String(key).slice(0, 256);
  let bucket = memoryBuckets.get(bucketKey);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    memoryBuckets.delete(bucketKey);
    memoryBuckets.set(bucketKey, bucket);
    pruneMemoryBuckets(now);
  }
  bucket.count += 1;
  return {
    allowed: bucket.count <= limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
  };
}
export function memoryRatePeek(key, limit, now = Date.now()) {
  const bucket = memoryBuckets.get(String(key).slice(0, 256));
  if (!bucket || now >= bucket.resetAt) return { allowed: true, retryAfterSeconds: 0 };
  return {
    allowed: bucket.count < limit,
    retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
  };
}
export function clearMemoryRateLimit(key) {
  memoryBuckets.delete(String(key).slice(0, 256));
}

// D1-backed failure limiter for credential endpoints (shared across isolates).
// Falls back to the in-memory limiter if D1 is unavailable/mocked, so a
// limiter outage never becomes an auth outage -- but never silently unlimited.
const ensuredRateDbs = new WeakSet();
async function ensureRateTable(db) {
  if (!db || ensuredRateDbs.has(db)) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS auth_rate_limits (
    scope TEXT PRIMARY KEY, window_start INTEGER NOT NULL,
    failures INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0)`).run();
  ensuredRateDbs.add(db);
}
export function authRateScope(env, kind, request, subject = '') {
  const root = env?.API_SECRET || 'cfsm-rate';
  return `${kind}:${hmacSha256Hex(root, `${kind}:${clientIp(request)}:${String(subject).slice(0,128).toLowerCase()}`).slice(0, 48)}`;
}
export async function checkAuthRateLimit(db, scope, limit, windowMs, now = Date.now()) {
  try {
    await ensureRateTable(db);
    const row = await db.prepare('SELECT window_start, failures, locked_until FROM auth_rate_limits WHERE scope = ?')
      .bind(scope).first();
    if (!row) return { allowed: true, retryAfterSeconds: 0 };
    if (Number(row.locked_until) > now) {
      return { allowed: false, retryAfterSeconds: Math.ceil((Number(row.locked_until) - now) / 1000) };
    }
    if (now - Number(row.window_start) >= windowMs) return { allowed: true, retryAfterSeconds: 0 };
    if (Number(row.failures) >= limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((Number(row.window_start) + windowMs - now) / 1000)) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  } catch (_) {
    return memoryRatePeek(scope, limit, now);
  }
}
export async function recordAuthFailure(db, scope, limit, windowMs, lockMs = windowMs, now = Date.now()) {
  memoryRateLimit(scope, Number.MAX_SAFE_INTEGER, windowMs, now);
  try {
    await ensureRateTable(db);
    const windowStart = Math.floor(now / windowMs) * windowMs;
    await db.prepare(`INSERT INTO auth_rate_limits (scope, window_start, failures, locked_until)
      VALUES (?, ?, 1, 0)
      ON CONFLICT(scope) DO UPDATE SET
        failures = CASE WHEN window_start = excluded.window_start THEN failures + 1 ELSE 1 END,
        window_start = excluded.window_start,
        locked_until = CASE
          WHEN (CASE WHEN window_start = excluded.window_start THEN failures + 1 ELSE 1 END) >= ?
          THEN ? ELSE locked_until END`)
      .bind(scope, windowStart, limit, now + lockMs).run();
    // Opportunistic bounded cleanup of stale scopes.
    await db.prepare(`DELETE FROM auth_rate_limits WHERE scope IN (
      SELECT scope FROM auth_rate_limits WHERE window_start < ? AND locked_until < ? LIMIT 50)`)
      .bind(now - windowMs * 2, now).run();
  } catch (_) { /* memory fallback already recorded */ }
}
export async function clearAuthFailures(db, scope) {
  clearMemoryRateLimit(scope);
  try {
    await ensureRateTable(db);
    await db.prepare('DELETE FROM auth_rate_limits WHERE scope = ?').bind(scope).run();
  } catch (_) {}
}

// Atomic attempt reservation (v82 #5): the counter is incremented in the
// same single-statement upsert that decides admission, BEFORE any expensive
// password hashing runs, so N parallel guesses cannot all pass a
// check-then-record gate. A reservation that ends in success is cleared by
// the caller (clearAuthFailures); a failure simply keeps the count, which
// is exactly the old failure semantics. Entries are reserved in order; if a
// later scope denies, earlier reservations are released best-effort.
async function reserveOne(db, scope, limit, windowMs, lockMs, now) {
  const windowStart = Math.floor(now / windowMs) * windowMs;
  try {
    await ensureRateTable(db);
    const row = await db.prepare(`INSERT INTO auth_rate_limits (scope, window_start, failures, locked_until)
      VALUES (?, ?, 1, CASE WHEN 1 >= ? THEN ? ELSE 0 END)
      ON CONFLICT(scope) DO UPDATE SET
        failures = CASE WHEN window_start = excluded.window_start THEN failures + 1 ELSE 1 END,
        window_start = excluded.window_start,
        locked_until = CASE
          WHEN locked_until > ? THEN locked_until
          WHEN (CASE WHEN window_start = excluded.window_start THEN failures + 1 ELSE 1 END) >= ?
          THEN ? ELSE 0 END
      WHERE locked_until <= ?
        AND (window_start <> excluded.window_start OR failures < ?)
      RETURNING failures, locked_until`)
      .bind(scope, windowStart, limit, now + lockMs, now, limit, now + lockMs, now, limit).first();
    if (!row) {
      const existing = await db.prepare('SELECT window_start, locked_until FROM auth_rate_limits WHERE scope = ?')
        .bind(scope).first().catch(() => null);
      const retry = existing && Number(existing.locked_until) > now
        ? Math.ceil((Number(existing.locked_until) - now) / 1000)
        : Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds: retry };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  } catch (_) {
    // D1 unavailable/mocked: memory limiter still bounds this isolate.
    const rl = memoryRateLimit(scope, limit, windowMs, now);
    return { allowed: rl.allowed, retryAfterSeconds: rl.retryAfterSeconds };
  }
}
export async function releaseAuthReservation(db, scope, windowMs, now = Date.now()) {
  const windowStart = Math.floor(now / windowMs) * windowMs;
  try {
    await ensureRateTable(db);
    await db.prepare(`UPDATE auth_rate_limits
      SET failures = MAX(failures - 1, 0),
          locked_until = CASE WHEN failures - 1 <= 0 THEN 0 ELSE locked_until END
      WHERE scope = ? AND window_start = ?`).bind(scope, windowStart).run();
  } catch (_) { /* best effort */ }
}
export async function reserveAuthAttempts(db, entries, windowMs, lockMs = windowMs, now = Date.now()) {
  const reserved = [];
  for (const { scope, limit } of entries) {
    const result = await reserveOne(db, scope, limit, windowMs, lockMs, now);
    if (!result.allowed) {
      for (const done of reserved) await releaseAuthReservation(db, done, windowMs, now);
      return { allowed: false, retryAfterSeconds: result.retryAfterSeconds, scope };
    }
    reserved.push(scope);
  }
  return { allowed: true, retryAfterSeconds: 0, scopes: reserved };
}

export function tooManyRequestsResponse(retryAfterSeconds = 60) {
  return new Response(JSON.stringify({ error: 'rateLimited', code: 429 }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Retry-After': String(Math.max(1, Math.min(3600, retryAfterSeconds || 60)))
    }
  });
}

// ---------- Bounded JSON body ----------
export class BodyTooLargeError extends Error {}
export async function readJsonLimited(request, maxBytes) {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError('payloadTooLarge');
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) {}
      throw new BodyTooLargeError('payloadTooLarge');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (total === 0) return null;
  return JSON.parse(new TextDecoder().decode(bytes));
}

// ---------- Response headers ----------
export function applySecurityHeaders(response, { noStore = false, secure = false } = {}) {
  if (!response || response.status === 101) return response;
  const headers = new Headers(response.headers);
  if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
  if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!headers.has('X-Frame-Options')) headers.set('X-Frame-Options', 'DENY');
  if (!headers.has('Permissions-Policy')) {
    headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  }
  if (!headers.has('Cross-Origin-Opener-Policy')) headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  if (secure && !headers.has('Strict-Transport-Security')) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (noStore) headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Strip URLs / credential-looking fragments from error text before it is
// returned to a client or written to logs.
export function sanitizeErrorMessage(message, secrets = []) {
  let text = String(message ?? 'error').slice(0, 500);
  for (const secret of secrets) {
    if (secret && String(secret).length >= 4) text = text.split(String(secret)).join('[REDACTED]');
  }
  text = text
    .replace(/https?:\/\/[^\s'")]+/gi, '[url]')
    .replace(/\b(?:bot\d+:|smtp:\/\/)[^\s'")]+/gi, '[REDACTED]')
    .replace(/([?&](?:token|key|secret|password|access_token)=)[^&\s'")]+/gi, '$1[REDACTED]');
  return text;
}

export function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
export function sanitizeShortString(value, maxLength = 128) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength);
}

// CSRF defence-in-depth for cookie-authenticated admin writes (v82 #6/#25):
// a present Origin must be same-origin (or an explicitly CORS-allowlisted
// origin), and an explicit cross-site fetch metadata header is rejected.
// Requests without Origin (curl, native apps, Bearer clients) are allowed;
// they cannot be driven by a victim browser.
export function isAdminWriteOriginAllowed(request, allowedOrigins = []) {
  const fetchSite = String(request?.headers?.get?.('Sec-Fetch-Site') || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;
  const origin = request?.headers?.get?.('Origin');
  if (!origin) return true;
  try {
    if (origin === new URL(request.url).origin) return true;
  } catch (_) { return false; }
  return Array.isArray(allowedOrigins) && allowedOrigins.includes(origin);
}

// ---------- Settings secrets encryption at rest (v82 #25) ----------
// AES-GCM under a key derived from env.API_SECRET (never stored in D1), so a
// database-only leak does not expose third-party tokens. Values are tagged
// enc:v1: ; untagged legacy plaintext stays readable and is re-encrypted on
// the next settings save. If the root is unknown in an isolate, decryption
// fails closed (empty string) rather than leaking ciphertext downstream.
export const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';
export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_SECRET_PREFIX);
}
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = value => Uint8Array.from(
  atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)),
  c => c.charCodeAt(0));
async function settingsEncryptionKey(root, label) {
  const derived = deriveSecret(root, `settings-encryption:${label}`);
  if (!derived) return null;
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(derived));
  return crypto.subtle.importKey('raw', new Uint8Array(hash), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}
export async function encryptSecretValue(plaintext, root, label) {
  const value = String(plaintext ?? '');
  if (!value || isEncryptedSecret(value) || !root) return value;
  const key = await settingsEncryptionKey(root, label);
  if (!key) return value;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(label) }, key, encoder.encode(value));
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return ENCRYPTED_SECRET_PREFIX + b64url(combined);
}
export async function decryptSecretValue(stored, root, label) {
  const value = String(stored ?? '');
  if (!isEncryptedSecret(value)) return value;
  if (!root) return '';
  try {
    const key = await settingsEncryptionKey(root, label);
    const combined = unb64url(value.slice(ENCRYPTED_SECRET_PREFIX.length));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: combined.slice(0, 12), additionalData: encoder.encode(label) },
      key, combined.slice(12));
    return new TextDecoder().decode(plain);
  } catch (_) {
    return '';
  }
}
