import { buildAuthCookie, buildClearAuthCookie, buildUaCookie, buildClearUaCookie, checkAuth, simpleAuthResponse, validateCredentials, generateToken, verifyAppPasswordAccess, hashAppPassword } from '../middleware/auth.js';
import { getLatestMetricsForAllServers } from '../database/schema.js';
import { getAllServers, clearServersListCache, clearServerCaches } from '../utils/cache.js';
import { isValidThemeOptions, isWssReportConfigured, isWssReportEnabled, normalizeBooleanSetting, normalizeDefaultLanguage, normalizeDisplayMode, normalizeExpireNotificationTime, normalizeExpireReminder, normalizeFrontendWsTimeoutMinutes, normalizeLongHistoryPoints, normalizeNotificationLanguage, normalizeNotificationTemplate, normalizeNotificationTimezone, normalizeNotificationWebhookBody, normalizeNotificationWebhookFormat, normalizeNotificationWebhookHeaders, normalizeNotificationWebhookMethod, normalizePreferredTheme, normalizeResourceAlertRules, normalizeTgNotify, normalizeWssReportHours, preserveInvalidBooleanSetting, preserveInvalidWssReportHours, saveSiteOptions, saveAppearanceOptions, saveThemeOptions, validateAppPassword, validateUserAgent, SITE_FIELDS, APPEARANCE_FIELDS, IMPORTABLE_SITE_FIELDS, IMPORTABLE_APPEARANCE_FIELDS, loadSiteSettings, loadAppearanceOptions, ENCRYPTED_SETTING_FIELDS } from '../utils/settings.js';
import { mergeMetricsIntoServer } from '../utils/metrics.js';
import { normalizePctOrNull } from '../utils/traffic.js';
import { verifyTurnstileToken, hashPassword } from '../utils/common.js';
import { AppError, createSuccessResponse, createBadRequestResponse, createUnauthorizedResponse, createErrorResponse, createPayloadTooLargeResponse } from '../utils/errors.js';
import { authRateScope, clearAuthFailures, reserveAuthAttempts, tooManyRequestsResponse, readJsonLimited, BodyTooLargeError, perServerAgentSecret, autoDiscoveryAgentSecret, sanitizeErrorMessage, constantTimeEqual, isAdminWriteOriginAllowed, memoryRateLimit, clientIp } from '../utils/security.js';
import { getCorsAllowedOrigins } from '../utils/cors.js';
import { isSafeImageUrl } from '../utils/csp.js';
import { normalizeTrafficLimitGb } from '../utils/traffic.js';
import { addServerColumns } from '../database/updateDatabase.js';
import { clearResourceAlertState, isSmtpNotificationTarget, sendNotification } from '../services/notification.js';
import { getNotificationMessages } from '../services/notificationMessages.js';
import { HISTORY_PARTITION_PICK_SQL, insertServerWithPartition } from '../database/indexOptimization.js';
import { isValidTrafficCorrection, normalizeConnectionMode, normalizePingMode, normalizeWssReportInterval, validateAgentConfigInput, validatePingNode, validateNetworkInterfaces } from '../utils/agentConfig.js';
import { scheduleAgentConfigChanged, scheduleAgentReportModeChanged } from '../utils/agentConfigNotify.js';
import { detectBillingCycle, detectCurrencySymbol, normalizeBillingCycle, normalizeCurrency, normalizePrice, renewExpireDateIfNeeded } from '../utils/serverBilling.js';
import { THEME_PREVIEW_AUTH_TTL_SECONDS } from '../utils/config.js';
import { handlePasskeyAction } from './passkey.js';

const PING_NODE_FIELDS = ['custom_ct', 'custom_cu', 'custom_cm', 'custom_bd', 'node_1', 'node_2', 'node_3', 'node_4'];
const THEME_PREVIEW_AUTH_COOKIE = 'cfsm_theme_preview_auth';
const DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO = 20;

// 导入服务器：分区号在同一条 INSERT 内分配，优先沿用文件里的 history_partition_id（若空闲），
// 否则取最小空闲值。与新增共用同一套表达式，避免与并发新增撞号。
const IMPORT_SERVER_SQL = `
  WITH pref(p) AS (SELECT ?),
  next AS (
    SELECT ${HISTORY_PARTITION_PICK_SQL} AS pid
    FROM pref
  )
  INSERT INTO servers (id, name, server_group, region, tags, note, price, billing_cycle, auto_renewal,
    currency, expire_date,
    traffic_limit, traffic_calc_type, "interface", reset_day, collect_interval, report_interval, wss_report_interval, connection_mode, ping_mode,
    auto_update, custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4, rx_correction, tx_correction,
    offline_notify_disabled, is_hidden, sort_order, history_partition_id, timestamp, traffic_alert_percent)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, pid, ?, ?
  FROM next
  WHERE pid IS NOT NULL
`;

function toUsageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function isDurableObjectsHibernationInvocationType(value) {
  const type = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!type) return false;
  return type.includes('hibernation') || (type.includes('websocket') && type.includes('message'));
}

function normalizeBooleanFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true' ? '1' : '0';
}

function normalizeServerRegion(value) {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
}

function normalizeServerBillingData(data = {}) {
  const billingCycle = normalizeBillingCycle(data.billing_cycle || detectBillingCycle(data.price));
  const autoRenewal = normalizeBooleanFlag(data.auto_renewal);

  return {
    price: normalizePrice(data.price),
    billing_cycle: billingCycle,
    auto_renewal: autoRenewal,
    currency: normalizeCurrency(data.currency || detectCurrencySymbol(data.price) || '¥'),
    expire_date: renewExpireDateIfNeeded(
      data.expire_date || '',
      billingCycle,
      autoRenewal
    ).expire_date
  };
}

function isValidUUID(id) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

function isValidName(name) {
  return name && typeof name === 'string' && name.trim().length > 0 && name.length <= 100;
}

function isMissingColumnError(error) {
  const message = error?.message || String(error);
  return /no such column|has no column/i.test(message);
}

async function handleServerMutationError(db, error, fallbackMessage) {
  if (isMissingColumnError(error)) {
    console.warn('检测到数据库字段缺失，尝试添加缺失字段...');
    await addServerColumns(db);
    return createBadRequestResponse('dbColumnsAdded');
  }

  const errMsg = error?.message || String(error);
  return createBadRequestResponse(errMsg || fallbackMessage);
}

function sanitizeCspDomains(input) {
  if (!input || typeof input !== 'string') return '';
  return input
    .split(',')
    .map(s => s.trim())
    .map(normalizeCspOrigin)
    .filter(Boolean)
    .filter((domain, index, arr) => arr.indexOf(domain) === index)
    .join(',');
}

function normalizeCspOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\s;"']/.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return '';
    if (url.username || url.password || url.search || url.hash) return '';
    if (url.pathname && url.pathname !== '/') return '';
    return url.origin;
  } catch (_) {
    return '';
  }
}

function normalizePingNodeFields(source, fields = PING_NODE_FIELDS) {
  const values = {};
  for (const field of fields) {
    if (source?.[field] === undefined) continue;
    const result = validatePingNode(source[field]);
    if (!result.valid) {
      return { valid: false, field };
    }
    // Keep the disabled-node sentinel as text so D1 does not coerce it to 0.0 in TEXT columns.
    values[field] = source[field] === 0 || source[field] === '0' ? '0' : result.value;
  }
  return { valid: true, values };
}

function normalizeImportedPingNodeValue(value) {
  return value === null || value === undefined ? '' : value;
}

function normalizeNetworkInterfaceField(value) {
  const result = validateNetworkInterfaces(value);
  if (!result.valid) {
    return { valid: false, value: '' };
  }
  return { valid: true, value: result.value };
}

function hasAppearanceInput(settings) {
  if (settings.appearance_options !== undefined) return true;
  return APPEARANCE_FIELDS
    .filter(field => field !== 'theme_options')
    .some(field => settings[field] !== undefined);
}

function extractBearerToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  const parts = authHeader.trim().split(/\s+/);
  return parts[0] === 'Bearer' && parts[1] ? parts[1] : '';
}

function buildThemePreviewUrl(request, themeUrl) {
  const previewUrl = new URL('/', request.url);
  previewUrl.searchParams.set('theme_url', themeUrl);
  return previewUrl.toString();
}

function buildThemePreviewAuthCookie(request, token) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${THEME_PREVIEW_AUTH_COOKIE}=${encodeURIComponent(token)}; Max-Age=${THEME_PREVIEW_AUTH_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function buildClearThemePreviewAuthCookie(request) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${THEME_PREVIEW_AUTH_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function createSuccessResponseWithCookies(data, cookies = []) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  for (const cookie of cookies) {
    if (cookie) headers.append('Set-Cookie', cookie);
  }
  return new Response(JSON.stringify(data), { status: 200, headers });
}

function normalizeThemeUrl(value) {
  if (value === undefined) return undefined;
  const raw = String(value || '').trim();
  if (!raw) return '';

  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (url.hostname !== 'github.com') return null;
    if (url.username || url.password || url.search || url.hash) return null;

    const parts = url.pathname.split('/').filter(Boolean);
    const ref = parts[3];
    if (
      parts.length < 4 ||
      parts[2] !== 'tree' ||
      !/^[A-Za-z0-9._-]+$/.test(parts[0]) ||
      !/^[A-Za-z0-9._-]+$/.test(parts[1]) ||
      !/^[A-Za-z0-9._-]+$/.test(ref) ||
      parts.some(part => part === '.' || part === '..' || /[%\\]/.test(part))
    ) {
      return null;
    }

    return `https://github.com/${parts.join('/')}`;
  } catch (_) {
    return null;
  }
}

function getThemeRawIndexUrl(themeUrl) {
  const normalized = normalizeThemeUrl(themeUrl);
  if (!normalized) return '';

  const url = new URL(normalized);
  const parts = url.pathname.split('/').filter(Boolean);
  const owner = parts[0];
  const repo = parts[1];
  const ref = parts[3];
  const themePath = [owner, repo, ref, ...parts.slice(4)]
    .map(part => encodeURIComponent(part))
    .join('/');
  return `https://raw.githubusercontent.com/${themePath}/index.html`;
}

