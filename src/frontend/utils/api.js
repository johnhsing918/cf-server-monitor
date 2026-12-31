import { http, purgeLegacyJwt, setAdminSessionHint } from './http'
import { promptCurrentPassword, sensitiveSettingsChanged } from './reauth.js'
import { getApiBases, getWsBase, hasMultipleApiBases, getTitle } from './config'
import { DEFAULT_SITE_TITLE, FRONTEND_WS_TIMEOUT_MINUTES_MAX, LATENCY_WINDOW, STORAGE } from './constants'
import { ref } from 'vue'
import { normalizeTimestamp } from './time.js'
import { TIME } from './constants'
import { resolveDisplayMode } from './displayMode.js'

export const VERSION = ref('')
export const LAST_WORKERS_VERSION = ref('')
export const LAST_AGENT_VERSION = ref('')

export const normalizeLiveSocketTimeoutMinutes = (value) => {
  const minutes = Number(value)
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= FRONTEND_WS_TIMEOUT_MINUTES_MAX
    ? minutes
    : 0
}

// v82 item 9: exponential backoff with full jitter. `attempt` is the
// consecutive-failure count (1-based); delay is uniform in
// [base/2, base] where base doubles per failure up to the cap, so a
// fleet of tabs does not reconnect in lockstep after an outage.
export const reconnectDelayMs = (attempt, random = Math.random) => {
  const base = Math.min(
    TIME.RECONNECT_INITIAL_DELAY_MS * 2 ** Math.max(0, attempt - 1),
    TIME.RECONNECT_MAX_DELAY_MS
  )
  return Math.round(base / 2 + random() * (base / 2))
}
// A socket must stay open this long (or deliver messages) before the
// failure counter resets: open-then-immediately-close is a failure,
// not a success that refills the reconnect budget.
export const WS_STABLE_MS = 20000
export const WS_STABLE_MESSAGES = 2

