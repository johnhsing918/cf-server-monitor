const ALGORITHM = { name: 'HMAC', hash: 'SHA-256' };
import { hashPassword, verifyPasswordHash } from '../utils/common.js';
import { isValidJwtSecret, isAppPasswordHash, isAppPasswordSlowHash, normalizeTokenVersion, APP_PASSWORD_HASH_PREFIX, APP_PASSWORD_SLOW_HASH_PREFIX } from '../utils/settings.js';
import { constantTimeEqual, sha256Hex } from '../utils/security.js';

export const AUTH_COOKIE_NAME = 'cfsm_auth';
// 与登录态同步出现的标记 cookie，供 Cloudflare 安全规则放行已登录用户使用。
// 注意：它是全员共享的静态值，只能当作降噪标记，不能当作访问凭证。
export const UA_COOKIE_NAME = 'cfsm_ua';
export const AUTH_COOKIE_MAX_AGE = 604800;
const TOKEN_QUERY_KEYS = ['token', 'auth_token', 'ws_token'];

async function generateKeyFromSecret(secret) {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  return await crypto.subtle.importKey('raw', keyData, ALGORITHM, false, ['sign', 'verify']);
}

function base64UrlEncode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function base64UrlDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 4096) return null;
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
    return new Uint8Array(atob(padded).split('').map(c => c.charCodeAt(0)));
  } catch (_) { return null; }
}

async function signJwt(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const encodedPayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  
  const data = `${encodedHeader}.${encodedPayload}`;
  const key = await generateKeyFromSecret(secret);
  
  const encoder = new TextEncoder();
  const dataBytes = encoder.encode(data);
  const signature = await crypto.subtle.sign(ALGORITHM, key, dataBytes);
  
  const encodedSignature = base64UrlEncode(new Uint8Array(signature));
  
  return `${encodedHeader}.${encodedPayload}.${encodedSignature}`;
}

async function verifyJwt(token, secret, sys) {
  try {
    if (typeof token !== 'string' || token.length > 4096) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const headerBytes = base64UrlDecode(encodedHeader);
    const payloadBytes = base64UrlDecode(encodedPayload);
    const signatureBytes = base64UrlDecode(encodedSignature);
    if (!headerBytes || !payloadBytes || !signatureBytes || signatureBytes.length !== 32) return null;
    const header = JSON.parse(new TextDecoder().decode(headerBytes));
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const key = await generateKeyFromSecret(secret);
    const dataBytes = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
    const isValid = await crypto.subtle.verify(ALGORITHM, key, signatureBytes, dataBytes);
    if (!isValid) return null;
    const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
    const now = Math.floor(Date.now() / 1000);
    if (payload.sub !== 'admin') return null;
    if (!Number.isInteger(payload.exp) || !Number.isInteger(payload.iat)) return null;
    if (payload.exp <= now) return null;
    if (payload.iat > now + 60) return null;
    if (payload.exp - payload.iat > AUTH_COOKIE_MAX_AGE + 60) return null;
    if (payload.nbf !== undefined && (!Number.isInteger(payload.nbf) || payload.nbf > now + 60)) return null;
    // Revocation: token_version in settings. Legacy tokens carry no ver and are
    // only accepted while the version is still the initial 1; bumping the
    // version (logout / password change / revoke action) kills them too.
    const currentVersion = Number(normalizeTokenVersion(sys?.token_version));
    const tokenVersion = payload.ver === undefined ? 1 : payload.ver;
    if (!Number.isInteger(tokenVersion) || tokenVersion !== currentVersion) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function getJwtSecret(env, sys) {
  if (isValidJwtSecret(env?.JWT_SECRET)) return env.JWT_SECRET;
  if (isValidJwtSecret(sys?.jwt_secret)) return sys.jwt_secret;
  // Fail closed (#4): no derived-from-API_SECRET and no built-in default
  // signing key. loadSiteSettings persists a random jwt_secret on first
  // load; until a valid one exists, tokens neither verify nor issue.
  return '';
}

function getCookieValue(request, name) {
  const cookie = request?.headers?.get('Cookie') || '';
  const prefix = `${name}=`;
  for (const part of cookie.split(';')) {
    const item = part.trim();
    if (!item.startsWith(prefix)) continue;
    try {
      return decodeURIComponent(item.slice(prefix.length));
    } catch (_) {
      return item.slice(prefix.length);
    }
  }
  return '';
}

function extractBearerToken(request) {
  const authHeader = request?.headers?.get('Authorization') || '';
  const parts = authHeader.trim().split(/\s+/);
  return parts[0] === 'Bearer' && parts[1] ? parts[1] : '';
}

async function verifyToken(token, env, sys) {
  if (!token) return false;
  const secret = getJwtSecret(env, sys);
  if (!secret) return false;
  try {
    return Boolean(await verifyJwt(token, secret, sys));
  } catch (e) {
    console.error('Auth check error:', e);
    return false;
  }
}

export async function generateToken(env, sys) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: 'admin',
    iat: now,
    nbf: now,
    exp: now + AUTH_COOKIE_MAX_AGE,
    ver: Number(normalizeTokenVersion(sys?.token_version)),
    jti: crypto.randomUUID()
  };

  const secret = getJwtSecret(env, sys);
  if (!secret) throw new Error('jwtSecretUnavailable');
  return signJwt(payload, secret);
}

