import { initDatabase, weeklyCleanup, getMetricsHistory, clearHistory } from './database/schema.js';
import { checkOfflineNodes, checkExpiringServers, checkResourceAlerts } from './services/notification.js';
import { updateDatabase } from './database/updateDatabase.js';
import { handleAdminAPI } from './handlers/admin.js';
import { serveFrontend } from './handlers/frontend.js';
import { handleUpdate, handleWebSocketUpgrade, handleUpdateWebSocketUpgrade } from './handlers/update.js';
import { handleServerAPI, handleServersAPI } from './handlers/dashboard.js';
import { handleTheme } from './handlers/theme.js';
import { isValidThemeOptions, loadSettings, loadSiteSettings, loadAppearanceOptions, normalizeFrontendWsTimeoutMinutes, normalizeLongHistoryPoints, saveThemeOptions, setDebug, debug, setSettingsRootSecret } from './utils/settings.js';
import { omitNullLossProbeFields, projectShowFields } from './handlers/dashboard.js';
import { checkAuth, verifyAppPasswordAccess, simpleAuthResponse } from './middleware/auth.js';
import { getServerDetail, getMetricsHistoryCache, setMetricsHistoryCache, getCacheDuration } from './utils/cache.js';
import { AppError, createSuccessResponse, createUnauthorizedResponse, createBadRequestResponse, createNotFoundResponse, createErrorResponse, createPayloadTooLargeResponse, createMethodNotAllowedResponse } from './utils/errors.js';
import { applySecurityHeaders, deriveSecret, memoryRateLimit, memoryRatePeek, clientIp, tooManyRequestsResponse, readJsonLimited, BodyTooLargeError, sha256Hex } from './utils/security.js';
import { verifyTurnstileToken } from './utils/common.js';
import { getCorsAllowedOrigins, createOptionsResponse, applyCors } from './utils/cors.js';
import { getRemoteVersion } from './utils/version.js';
import {
  HISTORY_ALL_QUERY_COLUMNS
} from './utils/historyFields.js';
import {
  CURRENT_VERSION,
  DASHBOARD_LATENCY_WINDOW_HOURS,
  DASHBOARD_LATENCY_WINDOW_POINTS
} from './utils/config.js';
// Durable Objects: 实时指标广播
// 显式 import + extends，确保 wrangler 静态分析器能在入口文件直接识别此 DO 类
import { MetricsBroadcaster as _MetricsBroadcaster }
  from './durable/MetricsBroadcaster.js';

export class MetricsBroadcaster extends _MetricsBroadcaster {}

let scheduledMinuteSeen = -1;

function cleanThemeAssetResponse(response) {
  const headers = new Headers(response.headers);
  headers.delete('X-CFSM-Theme-Asset');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function getEncryptionKey(env, sys) {
  const root = (sys && sys.jwt_secret) || env.TURNSTILE_SECRET_KEY || env.API_SECRET || '';
  const secret = deriveSecret(root, 'turnstile-cookie') || 'default_secret_key_for_turnstile_encryption';
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(hash).slice(0, 32),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
  return keyMaterial;
}

async function encryptTurnstileData(data, env, sys) {
  const key = await getEncryptionKey(env, sys);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const encodedData = encoder.encode(JSON.stringify(data));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv },
    key,
    encodedData
  );
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), iv.length);
  return btoa(String.fromCharCode(...combined));
}

async function decryptTurnstileData(encoded, env, sys) {
  try {
    const key = await getEncryptionKey(env, sys);
    const decoded = new Uint8Array(atob(encoded).split('').map(c => c.charCodeAt(0)));
    const iv = decoded.slice(0, 12);
    const ciphertext = decoded.slice(12);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      ciphertext
    );
    const encoder = new TextDecoder();
    return JSON.parse(encoder.decode(decrypted));
  } catch (e) {
    debug('Cookie decryption error:', e);
    return null;
  }
}