const THEME_INDEX_MAX_BYTES = 2 * 1024 * 1024;
export function isPinnedThemeUrl(themeUrl) {
  const normalized = normalizeThemeUrl(themeUrl);
  if (!normalized) return false;
  const ref = new URL(normalized).pathname.split('/').filter(Boolean)[3];
  return /^[0-9a-f]{40}$/i.test(ref || '');
}
// Fetch the theme entry bounded and compute its SRI hash (#25). A changed
// theme_url must be pinned to a full commit SHA; the stored SRI lets the
// frontend handler verify the exact bytes it serves (integration point).
async function fetchThemeIndexSri(themeUrl) {
  if (!themeUrl) return { ok: true, sri: '' };
  const rawIndexUrl = getThemeRawIndexUrl(themeUrl);
  if (!rawIndexUrl) return { ok: false, sri: '' };
  try {
    const res = await fetch(rawIndexUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'CFSM-Theme-Validate' },
      signal: AbortSignal.timeout(5000),
      redirect: 'error'
    });
    if (!res.ok) return { ok: false, sri: '' };
    const declared = Number(res.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > THEME_INDEX_MAX_BYTES) return { ok: false, sri: '' };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > THEME_INDEX_MAX_BYTES) return { ok: false, sri: '' };
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sri = 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(digest)));
    return { ok: true, sri };
  } catch (_) {
    return { ok: false, sri: '' };
  }
}
async function validateThemeUrlAvailable(themeUrl) {
  return (await fetchThemeIndexSri(themeUrl)).ok;
}

async function deleteServer(db, id) {
  // Always delete history rows: the tables have no FK in practice, and the
  // old FK-gated delete left rows behind that a reused history_partition_id
  // would then expose as the new server's history (v81 #26).
  const statements = [];
  for (const table of ['metrics_history', 'metrics_history_old']) {
    const exists = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name = ?"
    ).bind(table).first();
    if (exists) statements.push(db.prepare(`DELETE FROM ${table} WHERE server_id = ?`).bind(id));
  }
  statements.push(db.prepare('DELETE FROM servers WHERE id = ?').bind(id));
  if (typeof db.batch === 'function') await db.batch(statements);
  else for (const stmt of statements) await stmt.run();
}

async function notifyServerDeleted(env, ctx, id) {
  if (!env?.METRICS_BROADCASTER) return;
  const task = (async () => {
    try {
      const stub = env.METRICS_BROADCASTER.get(env.METRICS_BROADCASTER.idFromName('global'));
      await stub.fetch('http://internal/server-deleted', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: id })
      });
    } catch (_) {}
  })();
  if (ctx?.waitUntil) ctx.waitUntil(task); else await task;
}

function getUtcTodayRange() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const end = new Date(start.getTime() + 86400000 - 1);
  return {
    date: start.toISOString().slice(0, 10),
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
    startTime: start.toISOString(),
    endTime: end.toISOString()
  };
}

function getUtcYesterdayRange() {
  const now = new Date();
  const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(todayStart.getTime() - 86400000);
  const end = new Date(todayStart.getTime() - 1);
  return {
    date: start.toISOString().slice(0, 10),
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
    startTime: start.toISOString(),
    endTime: end.toISOString()
  };
}

async function cloudflareGraphql(query, variables, token) {
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json();
  if (!response.ok || data.errors) {
    const message = data.errors && data.errors.length > 0 ? data.errors.map(e => e.message).join('; ') : 'Cloudflare GraphQL request failed';
    throw new Error(message);
  }
  return data.data;
}

function estimateDurableObjectsWebSocketBillableRequests(messages) {
  const count = toUsageNumber(messages);
  if (count <= 0) return 0;
  return Math.ceil(count / DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO);
}

export function estimateDurableObjectsBillableRequests(breakdown = {}) {
  if (breakdown === null || typeof breakdown !== 'object') {
    return estimateDurableObjectsWebSocketBillableRequests(breakdown);
  }

  const httpRequests = toUsageNumber(breakdown.httpRequests);
  const hibernationWakeups = toUsageNumber(breakdown.hibernationWakeups);
  const inboundWebSocketMessages = toUsageNumber(breakdown.inboundWebSocketMessages);

  return Math.ceil(httpRequests) +
    Math.ceil(hibernationWakeups) +
    estimateDurableObjectsWebSocketBillableRequests(inboundWebSocketMessages);
}

export function summarizeDurableObjectsUsage(invocationGroups = [], periodicGroups = []) {
  const summary = {
    httpRequests: 0,
    hibernationWakeups: 0,
    inboundWebSocketMessages: 0,
    outboundWebSocketMessages: 0,
    rawRequests: 0,
    billableRequests: 0
  };

  for (const group of invocationGroups || []) {
    const requests = toUsageNumber(group?.sum?.requests);
    summary.rawRequests += requests;
    if (isDurableObjectsHibernationInvocationType(group?.dimensions?.type)) {
      summary.hibernationWakeups += requests;
    } else {
      summary.httpRequests += requests;
    }
  }

  for (const group of periodicGroups || []) {
    summary.inboundWebSocketMessages += toUsageNumber(group?.sum?.inboundWebsocketMsgCount);
    summary.outboundWebSocketMessages += toUsageNumber(group?.sum?.outboundWebsocketMsgCount);
  }

  summary.billableRequests = estimateDurableObjectsBillableRequests(summary);
  return summary;
}

async function fetchCloudflareUsage(token, accountId, range) {
  const query = `query CloudflareUsage($accountTag: string!, $start: Date, $end: Date, $startTime: Time!, $endTime: Time!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        d1AnalyticsAdaptiveGroups(
          limit: 10000
          filter: { date_geq: $start, date_leq: $end }
        ) {
          sum { rowsRead rowsWritten }
          dimensions { databaseId }
        }
        workersInvocationsAdaptive(
          limit: 10000
          filter: { datetime_geq: $startTime, datetime_leq: $endTime }
        ) {
          sum { requests }
        }
        durableObjectsInvocationsAdaptiveGroups(
          limit: 10000
          filter: { date_geq: $start, date_leq: $end }
        ) {
          sum { requests }
          dimensions { type }
        }
        durableObjectsPeriodicGroups(
          limit: 10000
          filter: { date_geq: $start, date_leq: $end }
        ) {
          sum { duration inboundWebsocketMsgCount outboundWebsocketMsgCount }
        }
      }
    }
  }`;
  const data = await cloudflareGraphql(query, {
    accountTag: accountId,
    start: range.start,
    end: range.end,
    startTime: range.startTime,
    endTime: range.endTime
  }, token);
  const account = data.viewer?.accounts?.[0] || {};
  const groups = account.d1AnalyticsAdaptiveGroups || [];
  const usage = groups.reduce((total, group) => {
    total.rowsRead += Number(group.sum?.rowsRead || 0);
    total.rowsWritten += Number(group.sum?.rowsWritten || 0);
    return total;
  }, { rowsRead: 0, rowsWritten: 0 });
  const workersRequests = (account.workersInvocationsAdaptive || []).reduce((total, group) => {
    return total + Number(group.sum?.requests || 0);
  }, 0);
  const durableObjectsUsage = summarizeDurableObjectsUsage(
    account.durableObjectsInvocationsAdaptiveGroups || [],
    account.durableObjectsPeriodicGroups || []
  );
  const durableObjectsDuration = (account.durableObjectsPeriodicGroups || []).reduce((total, group) => {
    return total + Number(group.sum?.duration || 0);
  }, 0);
  return {
    rowsRead: usage.rowsRead,
    rowsWritten: usage.rowsWritten,
    workersRequests,
    durableObjectsRequests: durableObjectsUsage.billableRequests,
    durableObjectsHttpRequests: durableObjectsUsage.httpRequests,
    durableObjectsHibernationWakeups: durableObjectsUsage.hibernationWakeups,
    durableObjectsInboundWebSocketMessages: durableObjectsUsage.inboundWebSocketMessages,
    durableObjectsOutboundWebSocketMessages: durableObjectsUsage.outboundWebSocketMessages,
    durableObjectsRawRequests: durableObjectsUsage.rawRequests,
    durableObjectsRequestsEstimated: true,
    durableObjectsRequestBillingRatio: DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO,
    durableObjectsDuration,
    databaseCount: groups.length
  };
}

async function getD1DailyUsage(token, accountId) {
  if (!token) throw new Error('cloudflareTokenRequired');
  if (!accountId) throw new Error('cloudflareAccountIdRequired');

  const todayRange = getUtcTodayRange();
  const yesterdayRange = getUtcYesterdayRange();

  const [todayUsage, yesterdayUsage] = await Promise.all([
    fetchCloudflareUsage(token, accountId, todayRange),
    fetchCloudflareUsage(token, accountId, yesterdayRange)
  ]);

  const yesterday = {
    rowsRead: yesterdayUsage.rowsRead,
    rowsWritten: yesterdayUsage.rowsWritten,
    workersRequests: yesterdayUsage.workersRequests,
    durableObjectsRequests: yesterdayUsage.durableObjectsRequests,
    durableObjectsHttpRequests: yesterdayUsage.durableObjectsHttpRequests,
    durableObjectsHibernationWakeups: yesterdayUsage.durableObjectsHibernationWakeups,
    durableObjectsInboundWebSocketMessages: yesterdayUsage.durableObjectsInboundWebSocketMessages,
    durableObjectsOutboundWebSocketMessages: yesterdayUsage.durableObjectsOutboundWebSocketMessages,
    durableObjectsRawRequests: yesterdayUsage.durableObjectsRawRequests,
    durableObjectsRequestsEstimated: yesterdayUsage.durableObjectsRequestsEstimated,
    durableObjectsRequestBillingRatio: yesterdayUsage.durableObjectsRequestBillingRatio,
    durableObjectsDuration: yesterdayUsage.durableObjectsDuration
  };

  return {
    today: {
      rowsRead: todayUsage.rowsRead,
      rowsWritten: todayUsage.rowsWritten,
      workersRequests: todayUsage.workersRequests,
      durableObjectsRequests: todayUsage.durableObjectsRequests,
      durableObjectsHttpRequests: todayUsage.durableObjectsHttpRequests,
      durableObjectsHibernationWakeups: todayUsage.durableObjectsHibernationWakeups,
      durableObjectsInboundWebSocketMessages: todayUsage.durableObjectsInboundWebSocketMessages,
      durableObjectsOutboundWebSocketMessages: todayUsage.durableObjectsOutboundWebSocketMessages,
      durableObjectsRawRequests: todayUsage.durableObjectsRawRequests,
      durableObjectsRequestsEstimated: todayUsage.durableObjectsRequestsEstimated,
      durableObjectsRequestBillingRatio: todayUsage.durableObjectsRequestBillingRatio,
      durableObjectsDuration: todayUsage.durableObjectsDuration
    },
    yesterday
  };
}

