import { checkAuth, verifyAppPasswordAccess, simpleAuthResponse } from '../middleware/auth.js';
import { getDashboardLatencyHistory, getLatestMetrics, getLatestMetricsForAllServers } from '../database/schema.js';
import { getAllServers, getServerDetail } from '../utils/cache.js';
import { mergeMetricsIntoServer, coerceNumericMetricFields } from '../utils/metrics.js';
import { normalizeLongHistoryPoints } from '../utils/settings.js';
import { createSuccessResponse, createBadRequestResponse, createNotFoundResponse } from '../utils/errors.js';
import {
  cacheLatestReportUpdate,
  getLatestReportSampleTimestamp,
  getWorkerLatestReportUpdates
} from '../utils/latestReportCache.js';
import { markFrontendRealtimeActive } from '../utils/realtimeBroadcastGate.js';
import {
  DASHBOARD_LATENCY_WINDOW_HOURS,
  DASHBOARD_LATENCY_WINDOW_POINTS,
  DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE
} from '../utils/config.js';

const PROBE_FIELDS = ['ct', 'cu', 'cm', 'bd', 'node_1', 'node_2', 'node_3', 'node_4'];

// REST 接口中，丢包值为 null 表示该探针没有可用样本；此时隐藏对应的延迟和丢包字段。
export function omitNullLossProbeFields(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const result = { ...item };
  for (const field of PROBE_FIELDS) {
    if (result[`loss_${field}`] === null) {
      delete result[`loss_${field}`];
      delete result[`ping_${field}`];
    }
  }
  return result;
}

function createEmptyLatencyWindow() {
  return { ping: [], loss: [] };
}

function toPublicIpReachability(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return normalized && normalized !== '0' && normalized !== 'false' ? '1' : '0';
}

function normalizePublicIpFields(item, ensureFields = true) {
  if (ensureFields || Object.prototype.hasOwnProperty.call(item, 'ip_v4')) {
    item.ip_v4 = toPublicIpReachability(item.ip_v4);
  }
  if (ensureFields || Object.prototype.hasOwnProperty.call(item, 'ip_v6')) {
    item.ip_v6 = toPublicIpReachability(item.ip_v6);
  }
  for (const field of ['data', 'payload', 'metrics']) {
    if (item[field] && typeof item[field] === 'object' && !Array.isArray(item[field])) {
      item[field] = normalizePublicIpFields({ ...item[field] }, false);
    }
  }
  return item;
}

// Public allowlist (v81 #16): anything not listed never leaves the API,
// including future/internal columns added to the servers table.
const PUBLIC_SERVER_FIELDS = ['id','name','server_group','region','tags','price',
  'billing_cycle','currency','expire_date','traffic_limit','traffic_calc_type',
  'reset_day','timestamp','last_updated','is_online','cpu','load_avg',
  'net_in_speed','net_out_speed','net_rx','net_tx','net_rx_monthly','net_tx_monthly',
  'processes','tcp_conn','udp_conn','ram_total','ram_used','swap_total','swap_used',
  'disk_total','disk_used','disk','cpu_cores','cpu_info','gpu_info','arch','os',
  'kernel_version','agent_version','ip_v4','ip_v6','boot_time','ping','loss',
  'ping_ct','ping_cu','ping_cm','ping_bd','ping_node_1','ping_node_2','ping_node_3','ping_node_4',
  'loss_ct','loss_cu','loss_cm','loss_bd','loss_node_1','loss_node_2','loss_node_3','loss_node_4'];
const PUBLIC_SAMPLE_FIELDS = new Set(PUBLIC_SERVER_FIELDS);