// Return the credential that actually authenticated the request so sensitive
// multi-step operations can bind to the same session across Cookie/Bearer use.
export async function getAuthenticatedToken(request, env, sys) {
  for (const token of [extractBearerToken(request), getCookieValue(request, AUTH_COOKIE_NAME)]) {
    if (await verifyToken(token, env, sys)) return token;
  }
  return '';
}

export async function checkAuth(request, env, sys) {
  return Boolean(await getAuthenticatedToken(request, env, sys));
}

export async function checkWebSocketAuth(request, env, sys) {
  if (await checkAuth(request, env, sys)) {
    return true;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return false;
  }

  for (const key of TOKEN_QUERY_KEYS) {
    if (await verifyToken(url.searchParams.get(key), env, sys)) {
      return true;
    }
  }
  return false;
}

export function buildAuthCookie(request, token, maxAge = AUTH_COOKIE_MAX_AGE) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token || '')}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

export function buildClearAuthCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${AUTH_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

// ua 允许分号、逗号、空格等字符，必须编码后再写入 Cookie 头。
export function buildUaCookie(request, ua, maxAge = AUTH_COOKIE_MAX_AGE) {
  const value = encodeURIComponent(String(ua ?? '').trim());
  if (!value) return '';
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${UA_COOKIE_NAME}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

export function buildClearUaCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${UA_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

// 第三方 App / iOS 小组件的共享口令头。它只放宽只读可见范围（私有站点、隐藏服务器），
// 不参与后台管理鉴权，避免把「能看」变成「能改」。
export const APP_PASSWORD_HEADER = 'X-App-Password';

// Salted slow hash (PBKDF2, same parameters as the admin password) for new
// saves (#25); legacy sha256$/plaintext values keep verifying and are
// migrated on next save.
export async function hashAppPassword(plaintext) {
  return APP_PASSWORD_SLOW_HASH_PREFIX + await hashPassword(String(plaintext));
}
export function hashAppPasswordLegacy(plaintext) {
  return APP_PASSWORD_HASH_PREFIX + sha256Hex(String(plaintext));
}
function providedAppPassword(request) {
  const provided = String(request?.headers?.get(APP_PASSWORD_HEADER) ?? '').trim();
  return provided && provided.length <= 128 ? provided : '';
}
export async function verifyAppPasswordAccess(request, sys) {
  const expected = String(sys?.app_password ?? '');
  const provided = providedAppPassword(request);
  if (!expected || !provided) return false;
  if (isAppPasswordSlowHash(expected)) {
    return (await verifyPasswordHash(provided, expected.slice(APP_PASSWORD_SLOW_HASH_PREFIX.length))).valid;
  }
  if (isAppPasswordHash(expected)) {
    return constantTimeEqual(hashAppPasswordLegacy(provided), expected);
  }
  return constantTimeEqual(provided, expected);
}
// Sync variant for legacy callers: a slow-hash stored value fails closed
// here (never truthy-Promise); callers must migrate to the async verifier.
export function hasAppPasswordAccess(request, sys) {
  const expected = String(sys?.app_password ?? '');
  const provided = providedAppPassword(request);
  if (!expected || !provided || isAppPasswordSlowHash(expected)) return false;
  if (isAppPasswordHash(expected)) {
    return constantTimeEqual(hashAppPasswordLegacy(provided), expected);
  }
  return constantTimeEqual(provided, expected);
}

// A real PBKDF2 hash of a random-looking string, used to keep response time
// uniform when the username is wrong or no password is configured yet.
const DUMMY_PASSWORD_HASH = 'pbkdf2_sha256$100000$00000000000000000000000000000000$' +
  '0000000000000000000000000000000000000000000000000000000000000000';

export async function validateCredentials(username, password, env, sys) {
  try {
    if (typeof username !== 'string' || typeof password !== 'string' ||
        username.length === 0 || username.length > 128 ||
        password.length === 0 || password.length > 256) {
      await verifyPasswordHash(String(password || '').slice(0, 256), DUMMY_PASSWORD_HASH);
      return { valid: false, needsPasswordUpgrade: false, setupRequired: !sys?.password };
    }
    const validUsername = (sys && sys.username && sys.username.length > 0)
      ? sys.username
      : (typeof env.API_USER_NAME === 'string' && env.API_USER_NAME.length > 0)
        ? env.API_USER_NAME
        : 'admin';
    const usernameOk = constantTimeEqual(username, validUsername);

    if (sys && sys.password && sys.password.length > 0) {
      const result = await verifyPasswordHash(password, sys.password);
      return {
        valid: usernameOk && result.valid,
        needsPasswordUpgrade: usernameOk && result.needsRehash === true
      };
    }

    // No admin password configured: API_SECRET is NOT a login credential
    // (#4). Bootstrap goes through the setup_admin action, which requires
    // the API_SECRET as a one-time setup proof and sets a real password.
    await verifyPasswordHash(password, DUMMY_PASSWORD_HASH);
    return { valid: false, needsPasswordUpgrade: false, setupRequired: true };
  } catch (e) {
    console.error('Credential validation error:', e?.message || e);
    return { valid: false, needsPasswordUpgrade: false };
  }
}

export function simpleAuthResponse() {
  return new Response(JSON.stringify({ error: 'Unauthorized', code: 401 }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' }
  });
}