const LOGIN_RATE_LIMIT = 10;
const LOGIN_IP_RATE_LIMIT = 30;
const LOGIN_GLOBAL_RATE_LIMIT = 300;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;

function loginRateScopes(env, request, username) {
  return [
    { scope: authRateScope(env, 'login', request, username), limit: LOGIN_RATE_LIMIT },
    { scope: authRateScope(env, 'login-ip', request), limit: LOGIN_IP_RATE_LIMIT },
    { scope: 'login-global:all', limit: LOGIN_GLOBAL_RATE_LIMIT }
  ];
}

async function handleLoginAction({ request, env, sys, data }) {
  const { username, password } = data;

  if (!username || !password || typeof username !== 'string' || typeof password !== 'string' ||
      username.length > 128 || password.length > 256) {
    return createBadRequestResponse('missingCredentials');
  }
  // Reserve atomically across per-IP+account, per-IP and global scopes
  // BEFORE Turnstile/PBKDF2 (#5); success clears, failure keeps the count.
  const scopes = loginRateScopes(env, request, username);
  const rate = await reserveAuthAttempts(env.DB, scopes, LOGIN_RATE_WINDOW_MS);
  if (!rate.allowed) return tooManyRequestsResponse(rate.retryAfterSeconds);
  const clearScopes = async () => {
    for (const { scope } of scopes) await clearAuthFailures(env.DB, scope);
  };

  if (!sys?.password) {
    // Bootstrap is setup_admin, never API_SECRET-as-password (#4).
    return createErrorResponse(new AppError('setupRequired', 403), false);
  }

  const turnstileEnabled = sys && (sys.turnstile_enabled === 'true' || sys.turnstile_enabled === true);
  const turnstileLoginEnabled = sys && (sys.turnstile_login_enabled === 'true' || sys.turnstile_login_enabled === true);
  const turnstileSecretKey = sys && sys.turnstile_secret_key || '';

  const appPasswordBypassesTurnstile = await verifyAppPasswordAccess(request, sys);

  if ((turnstileEnabled || turnstileLoginEnabled) && !appPasswordBypassesTurnstile) {
    if (!turnstileSecretKey || !sys.turnstile_site_key) {
      // Enabled but unconfigured fails closed, with a distinct error so the
      // operator can tell misconfiguration from a failed challenge.
      return createErrorResponse(new AppError('turnstileNotConfigured', 403), false);
    }
    const turnstileToken = request.headers.get('X-Turnstile-Token');
    const isTurnstileVerified = await verifyTurnstileToken(turnstileToken, turnstileSecretKey);

    if (!isTurnstileVerified) {
      return createErrorResponse(new AppError('verificationFailed', 403));
    }
  }

  const credentialResult = await validateCredentials(username, password, env, sys);

  if (!credentialResult.valid) {
    return createUnauthorizedResponse('invalidCredentials');
  }
  await clearScopes();

  if (credentialResult.needsPasswordUpgrade) {
    try {
      const upgradedPasswordHash = await hashPassword(password);
      await saveSiteOptions(env.DB, { password: upgradedPasswordHash }, { env });
      if (sys) {
        sys.password = upgradedPasswordHash;
      }
    } catch (e) {
      console.error('Password hash upgrade failed:', e);
    }
  }

  try {
    const token = await generateToken(env, sys);
    return createSuccessResponseWithCookies({
      success: true,
      token: token,
      message: 'loginSuccessful'
    }, [
      buildAuthCookie(request, token),
      buildUaCookie(request, sys?.ua)
    ]);
  } catch (e) {
    return createErrorResponse(e);
  }
}

// One-time bootstrap (#4): only while no admin password exists, the
// API_SECRET acts as a setup proof (not a session credential) to set the
// real username/password. Rate-limited like login; afterwards this action
// is permanently closed until the password is wiped in D1 by the operator.
async function handleSetupAdminAction({ request, env, sys, data }) {
  if (sys?.password) return createBadRequestResponse('setupAlreadyCompleted');
  const { username, password, setup_token: setupToken } = data || {};
  if (typeof username !== 'string' || !/^[A-Za-z0-9._@-]{1,64}$/.test(username.trim()) ||
      typeof password !== 'string' || password.length < 8 || password.length > 256 ||
      typeof setupToken !== 'string' || setupToken.length > 512) {
    return createBadRequestResponse('invalidSetup');
  }
  const scopes = loginRateScopes(env, request, username);
  const rate = await reserveAuthAttempts(env.DB, scopes, LOGIN_RATE_WINDOW_MS);
  if (!rate.allowed) return tooManyRequestsResponse(rate.retryAfterSeconds);
  if (!env.API_SECRET || !constantTimeEqual(setupToken, env.API_SECRET)) {
    return createUnauthorizedResponse('invalidSetupToken');
  }
  const passwordHash = await hashPassword(password);
  await saveSiteOptions(env.DB, { username: username.trim(), password: passwordHash }, { env });
  if (sys) { sys.username = username.trim(); sys.password = passwordHash; }
  for (const { scope } of scopes) await clearAuthFailures(env.DB, scope);
  const token = await generateToken(env, sys);
  return createSuccessResponseWithCookies({
    success: true, token, message: 'setupSuccessful'
  }, [buildAuthCookie(request, token), buildUaCookie(request, sys?.ua)]);
}

// Re-authentication for sensitive settings changes (#6): a stolen session
// alone cannot rotate credentials, theme, webhooks, custom code or CSP.
async function requireCurrentPassword({ request, env, sys, data }) {
  if (!sys?.password) return null;
  const current = data?.current_password ?? data?.settings?.current_password;
  if (typeof current !== 'string' || !current || current.length > 256) {
    return createErrorResponse(new AppError('currentPasswordRequired', 403), false);
  }
  const scope = authRateScope(env, 'reauth', request, sys.username || 'admin');
  const rate = await reserveAuthAttempts(env.DB, [{ scope, limit: 10 }], LOGIN_RATE_WINDOW_MS);
  if (!rate.allowed) return tooManyRequestsResponse(rate.retryAfterSeconds);
  const username = sys.username || env.API_USER_NAME || 'admin';
  const valid = (await validateCredentials(username, current, env, sys)).valid;
  if (!valid) return createErrorResponse(new AppError('currentPasswordInvalid', 403), false);
  await clearAuthFailures(env.DB, scope);
  return null;
}

async function bumpTokenVersion(env, sys) {
  const next = String((Number(sys?.token_version) || 1) + 1);
  await saveSiteOptions(env.DB, { token_version: next }, { env });
  if (sys) sys.token_version = next;
  return next;
}

async function handleLogoutAction({ request, env, sys }) {
  // Revoke server-side too: bumping token_version invalidates every issued
  // JWT (single-admin panel), not just this browser's cookie.
  try {
    if (env?.DB && await checkAuth(request, env, sys)) await bumpTokenVersion(env, sys);
  } catch (e) { console.error('logout revoke failed:', e?.message || e); }
  return createSuccessResponseWithCookies({
    success: true
  }, [
    buildClearAuthCookie(request),
    buildClearUaCookie(request),
    buildClearThemePreviewAuthCookie(request)
  ]);
}

async function handleRevokeSessionsAction({ request, env, sys }) {
  await bumpTokenVersion(env, sys);
  const token = await generateToken(env, sys);
  return createSuccessResponseWithCookies({ success: true, token }, [
    buildAuthCookie(request, token),
    buildUaCookie(request, sys?.ua)
  ]);
}

async function handleGetAgentSecretAction({ env, sys, data }) {
  const id = String(data?.id || '').trim();
  if (id === 'auto-discovery') {
    return createSuccessResponse({ success: true, id, agent_secret: autoDiscoveryAgentSecret(env), legacy_agent_secret_enabled: sys?.legacy_agent_secret_enabled !== 'false' });
  }
  if (!isValidUUID(id)) return createBadRequestResponse('invalidServerId');
  const server = await env.DB.prepare('SELECT id FROM servers WHERE id = ?').bind(id).first();
  if (!server) return createBadRequestResponse('serverNotFound');
  // Per-server derived secret: leaking one agent's secret no longer exposes
  // the global API_SECRET or other agents. Legacy global secret still works
  // for existing agents until they are reinstalled with this value.
  return createSuccessResponse({ success: true, id, agent_secret: perServerAgentSecret(env, id), legacy_agent_secret_enabled: sys?.legacy_agent_secret_enabled !== 'false' });
}

function handleClearThemePreviewAuthAction({ request }) {
  return createSuccessResponseWithCookies({
    success: true
  }, [
    buildClearThemePreviewAuthCookie(request)
  ]);
}

const PUBLIC_ADMIN_ACTION_HANDLERS = {
  login: handleLoginAction,
  setup_admin: handleSetupAdminAction,
  passkey_login_options: handlePasskeyAction,
  passkey_login_verify: handlePasskeyAction,
  logout: handleLogoutAction,
  clear_theme_preview_auth: handleClearThemePreviewAuthAction
};

export const SECRET_SETTING_FIELDS = ['tg_bot_token', 'turnstile_secret_key',
  'cloudflare_token', 'notification_webhook_url', 'notification_webhook_headers',
  'notification_webhook_body', 'app_password'];