export const createLiveSocket = (subscribe, handlers = {}, apiIndex = 0, serverIds = []) => {
  const { onUpdate, onStatus, onMessage, onTimeout } = handlers
  const timeoutMinutes = normalizeLiveSocketTimeoutMinutes(handlers.timeoutMinutes)
  const maxConnectionDurationMs = timeoutMinutes * 60 * 1000
  const shouldReplay = handlers.replay !== false
  const scope = (subscribe || 'all').toLowerCase()
  let ws = null
  let manualClose = false
  let reconnectTimer = null
  let reconnectAttempts = 0
  let stableTimer = null
  let messagesSinceOpen = 0
  let connectionLifetimeTimer = null
  const MAX_REPLAY_DELAY = 120000
  let isConnected = false
  let connectionGeneration = 0
  const replayTimers = new Set()

  const getWsBaseByIndex = (index) => {
    const bases = getApiBases()
    if (bases.length > 0 && bases[index]) {
      try {
        const u = new URL(bases[index])
        const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:'
        return `${wsProto}//${u.host}`
      } catch (_) {
        return `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`
      }
    }
    return getWsBase()
  }

  // v82: no token in the WS URL. Same-host sockets carry the HttpOnly
  // auth cookie automatically; a token in the query string would leak
  // into logs/history. (Cross-host multi-site sockets rely on the
  // backend cookie being issued for that host / SameSite=None.)
  const setStatus = (connected, reason) => {
    isConnected = connected
    if (typeof onStatus === 'function') {
      onStatus({ connected, reason: reason || '' })
    }
  }

  const clearReplayTimers = () => {
    replayTimers.forEach(timer => clearTimeout(timer))
    replayTimers.clear()
  }

  const clearConnectionLifetimeTimer = () => {
    if (!connectionLifetimeTimer) return
    clearTimeout(connectionLifetimeTimer)
    connectionLifetimeTimer = null
  }

  const normalizeReplayTimestamp = (value, fallback = Date.now()) => {
    return normalizeTimestamp(value, fallback)
  }

  const emitUpdate = ({ serverId, data, ts }) => {
    if (serverId && data && typeof onUpdate === 'function') {
      const receiveTs = Date.now()
      const sampleTs = normalizeReplayTimestamp(data.sample_timestamp || data.last_updated || data.timestamp || ts, receiveTs)
      onUpdate({
        serverId,
        data: {
          ...data,
          sample_timestamp: sampleTs,
          // Honest timestamps: a replayed old sample must not make a
          // server look freshly updated/online at receive time.
          last_updated: sampleTs,
          timestamp: sampleTs,
          received_timestamp: receiveTs
        }
      })
    }
  }

  const collectBatchEventGroups = (msg) => {
    const groups = []
    const updates = Array.isArray(msg.updates) ? msg.updates : []

    for (const update of updates) {
      if (!update || !update.serverId) continue
      const events = []
      const samples = Array.isArray(update.samples) ? update.samples : []

      for (const sample of samples) {
        if (!sample || typeof sample !== 'object') continue
        const data = sample.data || sample.payload || sample.metrics
        if (!data) continue
        events.push({
          serverId: update.serverId,
          ts: normalizeReplayTimestamp(sample.ts || sample.timestamp || data.last_updated || msg.ts),
          data
        })
      }

      events.sort((a, b) => a.ts - b.ts)
      if (events.length > 0) groups.push(events)
    }

    return groups
  }

  const replayBatch = (msg) => {
    const groups = collectBatchEventGroups(msg)
    if (groups.length === 0) return

    for (const events of groups) {
      const firstTs = events[0].ts
      for (const event of events) {
        const delay = Math.max(0, Math.min(event.ts - firstTs, MAX_REPLAY_DELAY))
        const timer = setTimeout(() => {
          replayTimers.delete(timer)
          emitUpdate(event)
        }, delay)
        replayTimers.add(timer)
      }
    }
  }

  const connect = () => {
    manualClose = false
    let socket = null
    try {
      const url = new URL(`${getWsBaseByIndex(apiIndex)}/api/ws`)
      url.searchParams.set('subscribe', scope)
      socket = new WebSocket(url.toString())
      ws = socket
    } catch (e) {
      setStatus(false, 'WebSocket not supported')
      scheduleReconnect()
      return
    }

    socket.addEventListener('open', () => {
      if (socket !== ws || manualClose) {
        try { socket.close() } catch (_) {}
        return
      }
      messagesSinceOpen = 0
      clearStableTimer()
      // Only a recovering connection needs the stability proof;
      // a first-ever open already has a zero failure count.
      if (reconnectAttempts > 0) {
        stableTimer = setTimeout(() => {
          stableTimer = null
          if (socket === ws && !manualClose) reconnectAttempts = 0
        }, WS_STABLE_MS)
      }
      try {
        socket.send(JSON.stringify({
          type: 'subscribe',
          scope,
          ids: Array.isArray(serverIds) ? serverIds : []
        }))
      } catch (_) {}
      setStatus(true, 'connected')

      clearConnectionLifetimeTimer()
      if (maxConnectionDurationMs === 0) return
      connectionLifetimeTimer = setTimeout(() => {
        if (socket !== ws) return
        connectionLifetimeTimer = null
        manualClose = true
        clearReplayTimers()
        try { socket.close(1000, 'connection lifetime exceeded') } catch (_) {}
        if (typeof onTimeout === 'function') {
          onTimeout({ durationMs: maxConnectionDurationMs })
        }
      }, maxConnectionDurationMs)
    })

    socket.addEventListener('message', (event) => {
      if (socket !== ws) return
      let msg = null
      try {
        msg = typeof event.data === 'string' ? JSON.parse(event.data) : null
      } catch (_) { return }
      if (!msg) return
      messagesSinceOpen++
      if (messagesSinceOpen >= WS_STABLE_MESSAGES) reconnectAttempts = 0

      if (shouldReplay && msg.type === 'batchUpdate') {
        replayBatch(msg)
      }
      if (typeof onMessage === 'function') onMessage(msg)
    })

    socket.addEventListener('close', (event) => {
      if (socket !== ws) return
      ws = null
      clearStableTimer()
      clearConnectionLifetimeTimer()
      setStatus(false, event.reason || 'disconnected')
      scheduleReconnect()
    })

    socket.addEventListener('error', () => {
      if (socket !== ws) return
      // 'close' always follows 'error'; let it set status + reconnect
      // exactly once instead of double-reporting here.
      try { socket.close() } catch (_) {}
    })
  }

  const clearStableTimer = () => {
    if (!stableTimer) return
    clearTimeout(stableTimer)
    stableTimer = null
  }

  const scheduleReconnect = () => {
    if (manualClose) return
    if (reconnectTimer) return
    // Every close that was not a proven-stable connection counts
    // against the budget, including open-then-close flapping.
    reconnectAttempts++
    if (reconnectAttempts > TIME.MAX_RECONNECT_ATTEMPTS) {
      // Budget exhausted: callers watch this reason to start the
      // HTTP polling fallback instead of hammering the socket.
      setStatus(false, 'max reconnect attempts reached')
      return
    }
    const generation = connectionGeneration
    const delay = reconnectDelayMs(reconnectAttempts)
    // Single tracked timer: close()/reconnect() during the backoff
    // must not leave an untracked connect() behind (leaked socket).
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (manualClose || generation !== connectionGeneration) return
      connect()
    }, delay)
  }

  connect()

  return {
    close() {
      manualClose = true
      connectionGeneration++
      reconnectAttempts = TIME.MAX_RECONNECT_ATTEMPTS
      clearStableTimer()
      clearReplayTimers()
      clearConnectionLifetimeTimer()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (ws) { try { ws.close() } catch (_) {} ws = null }
      setStatus(false, 'disconnected')
    },
    reconnect() {
      manualClose = false
      connectionGeneration++
      reconnectAttempts = 0
      clearStableTimer()
      clearReplayTimers()
      clearConnectionLifetimeTimer()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (ws) { try { ws.close() } catch (_) {} ws = null }
      setStatus(false, 'reconnecting')
      connect()
    },
    get isConnected() {
      return isConnected
    }
  }
}

