import { initDatabase, weeklyCleanup, getMetricsHistory, clearHistory } from './database/schema.js';
import { checkOfflineNodes, checkExpiringServers, checkResourceAlerts } from './services/notification.js';
import { updateDatabase } from './database/updateDatabase.js';
import { handleAdminAPI } from './handlers/admin.js';
import { serveFrontend } from './handlers/frontend.js';
import { handleUpdate, handleWebSocketUpgrade, handleUpdateWebSocketUpgrade } from './handlers/update.js';
import { handleServerAPI, handleServersAPI } from './handlers/dashboard.js';
import { handleTheme } from './handlers/theme.js';
import { isValidThemeOptions, loadSettings, loadSiteSettings, loadAppearanceOptions, normalizeFrontendWsTimeoutMinutes, normalizeLongHistoryPoints, saveThemeOptions, setDebug, debug } from './utils/settings.js';
import { omitNullLossProbeFields } from './handlers/dashboard.js';
import { checkAuth, hasAppPasswordAccess, simpleAuthResponse } from './middleware/auth.js';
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
  const canViewPrivate = isLoggedIn || hasAppPasswordAccess(request, sys);
  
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

  const cached = getMetricsHistoryCache(id, clampedHours, columns, longHistoryPoints);
  if (cached && Date.now() - cached.timestamp < cacheDuration) {
    const cachedData = Array.isArray(cached.data)
      ? cached.data.map(omitNullLossProbeFields)
      : cached.data;
    return createSuccessResponse(cachedData, { 'X-Cache': 'HIT' });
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
  
  const sanitizedData = Array.isArray(data)
    ? data.map(omitNullLossProbeFields)
    : data;
  setMetricsHistoryCache(id, clampedHours, columns, sanitizedData, longHistoryPoints);
  
  return createSuccessResponse(sanitizedData, { 'X-Cache': 'MISS' });
}