export const SECRET_MASK = '__cfsm_secret_configured__';

export function sanitizeAdminSettings(fullSettings = {}) {
  const { jwt_secret, password, token_version, ...safeSettings } = fullSettings || {};
  const configured = {};
  for (const field of SECRET_SETTING_FIELDS) {
    configured[`${field}_configured`] = Boolean(String(safeSettings[field] || '').trim());
    if (configured[`${field}_configured`]) safeSettings[field] = SECRET_MASK;
    else if (field in safeSettings) safeSettings[field] = '';
  }
  return {
    ...safeSettings,
    ...configured,
    password_configured: Boolean(String(password || '').trim())
  };
}

async function handleGetSettingsAction({ env, sys, loadFullSettings }) {
  const fullSettings = loadFullSettings ? await loadFullSettings() : sys;
  // api_secret is never returned (v81 #2/#17); install commands use the
  // per-server secret from get_agent_secret instead.
  return createSuccessResponse({
    success: true,
    settings: sanitizeAdminSettings(fullSettings),
    api_secret_configured: Boolean(env.API_SECRET),
    setup_required: !fullSettings?.password,
    turnstile_login_ready: Boolean(fullSettings?.turnstile_site_key && fullSettings?.turnstile_secret_key)
  });
}

async function handleStartThemePreviewAction({ request, data }) {
  const normalizedThemeUrl = normalizeThemeUrl(data.theme_url);
  if (!normalizedThemeUrl) {
    return createBadRequestResponse('invalidThemeUrl');
  }
  if (!await validateThemeUrlAvailable(normalizedThemeUrl)) {
    return createBadRequestResponse('invalidThemeUrl');
  }

  const token = extractBearerToken(request);
  if (!token) {
    return simpleAuthResponse();
  }

  return createSuccessResponse({
    success: true,
    preview_url: buildThemePreviewUrl(request, normalizedThemeUrl)
  }, {
    'Set-Cookie': buildThemePreviewAuthCookie(request, token)
  });
}

async function handleSaveThemeOptionsAction({ env, sys, data }) {
  const themeOptions = data.theme_options ?? data.settings?.theme_options;
  if (!isValidThemeOptions(themeOptions)) {
    return createBadRequestResponse('invalidThemeOptionsFormat');
  }

  await saveThemeOptions(env.DB, themeOptions);
  if (sys) {
    sys.theme_options = themeOptions;
  }

  return createSuccessResponse({
    success: true,
    theme_options: themeOptions,
    message: 'updateSuccess'
  });
}

async function handleListAction({ env, data }) {
  // 管理后台「刷新缓存」会带 refresh: true，跳过本 isolate 的 120 秒列表缓存直接读 D1
  if (data?.refresh === true) {
    clearServersListCache();
  }

  const servers = await getAllServers(env.DB);
  const latestMetricsMap = await getLatestMetricsForAllServers(env.DB);

  const now = Date.now();
  const ONLINE_THRESHOLD = 300000;
  const stats = {
    total: servers.length,
    online: 0,
    offline: 0,
    total_cpu: 0,
    total_net_in: 0,
    total_net_out: 0,
    avg_cpu: 0
  };

  const serversWithStatus = servers.map(server => {
    const latestMetrics = latestMetricsMap.get(server.id);
    const item = { ...server, region_override: server.region || '' };
    let isOnline = false;

    if (latestMetrics) {
      isOnline = (now - latestMetrics.timestamp) < ONLINE_THRESHOLD;
      mergeMetricsIntoServer(item, latestMetrics);
    } else {
      item.last_updated = 0;
      item.is_online = false;
      item.cpu_cores = 0;
      item.cpu_info = '';
      item.arch = '';
      item.os = '';
      item.agent_version = '';
      item.ip_v4 = '0';
      item.ip_v6 = '0';
      item.boot_time = '';
    }

    item.is_online = isOnline;
    if (!item.region) item.region = server.region || '';
    delete item.bandwidth;

    if (isOnline) {
      stats.online++;
      stats.total_cpu += parseFloat(item.cpu) || 0;
      stats.total_net_in += parseFloat(item.net_in_speed) || 0;
      stats.total_net_out += parseFloat(item.net_out_speed) || 0;
    } else {
      stats.offline++;
    }

    return item;
  });

  if (stats.online > 0) {
    stats.avg_cpu = (stats.total_cpu / stats.online).toFixed(2);
  }

  return createSuccessResponse({
    success: true,
    servers: serversWithStatus,
    stats
  });
}

async function handleD1UsageAction({ data, sys }) {
  const rawToken = data.cloudflare_token;
  const cloudflareToken = (rawToken && rawToken !== SECRET_MASK) ? rawToken : (sys?.cloudflare_token || '');
  const cloudflareAccountId = data.cloudflare_account_id || (sys?.cloudflare_account_id || '');
  if (String(cloudflareToken).length > 512 || !/^[A-Za-z0-9_-]{0,64}$/.test(String(cloudflareAccountId))) {
    return createBadRequestResponse('invalidCloudflareCredentials');
  }

  try {
    const usage = await getD1DailyUsage(String(cloudflareToken || '').trim(), String(cloudflareAccountId || '').trim());
    return createSuccessResponse({
      success: true,
      usage,
      message: 'd1UsageQueried'
    });
  } catch (e) {
    return createBadRequestResponse(e.message);
  }
}

async function handleSendTestNotificationAction({ data, sys }) {
  if (data.tg_bot_token === SECRET_MASK) data = { ...data, tg_bot_token: sys?.tg_bot_token || '' };
  if (data.notification_webhook_headers === SECRET_MASK) {
    data = { ...data, notification_webhook_headers: sys?.notification_webhook_headers || '' };
  }
  if (data.notification_webhook_url === SECRET_MASK) {
    data = { ...data, notification_webhook_url: sys?.notification_webhook_url || '' };
  }
  if (data.notification_webhook_body === SECRET_MASK) {
    data = { ...data, notification_webhook_body: sys?.notification_webhook_body || '' };
  }
  if (data.tg_bot_token === SECRET_MASK) data = { ...data, tg_bot_token: sys?.tg_bot_token || '' };
  const {
    tg_bot_token,
    tg_chat_id,
    notification_webhook_enabled,
    notification_webhook_url,
    notification_webhook_method,
    notification_webhook_format,
    notification_webhook_headers,
    notification_webhook_body,
    notification_template,
    notification_timezone,
    notification_language,
    expire_notification_time
  } = data;
  const webhookEnabled = normalizeBooleanSetting(notification_webhook_enabled) === 'true';
  if (webhookEnabled) {
    if (!notification_webhook_url || String(notification_webhook_url).trim().length === 0) {
      return createBadRequestResponse('notificationWebhookUrlRequired');
    }
  } else if (isSmtpNotificationTarget(tg_bot_token)) {
    // SMTP 邮件渠道（smtp:// 前缀）视为有效的内置通知目标
  } else if (!tg_bot_token || tg_bot_token.trim().length === 0) {
    return createBadRequestResponse('tgBotTokenRequired');
  }
  try {
    const notificationLanguage = normalizeNotificationLanguage(notification_language);
    const messages = getNotificationMessages({ notification_language: notificationLanguage });
    const result = await sendNotification({
      tg_bot_token,
      tg_chat_id: tg_chat_id || '',
      notification_webhook_enabled: normalizeBooleanSetting(notification_webhook_enabled),
      notification_webhook_url: notification_webhook_url || '',
      notification_webhook_method: normalizeNotificationWebhookMethod(notification_webhook_method),
      notification_webhook_format: normalizeNotificationWebhookFormat(notification_webhook_format),
      notification_webhook_headers: normalizeNotificationWebhookHeaders(notification_webhook_headers),
      notification_webhook_body: normalizeNotificationWebhookBody(notification_webhook_body),
      notification_template: normalizeNotificationTemplate(notification_template),
      notification_timezone: normalizeNotificationTimezone(notification_timezone),
      notification_language: notificationLanguage,
      expire_notification_time: normalizeExpireNotificationTime(expire_notification_time)
    }, messages.testMessage, {
      event: messages.events.test,
      emoji: '✅',
      clients: ['CF Server Monitor'],
      count: 1,
      message: messages.testMessage
    });
    if(result) {
      console.warn('Test notification failed:', result);
      // 附带具体失败原因，前端 i18n 未命中时会原样展示（不含密码等敏感信息）
      return createBadRequestResponse(`testNotificationFailed: ${sanitizeErrorMessage(result)}`);
    }
    return createSuccessResponse({ success: true, message: 'testNotificationSent' });
  } catch (e) {
    return createBadRequestResponse(`testNotificationFailed: ${sanitizeErrorMessage(e?.message || e)}`);
  }
}

const AUTHENTICATED_ADMIN_ACTION_HANDLERS = {
  passkey_list: handlePasskeyAction,
  passkey_register_options: handlePasskeyAction,
  passkey_register_verify: handlePasskeyAction,
  passkey_delete: handlePasskeyAction,
  get_settings: handleGetSettingsAction,
  get_agent_secret: handleGetAgentSecretAction,
  revoke_sessions: handleRevokeSessionsAction,
  start_theme_preview: handleStartThemePreviewAction,
  save_theme_options: handleSaveThemeOptionsAction,
  list: handleListAction,
  d1_usage: handleD1UsageAction,
  send_test_notification: handleSendTestNotificationAction
};

// 服务器导出字段白名单（v81 residual）：只导出可迁移的配置字段。内部状态
// （traffic_alert_state/history_partition_id/timestamp）与未来新增的任何列
// （含可能的密钥列）默认不进备份文件，新增可迁移字段必须显式加入此表。
export const EXPORTABLE_SERVER_FIELDS = [
  'id', 'name', 'server_group', 'region', 'tags', 'note', 'price',
  'billing_cycle', 'auto_renewal', 'currency', 'expire_date', 'traffic_limit',
  'traffic_calc_type', 'traffic_alert_percent', 'interface', 'reset_day',
  'collect_interval', 'report_interval', 'wss_report_interval',
  'connection_mode', 'ping_mode', 'auto_update', 'custom_ct', 'custom_cu',
  'custom_cm', 'custom_bd', 'node_1', 'node_2', 'node_3', 'node_4',
  'rx_correction', 'tx_correction', 'offline_notify_disabled', 'is_hidden',
  'sort_order'
];