async function isTurnstileVerified(request, env, sys) {
  const verifiedHeader = request.headers.get('X-Turnstile-Verified');
  
  if (!verifiedHeader) return false;
  
  try {
    const decrypted = await decryptTurnstileData(verifiedHeader, env, sys);
    if (!decrypted || !decrypted.expires || Date.now() >= decrypted.expires * 1000) return false;
    if (decrypted.expires - Math.floor(Date.now() / 1000) > 3600) return false;
    if (decrypted.ip && decrypted.ip !== sha256Hex(clientIp(request)).slice(0, 16)) return false;
    return true;
  } catch {
    return false;
  }
}

async function fetchHistoryData(env, request, id, hours, columns, sys = null) {
  if (!id) return createBadRequestResponse('Missing ID');

  const ALLOWED_HOURS = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168];
  if (!ALLOWED_HOURS.includes(hours)) {
    return createBadRequestResponse('Invalid hours parameter');
  }
  
  if (!sys) {
    sys = await loadSiteSettings(env.DB);
  }
  const isLoggedIn = await checkAuth(request, env, sys);
  // App 口令与登录态等价，只放宽只读范围：私有站点、隐藏服务器与超过 24 小时的历史。
  const canViewPrivate = isLoggedIn || await verifyAppPasswordAccess(request, sys);
  
  if (sys.is_public !== 'true' && !canViewPrivate) {
    return simpleAuthResponse();
  }
  
  if (hours > 24 && !canViewPrivate) {
    return createUnauthorizedResponse();
  }
  
  const server = await getServerDetail(env.DB, id, canViewPrivate);
  if (!server) return createNotFoundResponse();
  
  // 最多查询7天数据
  const clampedHours = Math.min(hours, 168);
  const cacheDuration = getCacheDuration(clampedHours);
  const longHistoryPoints = clampedHours > 1
    ? Number(normalizeLongHistoryPoints(sys.long_history_points))
    : null;

  // Cache is keyed by visibility class so a private/full history response
  // can never be replayed to a public caller (or vice versa) (#11/#17).
  const visibilityKey = canViewPrivate ? 'private' : `public:${sys.show_three_net_details === 'true'}`;
  const cacheColumns = `${columns}|${visibilityKey}`;
  const projectHistory = rows => Array.isArray(rows)
    ? rows.map(row => omitNullLossProbeFields(projectShowFields({ ...row }, sys, canViewPrivate)))
    : rows;
  const cached = getMetricsHistoryCache(id, clampedHours, cacheColumns, longHistoryPoints);
  if (cached && Date.now() - cached.timestamp < cacheDuration) {
    return createSuccessResponse(projectHistory(cached.data), { 'X-Cache': 'HIT' });
  }
  
  let data;
  try {
    data = await getMetricsHistory(
      env.DB,
      id,
      clampedHours,
      columns,
      server,
      longHistoryPoints
    );
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    if (/invalid history partition id/i.test(message)) {
      debug('[History] 服务器未分配历史分区，无法按主键范围查询:', message);
      return new Response(JSON.stringify({
        message: 'historyPartitionNotAssigned'
      }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (/no such column/i.test(message)) {
      debug('[History] 数据库字段缺失，可能尚未升级数据库:', message);
      return new Response(JSON.stringify({
        message: 'databaseUpgradeRequired'
      }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    throw e;
  }
  
  const sanitizedData = projectHistory(data);
  setMetricsHistoryCache(id, clampedHours, cacheColumns, sanitizedData, longHistoryPoints);
  
  return createSuccessResponse(sanitizedData, { 'X-Cache': 'MISS' });
}

export default {
  async fetch(request, env, ctx) {
    setDebug(env.DEBUG);
    setSettingsRootSecret(env.API_SECRET);

    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;

    // Koala fork: assets uploaded via API may carry octet-stream MIME;
    // rewrite JS/CSS types so browsers execute them.
    // v79: backup worker has no ASSETS binding; serve frontend assets from D1 backup_assets
    if ((method === 'GET' || method === 'HEAD') && !env.ASSETS && env.DB && (/^\/(static|koala|files|mikus|flags|os-icons)\//.test(path)||/^\/(favicon\.ico|favicon\.png|manifest\.json)$/.test(path))) {
      // Backup assets (#16): metadata first (chunk lengths only), then fetch
      // just the base64 chunks overlapping the requested byte range. HEAD
      // never reads chunk data; full GETs stream chunk by chunk instead of
      // decoding the whole asset (splash videos are megabytes) in memory.
      try {
        const meta = await env.DB.prepare(
          'SELECT idx, content_type, LENGTH(data) AS b64_len FROM backup_assets WHERE path = ? ORDER BY idx'
        ).bind(path).all();
        const chunks = (meta && meta.results) || [];
        if (chunks.length) {
          // Decoded size per chunk; only the final chunk may carry padding,
          // which we learn from its tail when needed for exact totals.
          const chunkBytes = chunks.map(c => Math.floor(Number(c.b64_len || 0) / 4) * 3);
          let total = chunkBytes.reduce((a, b) => a + b, 0);
          const lastIdx = chunks[chunks.length - 1].idx;
          const tailRow = await env.DB.prepare(
            'SELECT substr(data, -2) AS tail FROM backup_assets WHERE path = ? AND idx = ?'
          ).bind(path, lastIdx).first();
          const tail = String(tailRow?.tail || '');
          if (tail.endsWith('==')) total -= 2;
          else if (tail.endsWith('=')) total -= 1;
          chunkBytes[chunkBytes.length - 1] -= (tail.endsWith('==') ? 2 : tail.endsWith('=') ? 1 : 0);

          const headers = new Headers({
            'Content-Type': chunks[0].content_type || 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'Accept-Ranges': 'bytes',
            'Cache-Control': (path.startsWith('/static/') || url.searchParams.has('v'))
              ? 'public, max-age=31536000, immutable' : 'public, max-age=86400',
            'ETag': `W/"${chunks.length}-${total}"`
          });
          if (request.headers.get('If-None-Match') === headers.get('ETag')) {
            return new Response(null, { status: 304, headers });
          }

          let start = 0;
          let end = total - 1;
          let status = 200;
          const range = request.headers.get('Range');
          const m = range && range.match(/^bytes=(\d*)-(\d*)$/);
          if (m && (m[1] || m[2])) {
            if (!m[1]) {
              const suffix = Math.min(Number(m[2]), total);
              start = total - suffix;
            } else {
              start = Number(m[1]);
              end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
            }
            if (start > end || start >= total) {
              headers.set('Content-Range', `bytes */${total}`);
              return new Response(null, { status: 416, headers });
            }
            status = 206;
            headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
          }
          headers.set('Content-Length', String(Math.max(0, end - start + 1)));
          if (method === 'HEAD' || total === 0) {
            return new Response(null, { status, headers });
          }

          // Locate overlapping chunks by cumulative decoded offsets.
          const offsets = [];
          let acc = 0;
          for (const size of chunkBytes) { offsets.push(acc); acc += size; }
          const wanted = chunks
            .map((chunk, i) => ({ idx: chunk.idx, offset: offsets[i], size: chunkBytes[i] }))
            .filter(c => c.offset + c.size > start && c.offset <= end);
          const db = env.DB;
          const stream = new ReadableStream({
            async pull(controller) {
              const next = wanted.shift();
              if (!next) { controller.close(); return; }
              const row = await db.prepare(
                'SELECT data FROM backup_assets WHERE path = ? AND idx = ?'
              ).bind(path, next.idx).first();
              const bin = atob(String(row?.data || ''));
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
              const sliceStart = Math.max(0, start - next.offset);
              const sliceEnd = Math.min(bytes.length, end - next.offset + 1);
              controller.enqueue(bytes.slice(sliceStart, sliceEnd));
            }
          });
          return new Response(stream, { status, headers });
        }
      } catch (e) {}
      return new Response(JSON.stringify({error:'not_found',path}),{status:404,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
    }
    if ((method === 'GET' || method === 'HEAD') && env.ASSETS && (/^\/(static|koala|files|mikus|flags|os-icons)\//.test(path)||/^\/(favicon\.ico|favicon\.png|manifest\.json)$/.test(path))) {
      const assetRes = await env.ASSETS.fetch(method === 'HEAD' ? new Request(request.url, { method: 'GET', headers: request.headers }) : request);
      if (assetRes.ok) {
        const headers = new Headers(assetRes.headers);
        if (path.endsWith('.js')) headers.set('Content-Type', 'application/javascript;charset=UTF-8');
        else if (path.endsWith('.css')) headers.set('Content-Type', 'text/css;charset=UTF-8');
        else if (path.endsWith('.json')) headers.set('Content-Type', 'application/json;charset=UTF-8');
        else if (path.endsWith('.svg')) headers.set('Content-Type', 'image/svg+xml');
        else if (path.endsWith('.mp4')) headers.set('Content-Type', 'video/mp4');
        else if (path.endsWith('.jpg') || path.endsWith('.jpeg')) headers.set('Content-Type', 'image/jpeg');
        else if (path.endsWith('.png')) headers.set('Content-Type', 'image/png');
        headers.set('X-Content-Type-Options', 'nosniff');
        // Hashed /static and versioned /koala assets are immutable; flags short cache.
        if (path.startsWith('/static/') || url.searchParams.has('v')) {
          headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          headers.set('Cache-Control', 'public, max-age=86400');
        }
        headers.set('Accept-Ranges', 'bytes');
        // Workers Assets ignores Range; slice here so video seeks do not
        // re-download the whole file (#16).
        const range = method === 'GET' ? request.headers.get('Range') : null;
        const rm = range && range.match(/^bytes=(\d*)-(\d*)$/);
        if (rm && (rm[1] || rm[2]) && assetRes.status === 200) {
          const buf = await assetRes.arrayBuffer();
          const total = buf.byteLength;
          let s, e;
          if (!rm[1]) { const suffix = Math.min(+rm[2], total); s = total - suffix; e = total - 1; }
          else { s = +rm[1]; e = rm[2] ? Math.min(+rm[2], total - 1) : total - 1; }
          if (s > e || s >= total) {
            headers.set('Content-Range', `bytes */${total}`);
            headers.set('Content-Length', '0');
            return new Response(null, { status: 416, headers });
          }
          headers.set('Content-Range', `bytes ${s}-${e}/${total}`);
          headers.set('Content-Length', String(e - s + 1));
          return new Response(buf.slice(s, e + 1), { status: 206, headers });
        }
        return new Response(method === 'HEAD' ? null : assetRes.body, { status: assetRes.status, headers });
      }
      // v79 audit#2: missing asset must 404, not SPA-fallback HTML (masked backup entry bug)
      return new Response(JSON.stringify({error:'not_found',path}),{status:404,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
    }

    // Scanner/probe paths never reach the SPA fallback (#25).
    if (/^\/(\.env|\.git|\.svn|\.aws|wp-admin|wp-login\.php|phpmyadmin|\.well-known\/(?!security\.txt))/.test(path) ||
        /\.(env|git|sql|bak|old|swp)$/i.test(path)) {
      return new Response(JSON.stringify({ error: 'not_found', code: 404 }), {
        status: 404,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    const corsAllowedOrigins = getCorsAllowedOrigins(env);
    
    if (!env.API_SECRET || env.API_SECRET.length === 0) {
      const response = createBadRequestResponse('API_SECRET is required');
      return applyCors(response, request, corsAllowedOrigins);
    }
    
    if (method === 'OPTIONS') {
      return createOptionsResponse(request, corsAllowedOrigins);
    }

    if (method === 'GET' && path === '/admin/') {
      const target = new URL(request.url);
      const search = target.search;
      target.pathname = '/admin';
      target.search = '';
      // 与前端入口地址统一为 #/admin 形式；旧式 #admin 由前端归一化兼容
      target.hash = `/admin${search}`;
      return Response.redirect(target.toString(), 302);
    }

    if (method === 'GET' && path.startsWith('/assets/')) {
      try {
        const themeAssetResponse = await serveFrontend(request, env, await loadSettings(env.DB));
        if (themeAssetResponse.headers.get('X-CFSM-Theme-Asset') === '1') {
          return applyCors(cleanThemeAssetResponse(themeAssetResponse), request, corsAllowedOrigins);
        }
      } catch (e) {
      }
    }

    const bypassTurnstilePaths = [
      '/admin/api',
      '/api/ws',
    ];

    if (/%2e|%5c|\\/i.test(url.pathname) || path.includes('..')) {
      return applySecurityHeaders(applyCors(createNotFoundResponse(), request, corsAllowedOrigins), { noStore: true });
    }
    const isApiRequest = path.startsWith('/api/') || path.startsWith('/admin/api');
    if (isApiRequest || path === '/update' || path === '/clearHistory' || path === '/updateDatabase') {
      await initDatabase(env.DB);
    }
    // Public API rate limit (per IP, generous for dashboard polling) and
    // app-password failure gate.
    if ((isApiRequest && path !== '/api/ws') || path === '/theme' ||
        path === '/updateDatabase' || path === '/clearHistory') {
      // Per-path caps sized to real dashboard polling, plus a global
      // per-IP ceiling across API paths (#14). /update agent reporting is
      // authenticated separately and not counted here.
      const PATH_LIMITS = {
        '/api/history/all': 60, '/api/servers': 300, '/api/server': 300,
        '/api/config': 120, '/theme': 60, '/admin/api': 600,
        '/updateDatabase': 10, '/clearHistory': 10
      };
      const limit = PATH_LIMITS[path] ?? 300;
      const rl = memoryRateLimit(`api:${clientIp(request)}:${path}`, limit, 60000);
      const globalRl = memoryRateLimit(`api-global:${clientIp(request)}`, 1200, 60000);
      if (!rl.allowed || !globalRl.allowed) {
        const retry = Math.max(rl.retryAfterSeconds, globalRl.retryAfterSeconds);
        return applySecurityHeaders(applyCors(tooManyRequestsResponse(retry), request, corsAllowedOrigins),
          { noStore: true, secure: url.protocol === 'https:' });
      }
    }

    // /api/config 在不带 X-Turnstile-Token 且不带 X-Turnstile-Verified 时仍然 bypass（用于初始化判断是否需要验证），
    // 带 token 或 verified header 时则走完整验证流程，以便复用 verified 字段返回验证结果
    const isTurnstileBypassed = (reqPath) => {
      if (bypassTurnstilePaths.includes(reqPath)) return true;
      if (reqPath === '/api/config' && !request.headers.get('X-Turnstile-Token') && !request.headers.get('X-Turnstile-Verified')) return true;
      return false;
    };

    let setTurnstileVerified = false;
    let sys = null;
    if (isApiRequest && request.headers.get('X-App-Password')) {
      sys = await loadSiteSettings(env.DB, { epochCheck: true, env });
      if (sys.app_password && !await verifyAppPasswordAccess(request, sys)) {
        const failKey = `app-password-fail:${clientIp(request)}`;
        const rl = memoryRateLimit(failKey, 20, 15 * 60000);
        if (!rl.allowed) {
          return applySecurityHeaders(applyCors(tooManyRequestsResponse(rl.retryAfterSeconds), request, corsAllowedOrigins), { noStore: true });
        }
      }
    }

    if (isApiRequest && !isTurnstileBypassed(path)) {
      sys = await loadSiteSettings(env.DB, { epochCheck: true, env });
      const turnstileEnabled = sys.turnstile_enabled === 'true';
      const turnstileSecretKey = sys.turnstile_secret_key || '';
      
      // 全局 Turnstile 验证：仅 turnstile_enabled 开启时拦截所有 API 请求
      // turnstile_login_enabled 仅在登录时验证，不在此处拦截
      // 携带正确 App 访问口令的第三方客户端放行；登录处的 Turnstile 校验同样可由 App 口令绕过。
      if (turnstileEnabled && !await verifyAppPasswordAccess(request, sys)) {
        const hasValidCookie = await isTurnstileVerified(request, env, sys);
        
        if (!hasValidCookie) {
          const turnstileToken = request.headers.get('X-Turnstile-Token');
          const isVerified = await verifyTurnstileToken(turnstileToken, turnstileSecretKey);
          
          if (!isVerified) {
            const response = createErrorResponse(new AppError('Turnstile verification failed', 403));
            return applyCors(response, request, corsAllowedOrigins);
          }
          
          setTurnstileVerified = true;
        }
      }
    }

    async function ensureSiteSettings() {
      if (!sys) {
        sys = await loadSiteSettings(env.DB, { epochCheck: true, env });
      }
      return sys;
    }

    async function ensureFullSettings() {
      sys = await loadSettings(env.DB, { epochCheck: true, env });
      return sys;
    }

    const routes = [
      { method: 'POST', path: '/update', handler: () => handleUpdate(request, env, ctx) },
      { method: 'GET', path: '/update', handler: () => handleUpdateWebSocketUpgrade(request, env) },
      { method: 'GET', path: '/__do/health', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys) && !await verifyAppPasswordAccess(request, sys)) {
          return simpleAuthResponse();
        }
        if (!env.METRICS_BROADCASTER) {
          return createSuccessResponse({ ok: false, reason: 'DO not bound' });
        }
        try {
          const id = env.METRICS_BROADCASTER.idFromName('global');
          const stub = env.METRICS_BROADCASTER.get(id);
          return await stub.fetch('http://internal/health');
        } catch (e) {
          return createSuccessResponse({ ok: false, reason: e.message });
        }
      }},
      { method: 'GET', path: '/api/config', handler: async () => {
        await ensureSiteSettings();
        const appearanceOptions = await loadAppearanceOptions(env.DB);
        const turnstileEnabled = sys.turnstile_enabled === 'true';
        const turnstileLoginEnabled = sys.turnstile_login_enabled === 'true';
        let verified = false;
        let turnstileVerified = null;

        if (turnstileEnabled) {
          verified = await isTurnstileVerified(request, env, sys);
          if (setTurnstileVerified) {
            verified = true;
            const expires = Math.floor(Date.now() / 1000) + 3600;
            const cookieData = { expires, verified: true, timestamp: Date.now(), ip: sha256Hex(clientIp(request)).slice(0, 16) };
            turnstileVerified = await encryptTurnstileData(cookieData, env, sys);
          }
        }

        const isLoggedIn = await checkAuth(request, env, sys);
        const remoteVersion = isLoggedIn ? await getRemoteVersion() : null;

        return createSuccessResponse({
          version: CURRENT_VERSION, koala_version: 'v82',
          ...(isLoggedIn ? {
            last_workers_version: remoteVersion?.workers || null,
            last_agent_version: remoteVersion?.agent || null
          } : {}),
          is_public: sys.is_public === 'true',
          authorization: isLoggedIn,
          turnstile_enabled: turnstileEnabled,
          turnstile_login_enabled: turnstileEnabled || turnstileLoginEnabled,
          turnstile_login_ready: Boolean(sys.turnstile_site_key && sys.turnstile_secret_key),
          setup_required: !sys.password,
          turnstile_site_key: sys.turnstile_site_key || '',
          custom_ct_name: sys.custom_ct_name || '电信',
          custom_cu_name: sys.custom_cu_name || '联通',
          custom_cm_name: sys.custom_cm_name || '移动',
          custom_bd_name: sys.custom_bd_name || 'BGP',
          node_1_name: sys.node_1_name || 'Node 1',
          node_2_name: sys.node_2_name || 'Node 2',
          node_3_name: sys.node_3_name || 'Node 3',
          node_4_name: sys.node_4_name || 'Node 4',
          site_title: appearanceOptions.site_title || '',
          display_mode: appearanceOptions.display_mode || 'bar',
          preferred_theme: appearanceOptions.preferred_theme || 'auto',
          default_language: appearanceOptions.default_language || 'auto',
          theme_options: appearanceOptions.theme_options || {},
          verified: verified,
          turnstile_verified: turnstileVerified,
          frontend_ws_timeout_minutes: Number(normalizeFrontendWsTimeoutMinutes(sys.frontend_ws_timeout_minutes)),
          long_history_points: Number(normalizeLongHistoryPoints(sys.long_history_points)),
          latency_window: {
            points: DASHBOARD_LATENCY_WINDOW_POINTS,
            hours: DASHBOARD_LATENCY_WINDOW_HOURS
          }
        });
      }},
      { method: 'GET', path: '/theme', handler: async () => {
        const themeResult = await handleTheme()
        if (!themeResult.ok) {
          return new Response(JSON.stringify({
            error: themeResult.error || 'themeStoreProxyFailed',
            code: 502,
            fallback: 'client'
          }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
          })
        }

        return createSuccessResponse(themeResult.themeStore, {
          'X-CFSM-Theme-Source': themeResult.cached ? 'cache' : 'raw'
        })
      }},
      { method: 'POST', path: '/api/theme_options', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys)) {
          return simpleAuthResponse();
        }

        let data;
        try {
          data = await readJsonLimited(request, 65536);
        } catch (e) {
          if (e instanceof BodyTooLargeError) return createPayloadTooLargeResponse();
          return createBadRequestResponse('invalidJson');
        }

        const themeOptions = data?.theme_options;
        if (!isValidThemeOptions(themeOptions)) {
          return createBadRequestResponse('invalidThemeOptionsFormat');
        }

        await saveThemeOptions(env.DB, themeOptions);
        sys.theme_options = themeOptions;
        return createSuccessResponse({
          success: true,
          theme_options: themeOptions,
          message: 'updateSuccess'
        });
      }},
      { method: 'GET', path: '/api/server', handler: async () => {
        await ensureSiteSettings();
        return handleServerAPI(request, env, sys);
      }},
      { method: 'GET', path: '/api/servers', handler: async () => {
        await ensureFullSettings();
        return handleServersAPI(request, env, sys);
      }},
      { method: 'GET', path: '/api/ws', handler: async () => handleWebSocketUpgrade(request, env) },

      { method: 'GET', path: '/api/history/all', handler: async () => {
        await ensureSiteSettings();
        const id = url.searchParams.get('id');
        if (!id || id.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(id)) {
          return createBadRequestResponse('invalidServerId');
        }
        const hours = parseFloat(url.searchParams.get('hours') || '24');
        const allColumns = HISTORY_ALL_QUERY_COLUMNS.join(', ');
        // 后续版本可以删掉region 字段，用于升级数据库提示
        return fetchHistoryData(env, request, id, hours, allColumns, sys);
      }},
      { method: 'POST', path: '/admin/api', handler: async () => {
        await ensureSiteSettings();
        return handleAdminAPI(request, env, sys, ensureFullSettings, ctx);
      }},
      { method: 'POST', path: '/updateDatabase', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys)) {
          return simpleAuthResponse();
        }
        const result = await updateDatabase(env.DB);
        return createSuccessResponse(result);
      }},
      { method: 'POST', path: '/clearHistory', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys)) {
          return simpleAuthResponse();
        }
        const result = await clearHistory(env.DB);
        return createSuccessResponse(result);
      }}
    ];

    for (const route of routes) {
      if (route.method === method && route.path === path) {
        const response = await route.handler();

        // WebSocket 升级响应直接原样返回，不能修改 response 对象
        if (response.status === 101) {
          return response;
        }

        const isApi = path.startsWith('/api/') || path.startsWith('/admin/api') ||
          path === '/update' || path === '/clearHistory' || path === '/updateDatabase';
        return applySecurityHeaders(applyCors(response, request, corsAllowedOrigins),
          { noStore: isApi, secure: url.protocol === 'https:' });
      }
    }

    const knownPathMethods = routes.filter(r => r.path === path).map(r => r.method);
    if (knownPathMethods.length) {
      return applySecurityHeaders(
        applyCors(createMethodNotAllowedResponse(knownPathMethods), request, corsAllowedOrigins),
        { noStore: true });
    }
    if (path.startsWith('/api/') || path.startsWith('/admin/api') || /\.[a-z0-9]{1,8}$/i.test(path) || !(path==='/'||path==='/admin'||/^\/server\/[^/]+$/.test(path))) {
      return applySecurityHeaders(applyCors(createNotFoundResponse(), request, corsAllowedOrigins), { noStore: true });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return applySecurityHeaders(
        applyCors(createMethodNotAllowedResponse(['GET', 'HEAD']), request, corsAllowedOrigins),
        { noStore: true });
    }
    const fullSettings = await loadSettings(env.DB);
    const frontendResponse = await serveFrontend(request, env, fullSettings);
    return applySecurityHeaders(applyCors(frontendResponse, request, corsAllowedOrigins), { secure: url.protocol === 'https:' });
  },

  async scheduled(event, env, ctx) {
    setSettingsRootSecret(env.API_SECRET);
    // Unified cron (v81 #4): a single */1 trigger drives everything.
    // Any legacy extra trigger (e.g. hourly from an old deploy) is treated
    // as the same minute job and deduped, never double-run.
    const now = new Date(event?.scheduledTime || Date.now());
    const day = now.getUTCDay();
    const hour = now.getUTCHours();
    const minute = now.getUTCMinutes();
    const minuteKey = Math.floor(now.getTime() / 60000);
    // Dedupe only real scheduler deliveries (they carry scheduledTime).
    if (event?.scheduledTime) {
      if (scheduledMinuteSeen === minuteKey) return;
      scheduledMinuteSeen = minuteKey;
    }
    debug(`[Cron] 定时任务触发: ${event?.cron} @ ${now.toISOString()}`);

    const errors = [];
    const run = async (name, fn) => {
      try { await fn(); } catch (e) {
        errors.push(name);
        console.error(`[Cron] ${name} failed:`, e?.message || e);
      }
    };

    // Weekly rotation with catch-up + compensation (#18): attempted on the
    // hour and half hour; weeklyCleanup is marker-idempotent and takes a
    // D1 lock, so main+backup racing the same week rotate exactly once and
    // a missed Sunday 00:00 rotates at the next attempt instead of never.
    if (minute === 0 || minute === 30) {
      await run('weeklyCleanup', () =>
        weeklyCleanup(env.DB, { now: now.getTime(), force: day === 0 && hour === 0 }));
    }

    const rotationSkipWindow = day === 0 && hour === 0 && minute < 5;
    const siteSettings = rotationSkipWindow && minute % 15 !== 0
      ? null
      : await loadSiteSettings(env.DB, {
          forceRefresh: !!env.METRICS_BROADCASTER && minute % 2 === 0,
          env
        });
    // Double-notify prevention (#18): only the primary deployment sends
    // scheduled notifications. env.NOTIFY_ROLE wins; otherwise the
    // notify_role setting (default primary; parent flips the backup
    // deployment's D1 row to 'secondary').
    const notifyRole = env.NOTIFY_ROLE || siteSettings?.notify_role || 'primary';
    const isPrimaryNotifier = notifyRole !== 'secondary';

    if (!isPrimaryNotifier) {
      debug('[Cron] notify_role=secondary，跳過排程通知');
    } else if (rotationSkipWindow) {
      debug('[Cron] 每周日0:00-0:05表轮换期间，跳过离线节点检测');
    } else {
      await run('checkOfflineNodes', () => checkOfflineNodes(env.DB, { siteSettings }));
      await run('checkResourceAlerts', () => checkResourceAlerts(env, { siteSettings }));
    }

    // Expiry notices: hourly plus quarter-hour compensation for a missed
    // hour; the date+content dedupe claim inside prevents repeats.
    if (isPrimaryNotifier && minute % 15 === 0) {
      await run('checkExpiringServers', () =>
        checkExpiringServers(env.DB, { scheduled: true, now: now.getTime() }));
    }
    if (errors.length) debug('[Cron] 本轮失败任务:', errors.join(','));
  }
};