export default {
  async fetch(request, env, ctx) {
    setDebug(env.DEBUG);

    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;

    // Koala fork: assets uploaded via API may carry octet-stream MIME;
    // rewrite JS/CSS types so browsers execute them.
    // v79: backup worker has no ASSETS binding; serve frontend assets from D1 backup_assets
    if ((method === 'GET' || method === 'HEAD') && !env.ASSETS && env.DB && (/^\/(static|koala|files|mikus|flags|os-icons)\//.test(path)||/^\/(favicon\.ico|favicon\.png|manifest\.json)$/.test(path))) {
      try {
        const rows = await env.DB.prepare('SELECT content_type,data FROM backup_assets WHERE path=? ORDER BY idx').bind(path).all();
        const list = rows && rows.results;
        if (list && list.length) {
          const b64 = list.map(r => r.data).join('');
          const bin = atob(b64); const bytes = new Uint8Array(bin.length);
          for (let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
          const headers = new Headers({'Content-Type': list[0].content_type || 'application/octet-stream','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes','Cache-Control':(path.startsWith('/static/')||url.searchParams.has('v'))?'public, max-age=31536000, immutable':'public, max-age=86400'});
          const range = request.headers.get('Range');
          const m = range && range.match(/^bytes=(\d*)-(\d*)$/);
          if (m && (m[1] || m[2])) {
            let s, e;
            if (!m[1]) { const suffix = Math.min(+m[2], bytes.length); s = bytes.length - suffix; e = bytes.length - 1; }
            else { s = +m[1]; e = m[2] ? Math.min(+m[2], bytes.length - 1) : bytes.length - 1; }
            if (s > e || s >= bytes.length) {
              headers.set('Content-Range', `bytes */${bytes.length}`);
              return new Response(null, { status: 416, headers });
            }
            headers.set('Content-Range',`bytes ${s}-${e}/${bytes.length}`); headers.set('Content-Length',String(e-s+1));
            return new Response(method==='HEAD'?null:bytes.slice(s,e+1),{status:206,headers}); }
          headers.set('Content-Length',String(bytes.length));
          return new Response(method==='HEAD'?null:bytes,{status:200,headers});
        }
      } catch(e) {}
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
        return new Response(method === 'HEAD' ? null : assetRes.body, { status: assetRes.status, headers });
      }
      // v79 audit#2: missing asset must 404, not SPA-fallback HTML (masked backup entry bug)
      return new Response(JSON.stringify({error:'not_found',path}),{status:404,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});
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
    if (isApiRequest && path !== '/api/ws') {
      const limit = path === '/api/history/all' ? 120 : 600;
      const rl = memoryRateLimit(`api:${clientIp(request)}:${path}`, limit, 60000);
      if (!rl.allowed) {
        return applySecurityHeaders(applyCors(tooManyRequestsResponse(rl.retryAfterSeconds), request, corsAllowedOrigins), { noStore: true });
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
      sys = await loadSiteSettings(env.DB);
      if (sys.app_password && !hasAppPasswordAccess(request, sys)) {
        const failKey = `app-password-fail:${clientIp(request)}`;
        const rl = memoryRateLimit(failKey, 20, 15 * 60000);
        if (!rl.allowed) {
          return applySecurityHeaders(applyCors(tooManyRequestsResponse(rl.retryAfterSeconds), request, corsAllowedOrigins), { noStore: true });
        }
      }
    }

    if (isApiRequest && !isTurnstileBypassed(path)) {
      sys = await loadSiteSettings(env.DB);
      const turnstileEnabled = sys.turnstile_enabled === 'true';
      const turnstileSecretKey = sys.turnstile_secret_key || '';
      
      // 全局 Turnstile 验证：仅 turnstile_enabled 开启时拦截所有 API 请求
      // turnstile_login_enabled 仅在登录时验证，不在此处拦截
      // 携带正确 App 访问口令的第三方客户端放行；登录处的 Turnstile 校验同样可由 App 口令绕过。
      if (turnstileEnabled && !hasAppPasswordAccess(request, sys)) {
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
        sys = await loadSiteSettings(env.DB);
      }
      return sys;
    }

    async function ensureFullSettings() {
      sys = await loadSettings(env.DB);
      return sys;
    }

    const routes = [
      { method: 'POST', path: '/update', handler: () => handleUpdate(request, env, ctx) },
      { method: 'GET', path: '/update', handler: () => handleUpdateWebSocketUpgrade(request, env) },
      { method: 'GET', path: '/__do/health', handler: async () => {
        await ensureSiteSettings();
        if (!await checkAuth(request, env, sys) && !hasAppPasswordAccess(request, sys)) {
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
          version: CURRENT_VERSION, koala_version: 'v81',
          ...(isLoggedIn ? {
            last_workers_version: remoteVersion?.workers || null,
            last_agent_version: remoteVersion?.agent || null
          } : {}),
          is_public: sys.is_public === 'true',
          authorization: isLoggedIn,
          turnstile_enabled: turnstileEnabled,
          turnstile_login_enabled: turnstileEnabled || turnstileLoginEnabled,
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
          { noStore: isApi });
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
    return applySecurityHeaders(applyCors(frontendResponse, request, corsAllowedOrigins));
  },

  async scheduled(event, env, ctx) {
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

    if (minute === 0) {
      // Weekly rotation with catch-up: weeklyCleanup is idempotent per week
      // and rotates late if Sunday 00:00 was missed.
      await run('weeklyCleanup', () =>
        weeklyCleanup(env.DB, { now: now.getTime(), force: day === 0 && hour === 0 }));
    }

    if (day === 0 && hour === 0 && minute < 5) {
      debug('[Cron] 每周日0:00-0:05表轮换期间，跳过离线节点检测');
    } else {
      const siteSettings = await loadSiteSettings(env.DB, {
        forceRefresh: !!env.METRICS_BROADCASTER && minute % 2 === 0
      });
      await run('checkOfflineNodes', () => checkOfflineNodes(env.DB, { siteSettings }));
      await run('checkResourceAlerts', () => checkResourceAlerts(env, { siteSettings }));
    }

    if (minute === 0) {
      await run('checkExpiringServers', () =>
        checkExpiringServers(env.DB, { scheduled: true, now: now.getTime() }));
    }
    if (errors.length) debug('[Cron] 本轮失败任务:', errors.join(','));
  }
};