export function pickExportableServer(server = {}) {
  const picked = {};
  for (const field of EXPORTABLE_SERVER_FIELDS) {
    if (server[field] !== undefined) picked[field] = server[field];
  }
  return picked;
}

// 导出时只取与部署无关的站点/外观字段，避免把凭据和环境绑定配置写进备份文件。
function pickExportableSettings(siteSettings = {}, appearanceSettings = {}) {
  const site = {};
  for (const field of IMPORTABLE_SITE_FIELDS) {
    if (siteSettings[field] !== undefined) site[field] = siteSettings[field];
  }
  const appearance = {};
  for (const field of IMPORTABLE_APPEARANCE_FIELDS) {
    if (appearanceSettings[field] !== undefined) appearance[field] = appearanceSettings[field];
  }
  return { site, appearance };
}

function pickImportableFields(source, allowedFields) {
  const picked = {};
  const ignoredFields = [];
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { picked, ignoredFields };
  }
  for (const [field, value] of Object.entries(source)) {
    if (allowedFields.includes(field)) picked[field] = value;
    else ignoredFields.push(field);
  }
  return { picked, ignoredFields };
}

// 导入设置时只写白名单字段，并按现有保存流程做归一化，避免旧备份把新站点的凭据、
// Turnstile、UA、告警规则等环境相关配置一起覆盖掉。
async function applyImportedSettings({ env, sys, settings }) {
  const siteSource = settings && typeof settings === 'object' ? settings.site : null;
  const appearanceSource = settings && typeof settings === 'object' ? settings.appearance : null;
  const site = pickImportableFields(siteSource, IMPORTABLE_SITE_FIELDS);
  const appearance = pickImportableFields(appearanceSource, IMPORTABLE_APPEARANCE_FIELDS);

  // 主题配置必须是对象，否则整份外观设置会写坏，直接丢弃该字段。
  if (appearance.picked.theme_options !== undefined && !isValidThemeOptions(appearance.picked.theme_options)) {
    delete appearance.picked.theme_options;
    appearance.ignoredFields.push('theme_options');
  }

  // 主题地址必须是合法的 GitHub tree 地址，非法值直接丢弃，避免写进库里再被前端忽略。
  if ('theme_url' in site.picked) {
    const normalizedThemeUrl = normalizeThemeUrl(site.picked.theme_url);
    if (normalizedThemeUrl === null) {
      delete site.picked.theme_url;
      site.ignoredFields.push('theme_url');
    } else {
      site.picked.theme_url = normalizedThemeUrl;
    }
  }

  for (const field of SECRET_SETTING_FIELDS) {
    if (site.picked[field] === SECRET_MASK) { delete site.picked[field]; site.ignoredFields.push(field); }
  }
  if (site.picked.app_password) {
    const check = validateAppPassword(site.picked.app_password);
    if (check.valid && check.value) site.picked.app_password = await hashAppPassword(check.value);
    else if (!String(site.picked.app_password).startsWith('sha256$')) {
      delete site.picked.app_password; site.ignoredFields.push('app_password');
    }
  }
  const siteFields = Object.keys(site.picked);
  const appearanceFields = Object.keys(appearance.picked);
  const ignoredFields = [...new Set([...site.ignoredFields, ...appearance.ignoredFields])];

  if (siteFields.length === 0 && appearanceFields.length === 0) {
    return { imported: false, site: 0, appearance: 0, ignoredFields };
  }

  if (siteFields.length > 0) {
    await saveSiteOptions(env.DB, site.picked, { env });
  }
  if (appearanceFields.length > 0) {
    await saveAppearanceOptions(env.DB, appearance.picked);
  }
  if (sys) {
    Object.assign(sys, appearance.picked, site.picked);
  }

  return {
    imported: true,
    site: siteFields.length,
    appearance: appearanceFields.length,
    ignoredFields
  };
}

const ADMIN_MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_SERVERS = 900;