// Unified show_* projection (#11): REST list/detail, latest-report samples
// and history rows all pass through here so a hidden category cannot leak
// via whichever endpoint forgot to strip it.
export function projectShowFields(item, sys = {}, canViewPrivate = false) {
  if (!item || typeof item !== 'object' || canViewPrivate) return item;
  if (sys.show_price !== 'true') { delete item.price; delete item.currency; delete item.billing_cycle; }
  if (sys.show_expire !== 'true') delete item.expire_date;
  if (sys.show_tf !== 'true') {
    delete item.traffic_limit; delete item.traffic_calc_type; delete item.reset_day;
    delete item.net_rx_monthly; delete item.net_tx_monthly;
  }
  if (sys.show_three_net_details !== 'true') {
    for (const f of PROBE_FIELDS) { delete item[`ping_${f}`]; delete item[`loss_${f}`]; }
    delete item.ping; delete item.loss;
  }
  return item;
}

function withoutPrivateServerFields(server, sys = {}, canViewPrivate = false) {
  const item = {};
  for (const field of PUBLIC_SERVER_FIELDS) {
    if (server[field] !== undefined) item[field] = server[field];
  }
  const bt = Number(item.boot_time || 0);
  if (bt > 0) item.boot_time = String(Math.floor(bt / 60000) * 60000);
  return normalizePublicIpFields(projectShowFields(item, sys, canViewPrivate));
}
function fixTimestamp(server){
  const lu=Number(server.last_updated||0);
  if(lu>0) server.timestamp=lu; const bt=Number(server.boot_time||0); if(bt>0) server.boot_time=String(Math.floor(bt/60000)*60000);
  return server;
}

function normalizeLatestReportSample(sample, sys = {}, canViewPrivate = false) {
  if (!sample || typeof sample !== 'object') return null;
  const data = sample?.data || sample?.payload || sample?.metrics;
  if (!data || typeof data !== 'object') return null;

  const picked = {};
  for (const [key, value] of Object.entries(data)) {
    if (PUBLIC_SAMPLE_FIELDS.has(key) || key === 'sample_timestamp') picked[key] = value;
  }
  const publicData = coerceNumericMetricFields(normalizePublicIpFields(projectShowFields(picked, sys, canViewPrivate), false));
  const ts = sample.ts ?? sample.timestamp;
  return ts === undefined ? { data: publicData } : { ts, data: publicData };
}

function normalizeLatestReportUpdate(update, sys = {}, canViewPrivate = false) {
  if (!update || !Array.isArray(update.samples)) return null;

  const samples = update.samples.slice(-8) // v80 #4 cap align main/backup
    .map(sample => normalizeLatestReportSample(sample, sys, canViewPrivate))
    .filter(Boolean);
  if (samples.length === 0) return null;

  return {
    ...update,
    samples
  };
}

function attachLatencyHistoryToServers(servers, latencyHistory) {
  for (const server of servers || []) {
    const window = latencyHistory?.get(String(server.id)) || createEmptyLatencyWindow();
    server.ping = window.ping;
    server.loss = window.loss;
  }
}

async function getDurableRealtimeState(env, serverIds, canViewPrivate = false) {
  const empty = { latestReportUpdates: [] };
  if (!env.METRICS_BROADCASTER || !Array.isArray(serverIds) || serverIds.length === 0) return empty;

  try {
    const id = env.METRICS_BROADCASTER.idFromName('global');
    const stub = env.METRICS_BROADCASTER.get(id);
    const updates = [];

    for (let offset = 0; offset < serverIds.length; offset += DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE) {
      const chunk = serverIds.slice(offset, offset + DASHBOARD_LATEST_REPORT_ID_CHUNK_SIZE);
      const response = await stub.fetch('http://internal/latest-report-updates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverIds: chunk, canViewPrivate: canViewPrivate === true })
      });
      if (!response.ok) continue;
      const data = await response.json();
      if (Array.isArray(data?.updates)) updates.push(...data.updates);
    }

    return { latestReportUpdates: updates };
  } catch (e) {
    console.warn('[Dashboard] Failed to read realtime state:', e?.message || e);
    return empty;
  }
}