export const getFlagRegionCode = (region) => {
  const code = String(region || '').trim().toUpperCase()
  // Only real flag asset names may reach the URL path; anything else
  // (path traversal, markup, unknown codes) falls back to 'xx'.
  if (!/^[A-Z]{2}(?:-[A-Z]+)?$/.test(code)) return 'xx'
  return code.toLowerCase()
}

export const formatBytes = (bytes) => {
  bytes = parseFloat(bytes) || 0
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  const safeIndex = Math.max(0, Math.min(i, sizes.length - 1))
  return parseFloat((bytes / Math.pow(k, safeIndex)).toFixed(1)) + ' ' + sizes[safeIndex]
}

// Online口径 (v82 item 23, unified with koala.js): report_timestamp
// wins over last_updated, threshold TIME.ONLINE_THRESHOLD_MS (180s).
export const isServerOnline = (server, now = Date.now()) => {
  const lastUpdated = normalizeTimestamp(server?.report_timestamp ?? server?.last_updated)
  if (!lastUpdated) return false
  const age = now - lastUpdated
  // Future timestamps (clock skew/replay) must not pin a server online.
  return age >= -60000 && age < TIME.ONLINE_THRESHOLD_MS
}

export const fetchServersAll = async () => {
  const results = await http.getAll('/api/servers')
  const multiSite = hasMultipleApiBases()
  const localTitle = getTitle() || DEFAULT_SITE_TITLE

  const mergedData = createEmptyMergedData()
  mergedData.sysConfig.site_title = multiSite ? localTitle : DEFAULT_SITE_TITLE

  for (const result of results) {
    mergeSiteResult(mergedData, result, multiSite, localTitle)
  }

  return mergedData
}

const createEmptyMergedData = () => ({
  successfulSites: 0,
  failedSites: 0,
  servers: [],
  latestReportUpdates: [],
  stats: { total: 0, online: 0, offline: 0, globalNetRx: 0, globalNetTx: 0, globalSpeedIn: 0, globalSpeedOut: 0 },
  regionStats: {},
  sysConfig: {
    show_price: true,
    show_expire: true,
    show_tf: true,
    show_three_net_details: true,
    display_mode: 'bar',
    site_title: DEFAULT_SITE_TITLE,
    latency_window: {
      points: LATENCY_WINDOW.POINTS,
      hours: LATENCY_WINDOW.HOURS
    }
  }
})

const mergeSiteResult = (mergedData, { data, error, baseUrl }, multiSite, localTitle) => {
  if (error || !data) { mergedData.failedSites++; return }
  mergedData.successfulSites++

  const rawServers = Array.isArray(data.servers)
    ? data.servers
    : Object.entries(data.latestMetricsMap || {}).map(([id, metrics]) => ({ id, ...metrics }))

  for (const server of rawServers) {
    mergedData.servers.push({ ...server, source: baseUrl })
  }

  const latestReportUpdates = Array.isArray(data.latestReportUpdates) ? data.latestReportUpdates : []
  for (const update of latestReportUpdates) {
    if (!update || !update.serverId || !Array.isArray(update.samples)) continue
    mergedData.latestReportUpdates.push({ ...update, source: baseUrl })
  }

  if (data.stats) {
    mergedData.stats.total += data.stats.total || 0
    mergedData.stats.online += data.stats.online || 0
    mergedData.stats.offline += data.stats.offline || 0
    mergedData.stats.globalNetRx += data.stats.globalNetRx || 0
    mergedData.stats.globalNetTx += data.stats.globalNetTx || 0
    mergedData.stats.globalSpeedIn += data.stats.globalSpeedIn || 0
    mergedData.stats.globalSpeedOut += data.stats.globalSpeedOut || 0
  }

  if (data.regionStats) {
    for (const code in data.regionStats) {
      mergedData.regionStats[code] = (mergedData.regionStats[code] || 0) + data.regionStats[code]
    }
  }

  if (data.sysConfig) {
    mergedData.sysConfig = {
      show_price: data.sysConfig.show_price ?? mergedData.sysConfig.show_price,
      show_expire: data.sysConfig.show_expire ?? mergedData.sysConfig.show_expire,
      show_tf: data.sysConfig.show_tf ?? mergedData.sysConfig.show_tf,
      show_three_net_details: data.sysConfig.show_three_net_details ?? mergedData.sysConfig.show_three_net_details,
      display_mode: resolveDisplayMode(data.sysConfig, mergedData.sysConfig.display_mode),
      site_title: multiSite ? localTitle : mergedData.sysConfig.site_title,
      latency_window: data.sysConfig.latency_window ?? mergedData.sysConfig.latency_window
    }
  }
}