export async function handleAdminAPI(request, env, sys, loadFullSettings = null, ctx = null) {
  try {
    let data;
    try {
      data = await readJsonLimited(request, ADMIN_MAX_BODY_BYTES);
    } catch (e) {
      if (e instanceof BodyTooLargeError) return createPayloadTooLargeResponse();
      return createBadRequestResponse('invalidJson');
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        typeof data.action !== 'string' || data.action.length > 64) {
      return createBadRequestResponse('invalidAction');
    }

    // Origin check on every admin write (#6/#25): cookie sessions must not
    // be drivable cross-site; Bearer/native clients without Origin pass.
    if (!isAdminWriteOriginAllowed(request, getCorsAllowedOrigins(env))) {
      return createErrorResponse(new AppError('originNotAllowed', 403), false);
    }
    // Expensive authenticated actions are capped per IP (#14).
    const EXPENSIVE_ACTION_LIMITS = {
      d1_usage: 30, send_test_notification: 20, export_servers: 30,
      import_servers: 10, get_agent_secret: 120, start_theme_preview: 30
    };
    if (EXPENSIVE_ACTION_LIMITS[data.action]) {
      const rl = memoryRateLimit(
        `admin:${data.action}:${clientIp(request)}`,
        EXPENSIVE_ACTION_LIMITS[data.action], 60 * 60000);
      if (!rl.allowed) return tooManyRequestsResponse(rl.retryAfterSeconds);
    }

    const publicActionHandler = PUBLIC_ADMIN_ACTION_HANDLERS[data.action];
    if (publicActionHandler) {
      return publicActionHandler({ request, env, sys, data, loadFullSettings, ctx });
    }

    if (!await checkAuth(request, env, sys)) {
      return simpleAuthResponse();
    }

    const authenticatedActionHandler = AUTHENTICATED_ADMIN_ACTION_HANDLERS[data.action];
    if (authenticatedActionHandler) {
      return authenticatedActionHandler({ request, env, sys, data, loadFullSettings, ctx });
    }

    if (data.action === 'save_settings') {
      const settings = (data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings))
        ? { ...data.settings } : {};
      // Secrets are redacted in get_settings; the mask means "keep existing".
      for (const field of SECRET_SETTING_FIELDS) {
        if (settings[field] === SECRET_MASK) delete settings[field];
      }
      // Never let a client write signing/revocation internals.
      delete settings.jwt_secret;
      delete settings.token_version;
      delete settings.theme_sri;
      // Sensitive-change re-auth (#6): only fields whose value actually
      // changes count, so a full-form save with masked secrets stays
      // frictionless while credential/theme/webhook/custom-code/CSP
      // changes require the current password.
      {
        const current = loadFullSettings ? await loadFullSettings() : (sys || {});
        const boolEq = (a, b) => normalizeBooleanSetting(a) === normalizeBooleanSetting(b);
        const strChanged = field =>
          settings[field] !== undefined && String(settings[field] ?? '') !== String(current[field] ?? '');
        const nestedAppearance = (settings.appearance_options &&
          typeof settings.appearance_options === 'object') ? settings.appearance_options : {};
        const sensitive =
          (settings.password !== undefined && settings.password !== '') ||
          strChanged('username') || strChanged('theme_url') ||
          strChanged('tg_bot_token') || strChanged('tg_chat_id') ||
          strChanged('cloudflare_token') || strChanged('turnstile_site_key') ||
          strChanged('turnstile_secret_key') ||
          strChanged('notification_webhook_url') ||
          strChanged('notification_webhook_headers') ||
          strChanged('notification_webhook_body') ||
          strChanged('custom_head') || strChanged('custom_script') ||
          strChanged('csp_static') || strChanged('csp_api') ||
          strChanged('ua') || strChanged('notify_role') ||
          (settings.app_password !== undefined &&
            (settings.app_password !== '' || Boolean(current.app_password))) ||
          (settings.is_public !== undefined && !boolEq(settings.is_public, current.is_public)) ||
          (settings.turnstile_enabled !== undefined &&
            !boolEq(settings.turnstile_enabled, current.turnstile_enabled)) ||
          (settings.turnstile_login_enabled !== undefined &&
            !boolEq(settings.turnstile_login_enabled, current.turnstile_login_enabled)) ||
          (settings.legacy_agent_secret_enabled !== undefined &&
            !boolEq(settings.legacy_agent_secret_enabled, current.legacy_agent_secret_enabled ?? 'true')) ||
          (nestedAppearance.custom_head !== undefined &&
            String(nestedAppearance.custom_head) !== String(current.custom_head ?? '')) ||
          (nestedAppearance.custom_script !== undefined &&
            String(nestedAppearance.custom_script) !== String(current.custom_script ?? ''));
        if (sensitive) {
          const denied = await requireCurrentPassword({ request, env, sys, data });
          if (denied) return denied;
        }
      }
      if (settings.password !== undefined && settings.password !== '') {
        if (typeof settings.password !== 'string' || settings.password.length < 8 || settings.password.length > 256) {
          return createBadRequestResponse('invalidPassword');
        }
      }
      if (settings.username !== undefined &&
          (typeof settings.username !== 'string' || !/^[A-Za-z0-9._@-]{1,64}$/.test(settings.username.trim()))) {
        return createBadRequestResponse('invalidUsername');
      }
      const STRING_CAPS = { tg_bot_token: 2048, tg_chat_id: 128, turnstile_site_key: 512,
        turnstile_secret_key: 512, cloudflare_account_id: 64, cloudflare_token: 512,
        notification_webhook_url: 2048, custom_ct_name: 64, custom_cu_name: 64,
        custom_cm_name: 64, custom_bd_name: 64, node_1_name: 64, node_2_name: 64,
        node_3_name: 64, node_4_name: 64 };
      for (const [field, cap] of Object.entries(STRING_CAPS)) {
        if (settings[field] !== undefined &&
            (typeof settings[field] !== 'string' || settings[field].length > cap)) {
          return createBadRequestResponse(`invalidSetting:${field}`);
        }
      }
      if (settings.notification_webhook_url) {
        try {
          const u = new URL(settings.notification_webhook_url);
          if (!['https:', 'http:'].includes(u.protocol)) throw new Error('protocol');
        } catch (_) { return createBadRequestResponse('invalidWebhookUrl'); }
      }
      if (!String(sys?.password || '').trim() && !String(settings.password || '')) {
        return createBadRequestResponse('passwordRequired');
      }
      const normalizedThemeUrl = normalizeThemeUrl(settings.theme_url);
      if (normalizedThemeUrl === null) {
        return createBadRequestResponse('invalidThemeUrl');
      }
      let themeSri = undefined;
      if (settings.theme_url !== undefined) {
        if (!normalizedThemeUrl) {
          themeSri = '';
        } else {
          const changed = normalizedThemeUrl !== (sys?.theme_url || '');
          if (changed && !isPinnedThemeUrl(normalizedThemeUrl)) {
            return createBadRequestResponse('themeUrlNotPinned');
          }
          const fetched = await fetchThemeIndexSri(normalizedThemeUrl);
          if (!fetched.ok) return createBadRequestResponse('invalidThemeUrl');
          if (!changed && sys?.theme_sri && isPinnedThemeUrl(normalizedThemeUrl) && fetched.sri !== sys.theme_sri) {
            return createBadRequestResponse('themeSriMismatch');
          }
          themeSri = fetched.sri;
        }
      }

      // 如果 turnstile_enabled 或 turnstile_login_enabled 开启，验证 turnstile_site_key 和 turnstile_secret_key 都不为空
      if (settings.turnstile_enabled === 'true' || settings.turnstile_enabled === true || settings.turnstile_login_enabled === 'true' || settings.turnstile_login_enabled === true) {
        const effectiveSiteKey = settings.turnstile_site_key ?? sys?.turnstile_site_key;
        if (!effectiveSiteKey || String(effectiveSiteKey).trim().length === 0) {
          return createBadRequestResponse('turnstileSiteKeyRequired');
        }
        const effectiveTurnstileSecret = settings.turnstile_secret_key ?? sys?.turnstile_secret_key;
        if (!effectiveTurnstileSecret || String(effectiveTurnstileSecret).trim().length === 0) {
          return createBadRequestResponse('turnstileSecretKeyRequired');
        }
      }

      // 如果 tg_notify 或 expire_reminder 开启，验证 tg_bot_token 不为空
      const hasResourceAlertRulesInput = settings.resource_alert_rules !== undefined;
      const tgNotify = settings.tg_notify !== undefined
        ? normalizeTgNotify(settings.tg_notify)
        : normalizeTgNotify(sys?.tg_notify);
      const expireReminder = settings.expire_reminder !== undefined
        ? normalizeExpireReminder(settings.expire_reminder)
        : normalizeExpireReminder(sys?.expire_reminder);
      const currentResourceAlertRules = normalizeResourceAlertRules(sys?.resource_alert_rules);
      const normalizedResourceAlertRules = hasResourceAlertRulesInput
        ? normalizeResourceAlertRules(settings.resource_alert_rules)
        : currentResourceAlertRules;
      const resourceAlertEnabled = normalizedResourceAlertRules.length > 0;
      if (tgNotify !== '0' || expireReminder !== '0' || resourceAlertEnabled) {
        const webhookEnabled = settings.notification_webhook_enabled !== undefined
          ? normalizeBooleanSetting(settings.notification_webhook_enabled) === 'true'
          : normalizeBooleanSetting(sys?.notification_webhook_enabled) === 'true';
        const effectiveWebhookUrl = settings.notification_webhook_url !== undefined
          ? settings.notification_webhook_url
          : sys?.notification_webhook_url;
        const effectiveTgBotToken = settings.tg_bot_token !== undefined
          ? settings.tg_bot_token
          : sys?.tg_bot_token;
        if (webhookEnabled) {
          if (!effectiveWebhookUrl || String(effectiveWebhookUrl).trim().length === 0) {
            return createBadRequestResponse('notificationWebhookUrlRequired');
          }
        } else if (isSmtpNotificationTarget(effectiveTgBotToken)) {
          // SMTP 邮件渠道（smtp:// 前缀）视为有效的内置通知目标，允许通过告警门槛校验
        } else if (!effectiveTgBotToken || String(effectiveTgBotToken).trim().length === 0) {
          return createBadRequestResponse('tgBotTokenRequired');
        }
      }

      const pingNodes = normalizePingNodeFields(settings);
      if (!pingNodes.valid) {
        return createBadRequestResponse('invalidPingNodeFormat');
      }

      // UA 必须在任何写库动作之前校验：否则非法值会留下「外观已保存、站点设置未保存」的半成品状态。
      let normalizedUserAgent = '';
      if (settings.ua !== undefined) {
        const uaResult = validateUserAgent(settings.ua);
        if (!uaResult.valid) {
          return createBadRequestResponse('invalidUserAgent');
        }
        normalizedUserAgent = uaResult.value;
      }

      // App 口令同理：长度或字符不合法时直接拒绝，避免落库后被 normalize 静默清空。
      let normalizedAppPassword = '';
      if (settings.app_password !== undefined) {
        const appPasswordResult = validateAppPassword(settings.app_password);
        if (!appPasswordResult.valid) {
          return createBadRequestResponse('invalidAppPassword');
        }
        normalizedAppPassword = appPasswordResult.value
          ? await hashAppPassword(appPasswordResult.value) : '';
      }

      if (settings.appearance_options !== undefined && (
        settings.appearance_options === null ||
        typeof settings.appearance_options !== 'object' ||
        Array.isArray(settings.appearance_options)
      )) {
        return createBadRequestResponse('invalidThemeOptionsFormat');
      }

      const shouldSaveAppearanceOptions = hasAppearanceInput(settings);
      const appearanceOptions = {};

      if (shouldSaveAppearanceOptions) {
        const nestedAppearanceOptions = settings.appearance_options || {};
        for (const field of APPEARANCE_FIELDS) {
          const value = field === 'theme_options' ? nestedAppearanceOptions.theme_options : settings[field];
          if (value !== undefined) {
            // CSP 字段格式校验：只允许 https:// 开头的域名，逗号分隔
            if (field === 'csp_static' || field === 'csp_api') {
              appearanceOptions[field] = sanitizeCspDomains(value);
            } else if (field === 'display_mode') {
              appearanceOptions[field] = normalizeDisplayMode(value);
            } else if (field === 'preferred_theme') {
              appearanceOptions[field] = normalizePreferredTheme(value);
            } else if (field === 'default_language') {
              appearanceOptions[field] = normalizeDefaultLanguage(value);
            } else if (field === 'theme_options') {
              if (!isValidThemeOptions(value)) {
                return createBadRequestResponse('invalidThemeOptionsFormat');
              }
              appearanceOptions[field] = value;
            } else if (field === 'custom_bg' || field === 'custom_bg_mobile' || field === 'favicon') {
              if (value !== '' && !isSafeImageUrl(value)) {
                return createBadRequestResponse('invalidImageUrl');
              }
              appearanceOptions[field] = String(value || '');
            } else if (field === 'site_title') {
              appearanceOptions[field] = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100);
            } else if (field === 'custom_head' || field === 'custom_script') {
              if (typeof value !== 'string' || value.length > 20000) {
                return createBadRequestResponse('invalidCustomCode');
              }
              appearanceOptions[field] = value;
            } else {
              appearanceOptions[field] = value;
            }
          }
        }
        await saveAppearanceOptions(env.DB, appearanceOptions);
      }

      const siteOptions = {};
      for (const field of SITE_FIELDS) {
        if (field === 'jwt_secret' || field === 'token_version') continue;
        if (settings[field] !== undefined) {
          if (field === 'password') {
            if (settings[field] && settings[field].length > 0) {
              siteOptions[field] = await hashPassword(settings[field]);
            }
          } else if (PING_NODE_FIELDS.includes(field)) {
            siteOptions[field] = pingNodes.values[field];
          } else if (field === 'tg_notify') {
            siteOptions[field] = tgNotify;
          } else if (field === 'expire_reminder') {
            siteOptions[field] = expireReminder;
          } else if (field === 'long_history_points') {
            siteOptions[field] = normalizeLongHistoryPoints(settings[field]);
          } else if (field === 'frontend_ws_timeout_minutes') {
            siteOptions[field] = normalizeFrontendWsTimeoutMinutes(settings[field]);
          } else if (field === 'resource_alert_rules') {
            siteOptions[field] = normalizedResourceAlertRules;
          } else if (field === 'wss_report_enabled') {
            siteOptions[field] = preserveInvalidBooleanSetting(settings[field]);
          } else if (field === 'wss_report_hours') {
            siteOptions[field] = preserveInvalidWssReportHours(settings[field]);
          } else if (field === 'auto_discovery') {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else if (field === 'show_three_net_details') {
            siteOptions[field] = preserveInvalidBooleanSetting(settings[field]);
          } else if (field === 'notification_timezone') {
            siteOptions[field] = normalizeNotificationTimezone(settings[field]);
          } else if (field === 'notification_language') {
            siteOptions[field] = normalizeNotificationLanguage(settings[field]);
          } else if (field === 'expire_notification_time') {
            siteOptions[field] = normalizeExpireNotificationTime(settings[field]);
          } else if (field === 'notification_webhook_enabled') {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else if (field === 'notification_webhook_method') {
            siteOptions[field] = normalizeNotificationWebhookMethod(settings[field]);
          } else if (field === 'notification_webhook_format') {
            siteOptions[field] = normalizeNotificationWebhookFormat(settings[field]);
          } else if (field === 'notification_webhook_headers') {
            siteOptions[field] = normalizeNotificationWebhookHeaders(settings[field]);
          } else if (field === 'notification_webhook_body') {
            siteOptions[field] = normalizeNotificationWebhookBody(settings[field]);
          } else if (field === 'notification_template') {
            siteOptions[field] = normalizeNotificationTemplate(settings[field]);
          } else if (field === 'theme_url') {
            siteOptions[field] = normalizedThemeUrl;
          } else if (field === 'ua') {
            siteOptions[field] = normalizedUserAgent;
          } else if (field === 'app_password') {
            siteOptions[field] = normalizedAppPassword;
          } else if (['is_public','show_price','show_expire','show_tf','turnstile_enabled','turnstile_login_enabled'].includes(field)) {
            siteOptions[field] = normalizeBooleanSetting(settings[field]);
          } else {
            siteOptions[field] = settings[field];
          }
        }
      }
      if (themeSri !== undefined) siteOptions.theme_sri = themeSri;
      // Encryption-at-rest migration (#25): re-save still-plaintext stored
      // secrets through saveSiteOptions so they land encrypted.
      if (env.API_SECRET) {
        for (const field of ENCRYPTED_SETTING_FIELDS) {
          if (siteOptions[field] === undefined && sys?.[field]) {
            siteOptions[field] = sys[field];
          }
        }
      }
      const usernameChanged = settings.username !== undefined && settings.username.trim() !== (sys?.username || '');
      await saveSiteOptions(env.DB, siteOptions, { env });
      // 保存设置后非致命补列：确保 servers 表的告警相关列存在，避免启用月流量阈值后
      // 告警状态因缺列无法持久化而重复发送通知。设置已保存成功，补列失败不回滚、不报错。
      try {
        await addServerColumns(env.DB);
      } catch (e) {
        console.error('[settings-save] 保存设置后补列失败:', e);
      }
      const shouldCloseAgentWssReports = !isWssReportEnabled({ ...sys, ...siteOptions });
      // Keep existing states on rule edits so threshold increases can emit recovery notifications.
      // checkResourceAlerts prunes states for removed rules or servers on the next evaluation.
      if (hasResourceAlertRulesInput && !resourceAlertEnabled) {
        await clearResourceAlertState(env.DB);
      }
      Object.assign(sys, shouldSaveAppearanceOptions ? appearanceOptions : {}, siteOptions);
      const credentialsChanged = Boolean(siteOptions.password) || usernameChanged;
      if (shouldCloseAgentWssReports && (
        settings.wss_report_enabled !== undefined ||
        settings.wss_report_hours !== undefined
      )) {
        scheduleAgentReportModeChanged(env, ctx);
      }
      if (credentialsChanged) {
        await bumpTokenVersion(env, sys);
        const token = await generateToken(env, sys);
        return createSuccessResponseWithCookies(
          { success: true, message: 'updateSuccess', token },
          [buildAuthCookie(request, token), buildUaCookie(request, sys?.ua)]
        );
      }
      return createSuccessResponse({
        success: true,
        message: 'updateSuccess'
      });
    } 
    else if (data.action === 'add') {
      const name = data.name || 'New Server';
      if (!isValidName(name)) {
        return createBadRequestResponse('invalidServerName');
      }
      const networkInterfaces = normalizeNetworkInterfaceField(data.interface);
      if (!networkInterfaces.valid) {
        return createBadRequestResponse('invalidNetworkInterface');
      }
      
      const id = crypto.randomUUID();
      const group = String(data.server_group || 'Default').slice(0, 64);
      const region = normalizeServerRegion(data.region);

      try {
        // 分区号与 sort_order 在同一条 INSERT 内分配，避免并发建号算出同一个分区号。
        await insertServerWithPartition(env.DB, {
          id,
          name,
          group,
          region,
          iface: networkInterfaces.value
        });
      } catch (e) {
        return handleServerMutationError(env.DB, e, 'serverAddFailed');
      }
      
      clearServerCaches(id);
      
      return createSuccessResponse({ 
        success: true, 
        id: id,
        message: 'serverAdded'
      });
    } 
    else if (data.action === 'delete') {
      const { id } = data;
      if (!id || !isValidUUID(id)) {
        return createBadRequestResponse('invalidServerId');
      }
      
      await deleteServer(env.DB, id);
      clearServerCaches(id);
      await notifyServerDeleted(env, ctx, id);
      return createSuccessResponse({
        success: true,
        message: 'serverDeleted'
      });
    } 
    else if (data.action === 'save_order') {
      const { orders } = data;
      if (!orders || !Array.isArray(orders) || orders.length === 0 || orders.length > MAX_SERVERS ||
          new Set(orders).size !== orders.length) {
        return createBadRequestResponse('missingSortData');
      }
      
      for (let i = 0; i < orders.length; i++) {
        if (!isValidUUID(orders[i])) {
          return createBadRequestResponse('invalidSortId');
        }
      }

      await env.DB.batch(orders.map((id, i) =>
        env.DB.prepare('UPDATE servers SET sort_order = ? WHERE id = ?').bind(i, id)
      ));
      
      clearServersListCache();
      
      return createSuccessResponse({ 
        success: true, 
        message: 'sortOrderSaved'
      });
    }
    else if (data.action === 'edit') {
      const { id, name, server_group, region, tags, note, price, billing_cycle, auto_renewal, currency, expire_date, traffic_limit, traffic_calc_type, traffic_alert_percent, interface: networkInterfaceInput, reset_day, collect_interval, report_interval, wss_report_interval, connection_mode, ping_mode, auto_update, custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4, rx_correction, tx_correction, offline_notify_disabled, is_hidden } = data;
      if (!id || !isValidUUID(id)) {
        return createBadRequestResponse('invalidServerId');
      }
      const effectiveConnectionMode = isWssReportConfigured(sys) ? connection_mode : 'http';
      const agentConfigResult = validateAgentConfigInput({
        collect_interval,
        report_interval,
        wss_report_interval,
        reset_day,
        connection_mode: effectiveConnectionMode,
        ping_mode
      });
      if (!agentConfigResult.valid) {
        return createBadRequestResponse(agentConfigResult.error);
      }
      const normalizedAgentConfig = agentConfigResult.config;

      const pingNodes = normalizePingNodeFields({ custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4 });
      if (!pingNodes.valid) {
        return createBadRequestResponse('invalidPingNodeFormat');
      }
      const networkInterfaces = normalizeNetworkInterfaceField(networkInterfaceInput);
      if (!networkInterfaces.valid) {
        return createBadRequestResponse('invalidNetworkInterface');
      }
      const safeTags = String(tags || '')
        .split(',')
        .map(tag => tag.trim().replace(/[^\p{L}\p{N} ._\-]/gu, '').slice(0, 32))
        .filter(Boolean)
        .slice(0, 12)
        .join(',');
      const safeNote = String(note || '').trim().slice(0, 500);

      const toNullCorrection = (v) => {
        if (v === null || v === undefined || v === '') return null;
        return isValidTrafficCorrection(v) ? Number(v) : undefined;
      };
      const safeRx = toNullCorrection(rx_correction);
      const safeTx = toNullCorrection(tx_correction);
      if (safeRx === undefined || safeTx === undefined) {
        return createBadRequestResponse('invalidTrafficCorrection');
      }

      if (name !== undefined && !isValidName(name)) {
        return createBadRequestResponse('invalidServerName');
      }
      if (traffic_calc_type !== undefined &&
          !['total', 'ul', 'dl', 'max'].includes(String(traffic_calc_type))) {
        return createBadRequestResponse('invalidTrafficCalcType');
      }
      if (expire_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(expire_date))) {
        return createBadRequestResponse('invalidExpireDate');
      }
      const billingData = normalizeServerBillingData({
        price,
        billing_cycle,
        auto_renewal,
        currency,
        expire_date
      });

      try {
        await env.DB.prepare(`
          UPDATE servers
          SET name = ?, server_group = ?, region = ?, tags = ?, note = ?, price = ?, billing_cycle = ?, auto_renewal = ?, currency = ?, expire_date = ?, traffic_limit = ?, traffic_calc_type = ?, "interface" = ?, reset_day = ?, collect_interval = ?, report_interval = ?, wss_report_interval = ?, connection_mode = ?, ping_mode = ?, auto_update = ?, custom_ct = ?, custom_cu = ?, custom_cm = ?, custom_bd = ?, node_1 = ?, node_2 = ?, node_3 = ?, node_4 = ?, rx_correction = ?, tx_correction = ?, offline_notify_disabled = ?, is_hidden = ?, traffic_alert_percent = ?
          WHERE id = ?
        `).bind(
          String(name || '').trim().slice(0, 100),
          String(server_group || 'Default').slice(0, 64),
          normalizeServerRegion(region),
          safeTags,
          safeNote,
          billingData.price,
          billingData.billing_cycle,
          billingData.auto_renewal,
          billingData.currency,
          billingData.expire_date,
          normalizeTrafficLimitGb(traffic_limit) ? String(normalizeTrafficLimitGb(traffic_limit)) : '',
          traffic_calc_type || 'total',
          networkInterfaces.value,
          normalizedAgentConfig.reset_day,
          normalizedAgentConfig.collect_interval,
          normalizedAgentConfig.report_interval,
          normalizedAgentConfig.wss_report_interval,
          normalizedAgentConfig.connection_mode,
          normalizedAgentConfig.ping_mode,
          normalizeBooleanFlag(auto_update),
          pingNodes.values.custom_ct ?? null,
          pingNodes.values.custom_cu ?? null,
          pingNodes.values.custom_cm ?? null,
          pingNodes.values.custom_bd ?? null,
          pingNodes.values.node_1 ?? null,
          pingNodes.values.node_2 ?? null,
          pingNodes.values.node_3 ?? null,
          pingNodes.values.node_4 ?? null,
          safeRx,
          safeTx,
          normalizeBooleanFlag(offline_notify_disabled),
          normalizeBooleanFlag(is_hidden),
          normalizePctOrNull(traffic_alert_percent),
          id
        ).run();
      } catch (e) {
        return handleServerMutationError(env.DB, e, 'serverUpdateFailed');
      }
      
      clearServerCaches(id);
      scheduleAgentConfigChanged(env, ctx, id);
      
      return createSuccessResponse({ 
        success: true, 
        message: 'serverUpdated'
      });
    }
    else if (data.action === 'batch_delete') {
      const { ids } = data;
      if (!ids || !Array.isArray(ids) || ids.length === 0 || ids.length > MAX_SERVERS) {
        return createBadRequestResponse('selectServersToDelete');
      }
      
      for (const id of ids) {
        if (!isValidUUID(id)) {
          return createBadRequestResponse('invalidServerIdInList');
        }
      }
      
      for (const id of [...new Set(ids)]) {
        await deleteServer(env.DB, id);
        await notifyServerDeleted(env, ctx, id);
      }
      clearServerCaches();
      
      return createSuccessResponse({ 
        success: true, 
        message: 'batchDeleted'
      });
    }
    
    else if (data.action === 'export_servers') {
      try {
        // 顺序读取：settings 走缓存，真正的 D1 查询只有一次，没必要并发打同一连接。
        const servers = await env.DB.prepare('SELECT id, name, server_group, region, tags, note, price, billing_cycle, auto_renewal, currency, expire_date, traffic_limit, traffic_calc_type, traffic_alert_percent, "interface", reset_day, collect_interval, report_interval, wss_report_interval, connection_mode, ping_mode, auto_update, custom_ct, custom_cu, custom_cm, custom_bd, node_1, node_2, node_3, node_4, rx_correction, tx_correction, offline_notify_disabled, is_hidden, sort_order FROM servers ORDER BY sort_order ASC').all();
        const siteSettings = await loadSiteSettings(env.DB);
        const appearanceSettings = await loadAppearanceOptions(env.DB);
        return createSuccessResponse({
          success: true,
          servers: (servers.results || []).map(pickExportableServer),
          settings: pickExportableSettings(siteSettings, appearanceSettings),
          message: 'serversExported'
        });
      } catch (e) {
        console.error('[export_servers] 导出失败:', e);
        return createBadRequestResponse('serversExportFailed');
      }
    }
    else if (data.action === 'import_servers') {
      const { servers: importData, settings: importSettings } = data;
      if (Array.isArray(importData) && importData.length > MAX_SERVERS) {
        return createBadRequestResponse('tooManyServersToImport');
      }
      const hasServers = Array.isArray(importData) && importData.length > 0;
      const hasSettings = Boolean(importSettings) && typeof importSettings === 'object' && !Array.isArray(importSettings);
      // 允许只导入设置（服务器全部重复时也仍然写入设置）
      if (!hasServers && !hasSettings) {
        return createBadRequestResponse('noServersToImport');
      }

      // 导入前先补列：INSERT 显式写入 traffic_alert_percent，缺列会导致每条导入全部跳过
      // 且不自动补列，与单个新增/编辑的行为不一致。此处先确保列存在（非致命，失败仍继续导入）。
      // 只导入设置时完全不碰服务器表。
      if (hasServers) {
        try {
          await addServerColumns(env.DB);
        } catch (e) {
          console.error('[import_servers] 导入前补列失败:', e);
        }
      }

      const existingServers = hasServers
        ? await env.DB.prepare('SELECT id FROM servers').all()
        : { results: [] };
      const existingIds = new Set((existingServers.results || []).map(s => s.id));

      // Imported settings that change visibility/theme need re-auth (#6).
      {
        const siteIn = importSettings?.site;
        if (siteIn && typeof siteIn === 'object' && !Array.isArray(siteIn)) {
          const themeChanged = siteIn.theme_url !== undefined &&
            String(siteIn.theme_url || '') !== String(sys?.theme_url || '');
          const publicChanged = siteIn.is_public !== undefined &&
            normalizeBooleanSetting(siteIn.is_public) !== normalizeBooleanSetting(sys?.is_public);
          if (themeChanged || publicChanged) {
            const denied = await requireCurrentPassword({ request, env, sys, data });
            if (denied) return denied;
          }
        }
      }

      let imported = 0;
      let skipped = 0;
      const skippedIds = [];
      const importStatements = [];
      const importStatementIds = [];
      const clampInt = (v, min, max, fallback) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
      };

      for (const server of hasServers ? importData : []) {
        if (!server || typeof server !== 'object' || Array.isArray(server)) {
          skipped++;
          skippedIds.push('(invalid)');
          continue;
        }
        if (!server.id || !isValidUUID(server.id)) {
          skipped++;
          skippedIds.push(server.id || '(invalid)');
          continue;
        }
        if (existingIds.has(server.id)) {
          skipped++;
          skippedIds.push(server.id);
          continue;
        }
        existingIds.add(server.id);

        // Normalization (#25): imported rows go through the same validators
        // as the edit form instead of landing raw in the table.
        const billingData = normalizeServerBillingData(server);
        const networkInterfaces = normalizeNetworkInterfaceField(server.interface);
        const agentConfig = validateAgentConfigInput({
          collect_interval: Number(server.collect_interval ?? 0),
          report_interval: Number(server.report_interval ?? 60),
          wss_report_interval: server.wss_report_interval === undefined
            ? undefined : Number(server.wss_report_interval),
          reset_day: Number(server.reset_day ?? 1),
          connection_mode: normalizeConnectionMode(server.connection_mode) || 'auto',
          ping_mode: normalizePingMode(server.ping_mode) || 'tcp'
        });
        const pingNodes = normalizePingNodeFields({
          custom_ct: server.custom_ct, custom_cu: server.custom_cu,
          custom_cm: server.custom_cm, custom_bd: server.custom_bd,
          node_1: server.node_1, node_2: server.node_2,
          node_3: server.node_3, node_4: server.node_4
        });
        const correction = v => (v === null || v === undefined || v === '')
          ? null : (isValidTrafficCorrection(v) ? Number(v) : undefined);
        const rxCorrection = correction(server.rx_correction);
        const txCorrection = correction(server.tx_correction);
        if (!networkInterfaces.valid || !agentConfig.valid || !pingNodes.valid ||
            rxCorrection === undefined || txCorrection === undefined ||
            (server.expire_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(server.expire_date)))) {
          skipped++;
          skippedIds.push(server.id);
          continue;
        }
        const cfg = agentConfig.config;
        const safeTags = String(server.tags || '')
          .split(',')
          .map(tag => tag.trim().replace(/[^\p{L}\p{N} ._\-]/gu, '').slice(0, 32))
          .filter(Boolean).slice(0, 12).join(',');
        const ts = Number(server.timestamp);
        importStatements.push(env.DB.prepare(IMPORT_SERVER_SQL).bind(
          clampInt(server.history_partition_id, 0, MAX_SERVERS, 0),
          server.id,
          String(server.name || '').trim().slice(0, 100),
          String(server.server_group || 'Default').slice(0, 64),
          normalizeServerRegion(server.region),
          safeTags,
          String(server.note || '').trim().slice(0, 500),
          billingData.price,
          billingData.billing_cycle,
          billingData.auto_renewal,
          billingData.currency,
          billingData.expire_date,
          normalizeTrafficLimitGb(server.traffic_limit) ? String(normalizeTrafficLimitGb(server.traffic_limit)) : '',
          ['total','ul','dl','max'].includes(server.traffic_calc_type) ? server.traffic_calc_type : 'total',
          networkInterfaces.value,
          cfg.reset_day,
          cfg.collect_interval,
          cfg.report_interval,
          cfg.wss_report_interval,
          cfg.connection_mode,
          cfg.ping_mode,
          normalizeBooleanFlag(server.auto_update),
          pingNodes.values.custom_ct ?? null,
          pingNodes.values.custom_cu ?? null,
          pingNodes.values.custom_cm ?? null,
          pingNodes.values.custom_bd ?? null,
          pingNodes.values.node_1 ?? null,
          pingNodes.values.node_2 ?? null,
          pingNodes.values.node_3 ?? null,
          pingNodes.values.node_4 ?? null,
          rxCorrection,
          txCorrection,
          normalizeBooleanFlag(server.offline_notify_disabled),
          normalizeBooleanFlag(server.is_hidden),
          clampInt(server.sort_order, 0, MAX_SERVERS, 0),
          Number.isFinite(ts) && ts > 0 ? Math.min(ts, Date.now()) : Date.now(),
          normalizePctOrNull(server.traffic_alert_percent)
        ));
        importStatementIds.push(server.id);
      }

      // Transactional chunks (#25): each D1 batch commits or rolls back as
      // a unit; a failed chunk is reported skipped, never half-imported.
      for (let offset = 0; offset < importStatements.length; offset += 100) {
        const chunk = importStatements.slice(offset, offset + 100);
        const chunkIds = importStatementIds.slice(offset, offset + 100);
        try {
          const results = typeof env.DB.batch === 'function'
            ? await env.DB.batch(chunk)
            : await Promise.all(chunk.map(stmt => stmt.run()));
          results.forEach((result, i) => {
            if (result?.meta?.changes === 0) {
              skipped++;
              skippedIds.push(chunkIds[i]);
            } else {
              imported++;
            }
          });
        } catch (e) {
          console.error('[import_servers] 批次导入失败:', e);
          skipped += chunkIds.length;
          skippedIds.push(...chunkIds);
        }
      }

      if (hasServers) {
        clearServerCaches();
      }

      const settingsResult = await applyImportedSettings({ env, sys, settings: importSettings });
      // 上报开关/时段被覆盖后通知探针切换模式，与保存设置的行为保持一致。
      // 这里用原始输入判断，必须先确认 site 是对象：字符串用 in 会直接抛 TypeError。
      const importedSite = importSettings?.site;
      const reportModeChanged = Boolean(
        importedSite &&
        typeof importedSite === 'object' &&
        !Array.isArray(importedSite) &&
        ('wss_report_enabled' in importedSite || 'wss_report_hours' in importedSite)
      );
      if (settingsResult.imported && reportModeChanged) {
        scheduleAgentReportModeChanged(env, ctx);
      }

      let message = 'noServersImported';
      if (imported > 0) message = 'serversImported';
      else if (settingsResult.imported) message = 'settingsImported';

      return createSuccessResponse({
        success: true,
        imported,
        skipped,
        skippedIds,
        settings: settingsResult,
        message
      });
    }
    
    return createBadRequestResponse('unknownAction');
    
  } catch (e) {
    console.error('Admin API 错误:', e);
    return createErrorResponse(e);
  }
}