function mergeLatestReportUpdates(serverIds, durableUpdates, workerUpdates, sys = {}, canViewPrivate = false) {
  const merged = new Map();

  for (const update of durableUpdates) {
    if (!update?.serverId || !Array.isArray(update.samples)) continue;
    merged.set(String(update.serverId), update);
  }

  // Worker 缓存后合并：样本更新时取更新的一包；同一包优先使用更准确的 Worker 接收时间。
  for (const update of workerUpdates) {
    if (!update?.serverId || !Array.isArray(update.samples)) continue;
    const serverId = String(update.serverId);
    const existing = merged.get(serverId);
    if (!existing || getLatestReportSampleTimestamp(update) >= getLatestReportSampleTimestamp(existing)) {
      merged.set(serverId, update);
    }
  }

  const now = Date.now();
  return serverIds.map(serverId => merged.get(String(serverId)))
    .filter(Boolean)
    .map(update => normalizeLatestReportUpdate({
      ...update,
      reportAgeMs: Math.max(0, now - Number(update.reportTs || now))
    }, sys, canViewPrivate))
    .filter(Boolean);
}

async function getRealtimeStateForServers(env, serverIds, sys = {}, canViewPrivate = false) {
  const normalizedServerIds = Array.from(new Set(
    (Array.isArray(serverIds) ? serverIds : [])
      .map(serverId => String(serverId || '').trim())
      .filter(Boolean)
  ));
  if (normalizedServerIds.length === 0) {
    return { latestReportUpdates: [] };
  }

  const durableState = await getDurableRealtimeState(env, normalizedServerIds, canViewPrivate);
  const durableLatestReportUpdates = durableState.latestReportUpdates;

  // DO 命中后反向预热当前 Worker isolate，降低随后 DO 休眠造成的空缓存概率。
  for (const update of durableLatestReportUpdates) {
    cacheLatestReportUpdate(update.serverId, update.samples, update.reportTs);
  }

  return {
    latestReportUpdates: mergeLatestReportUpdates(
      normalizedServerIds,
      durableLatestReportUpdates,
      getWorkerLatestReportUpdates(normalizedServerIds),
      sys,
      canViewPrivate
    )
  };
}

export async function handleServerAPI(request, env, sys) {
  const isLoggedIn = await checkAuth(request, env, sys);
  // App 口令只放宽可见范围（私有站点、隐藏服务器），与登录态等价，不涉及管理操作。
  const canViewPrivate = isLoggedIn || await verifyAppPasswordAccess(request, sys);
  
  if (sys.is_public !== 'true' && !canViewPrivate) {
    return simpleAuthResponse();
  }
  markFrontendRealtimeActive();
  
  const url = new URL(request.url);
  const id = url.searchParams.get('id');
  
  if (!id) return createBadRequestResponse('Missing ID');
  
  const server = await getServerDetail(env.DB, id, canViewPrivate);
  if (!server) return createNotFoundResponse('Server not found');
  
  const [latestMetrics, realtimeState] = await Promise.all([
    getLatestMetrics(env.DB, id, server),
    getRealtimeStateForServers(env, [id], sys, canViewPrivate)
  ]);
  mergeMetricsIntoServer(server, latestMetrics);
  server.latestReportUpdates = realtimeState.latestReportUpdates;
  server.sysConfig = {
    long_history_points: Number(normalizeLongHistoryPoints(sys.long_history_points)),
    show_price: sys.show_price === 'true',
    show_expire: sys.show_expire === 'true',
    show_tf: sys.show_tf === 'true',
    show_three_net_details: sys.show_three_net_details === 'true'
  };
  
  const detail = omitNullLossProbeFields(fixTimestamp(withoutPrivateServerFields(server, sys, canViewPrivate)));
  detail.latestReportUpdates = realtimeState.latestReportUpdates;
  detail.sysConfig = server.sysConfig;
  return createSuccessResponse(detail);
}