export const fetchServersAllWithProgress = async (onResult) => {
  const multiSite = hasMultipleApiBases()
  const localTitle = getTitle() || DEFAULT_SITE_TITLE

  const mergedData = createEmptyMergedData()
  mergedData.sysConfig.site_title = multiSite ? localTitle : DEFAULT_SITE_TITLE

  let corsErrorSites = []

  await http.getAllWithProgress('/api/servers', (result) => {
    mergeSiteResult(mergedData, result, multiSite, localTitle)
    if (result.corsError && !corsErrorSites.includes(result.baseUrl)) corsErrorSites.push(result.baseUrl)
    onResult({ ...mergedData, corsErrorSites })
  })

  return mergedData
}

export const fetchServerDetail = async (id, apiIndex = 0) => {
  const result = await http.getByIndex(`/api/server?id=${encodeURIComponent(id)}`, apiIndex)
  if (result.error) return null
  return result.data
}

export const fetchAllHistory = async (id, hours, apiIndex = 0) => {
  const result = await http.getByIndex(`/api/history/all?id=${encodeURIComponent(id)}&hours=${encodeURIComponent(hours)}`, apiIndex, { autoRedirect: false })
  if (result.error) {
    const error = new Error(result.error)
    error.code = result.code
    error.status = result.status
    error.message = result.message || result.error
    throw error
  }
  return Array.isArray(result.data) ? result.data : []
}

// Sensitive admin actions require re-auth (current_password) on top
// of the cookie session. Callers that diffed settings themselves pass
// { reauth: true/false }; otherwise a heuristic applies: writing
// sensitive settings (incl. theme_url) or importing settings prompts.
const needsReauth = (data, options) => {
  if (options && typeof options.reauth === 'boolean') return options.reauth
  if (!data || typeof data !== 'object') return false
  if (data.action === 'save_settings') return sensitiveSettingsChanged(null, data.settings)
  if (data.action === 'import_servers') return !!(data.settings && Object.keys(data.settings).length)
  return false
}

export const adminApi = async (data, apiIndex = 0, options = {}) => {
  let payload = data
  if (needsReauth(data, options)) {
    const currentPassword = await promptCurrentPassword()
    if (!currentPassword) return { error: 'reauthCancelled', status: 0, cancelled: true }
    payload = { ...data, current_password: currentPassword }
  }
  return http.postByIndex('/admin/api', payload, apiIndex)
}

export const login = async (username, password, turnstileToken = '', apiIndex = 0) => {
  if (turnstileToken) {
    localStorage.setItem(STORAGE.TURNSTILE_TOKEN, turnstileToken)
  }
  const result = await http.postByIndex('/admin/api', { action: 'login', username, password }, apiIndex, { autoRedirect: false })

  // Backend sets the HttpOnly session cookie; any token in the body
  // is deliberately not stored (v82 item 6).
  purgeLegacyJwt()
  if (!result.error) setAdminSessionHint(true)
  return result
}

export const logout = () => {
  purgeLegacyJwt()
  setAdminSessionHint(false)
}

export const fetchConfig = async (apiIndex = 0) => {
  const result = await http.getByIndex('/api/config', apiIndex, { includeAuth: true, includeTurnstile: false })
  if (result.error) return null
  if (result.data && result.data.version) {
    VERSION.value = result.data.version
  }
  LAST_WORKERS_VERSION.value = result.data?.last_workers_version || ''
  LAST_AGENT_VERSION.value = result.data?.last_agent_version || ''
  return result.data
}

export const upgradeDatabase = async (apiIndex = 0) => {
  const currentPassword = await promptCurrentPassword()
  if (!currentPassword) return { success: false, error: 'reauthCancelled', cancelled: true }
  const result = await http.postByIndex('/updateDatabase', { current_password: currentPassword }, apiIndex, { autoRedirect: false })
  if (result.error) {
    if (result.status === 401) {
      return { success: false, error: 'Unauthorized' }
    }
    return { success: false, error: 'Request failed' }
  }
  return result.data
}

export const clearHistory = async (apiIndex = 0) => {
  const currentPassword = await promptCurrentPassword()
  if (!currentPassword) return { success: false, error: 'reauthCancelled', cancelled: true }
  const result = await http.postByIndex('/clearHistory', { current_password: currentPassword }, apiIndex, { autoRedirect: false })
  if (result.error) {
    if (result.status === 401) {
      return { success: false, error: 'Unauthorized' }
    }
    return { success: false, error: 'Request failed' }
  }
  return result.data
}