export async function handleServersAPI(request, env, sys) {
  const isLoggedIn = await checkAuth(request, env, sys);
  const canViewPrivate = isLoggedIn || await verifyAppPasswordAccess(request, sys);
  
  if (sys.is_public !== 'true' && !canViewPrivate) {
    return simpleAuthResponse();
  }
  markFrontendRealtimeActive();
  
  const rawServers = await getAllServers(env.DB, canViewPrivate);
  let results = rawServers.map(s => withoutPrivateServerFields(s, sys, canViewPrivate));
  const shouldIncludeLatencyHistory = canViewPrivate || sys.show_three_net_details === 'true';
  
  const serverIds = results.map(server => server.id).filter(Boolean);
  const [latestMetricsMap, realtimeState, latencyHistory] = await Promise.all([
    getLatestMetricsForAllServers(env.DB),
    getRealtimeStateForServers(env, serverIds, sys, canViewPrivate),
    shouldIncludeLatencyHistory
      // rawServers carries history_partition_id (stripped from public results
      // by the allowlist); latency history needs it to locate the partition.
      ? getDashboardLatencyHistory(env.DB, rawServers)
      : Promise.resolve(new Map())
  ]);
  attachLatencyHistoryToServers(results, latencyHistory);
  
  const now = Date.now();
  let globalOnline = 0;
  let globalSpeedIn = 0, globalSpeedOut = 0, globalNetTx = 0, globalNetRx = 0;
  const regionStats = {};
  
  for (const server of results) {
    const latestMetrics = latestMetricsMap.get(server.id);
    
    let isOnline = false;
    
    if (latestMetrics) {
      isOnline = (now - latestMetrics.timestamp) < 300000;
      mergeMetricsIntoServer(server, latestMetrics);
    }
    normalizePublicIpFields(server);
    fixTimestamp(server);
    
    if (isOnline) {
      globalOnline++;
      globalSpeedIn += parseFloat(server.net_in_speed) || 0;
      globalSpeedOut += parseFloat(server.net_out_speed) || 0;
    }
    
    globalNetRx += parseFloat(server.net_rx || 0);
    globalNetTx += parseFloat(server.net_tx || 0);
    
    let cCode = (server.region || '').toUpperCase();
    if (cCode !== '') {
      regionStats[cCode] = (regionStats[cCode] || 0) + 1;
    }
  }
  
  // mergeMetricsIntoServer re-adds metric fields; re-apply allowlist + show_*
  // so hidden price/expire/traffic/three-net data cannot leak back in.
  results = results.map(s => withoutPrivateServerFields(s, sys, canViewPrivate));
  const globalOffline = results.length - globalOnline;

  const data = {
    servers: results,
    latestReportUpdates: realtimeState.latestReportUpdates,
    stats: {
      total: results.length,
      online: globalOnline,
      offline: globalOffline,
      globalSpeedIn,
      globalSpeedOut,
      globalNetTx,
      globalNetRx
    },
    regionStats,
    sysConfig: {
      show_price: sys.show_price === 'true',
      show_expire: sys.show_expire === 'true',
      show_tf: sys.show_tf === 'true',
      show_three_net_details: sys.show_three_net_details === 'true',
      custom_ct_name: sys.custom_ct_name || '电信',
      custom_cu_name: sys.custom_cu_name || '联通',
      custom_cm_name: sys.custom_cm_name || '移动',
      custom_bd_name: sys.custom_bd_name || 'BGP',
      node_1_name: sys.node_1_name || 'Node 1',
      node_2_name: sys.node_2_name || 'Node 2',
      node_3_name: sys.node_3_name || 'Node 3',
      node_4_name: sys.node_4_name || 'Node 4',
      display_mode: sys.display_mode || 'bar',
      latency_window: {
        points: DASHBOARD_LATENCY_WINDOW_POINTS,
        hours: DASHBOARD_LATENCY_WINDOW_HOURS
      }
    }
  };

  return createSuccessResponse(data);
}
