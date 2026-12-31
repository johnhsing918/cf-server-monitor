import { getApiBases } from './config'
import { STORAGE } from './constants'

const DEFAULT_ERROR_MESSAGES = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  500: 'Internal Server Error'
}

const TURNSTILE_VERIFIED_KEY = STORAGE.TURNSTILE_VERIFIED

// v82 item 6: admin auth is an HttpOnly cookie issued by the backend.
// The page never stores or sends a JWT: purge any legacy localStorage
// token from pre-v82 sessions so it cannot be replayed or leaked.
export const purgeLegacyJwt = () => {
  try { localStorage.removeItem(STORAGE.JWT_TOKEN) } catch (_) {}
}
purgeLegacyJwt()

// UI-only hint that a login succeeded in this tab (not a credential;
// the cookie decides). Cleared on 401/logout so an expired cookie
// cannot keep the admin UI pretending to be logged in.
export const setAdminSessionHint = (on) => {
  try {
    if (on) sessionStorage.setItem(STORAGE.ADMIN_SESSION, '1')
    else sessionStorage.removeItem(STORAGE.ADMIN_SESSION)
  } catch (_) {}
}
export const hasAdminSessionHint = () => {
  try { return sessionStorage.getItem(STORAGE.ADMIN_SESSION) === '1' } catch (_) { return false }
}

// Cookie credentials: 'same-origin' for our own origin (the normal
// deployment); cross-origin API bases (multi-site) need 'include'
// plus a backend cookie/CORS setup that allows credentials.
const credentialsFor = (base) => {
  try {
    const origin = new URL(base || '', window.location.href).origin
    return origin === window.location.origin ? 'same-origin' : 'include'
  } catch (_) {
    return 'same-origin'
  }
}
// 启动路径等关键请求的超时时长，需通过 options.timeoutMs 显式启用；
// 未启用的请求（如 /updateDatabase、长历史查询）保持无超时，避免误伤合法慢接口
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

const getAdminPath = () => {
  return '/admin'
}

// Reload at most once per 30s: a persistent 401/403 (e.g. broken
// Turnstile) must not spin the page in a reload loop.
const reloadOnce = (key) => {
  try {
    const last = Number(sessionStorage.getItem(key) || 0)
    if (Date.now() - last < 30000) return false
    sessionStorage.setItem(key, String(Date.now()))
  } catch (_) {}
  window.location.reload()
  return true
}

const redirectToAdminLogin = () => {
  if (typeof window === 'undefined') return

  const adminPath = getAdminPath()
  if (window.location.pathname === adminPath || window.location.pathname.startsWith(`${adminPath}/`)) {
    // 401 时 handleResponse 已清除会话提示，reload 后后台落到登录页
    reloadOnce('koala-reload-401')
    return
  }

  window.location.assign(adminPath)
}

const createHeaders = (includeAuth = true, includeTurnstile = true, baseUrl = null, options = {}) => {
  const {
    includeTurnstileToken = includeTurnstile,
    includeTurnstileVerified = true,
    method = 'GET'
  } = options
  const headers = {
    'Content-Type': 'application/json'
  }

  // Auth rides the HttpOnly cookie (see credentialsFor); no
  // Authorization header is ever built from stored state.
  // CSRF: cookie auth means the backend must check Origin/Referer;
  // same-origin mutations also carry a custom header a cross-site
  // form cannot set, so the backend can require it. (Not sent
  // cross-origin, where it would force a CORS preflight the
  // multi-site API may not allow.)
  if (method !== 'GET' && credentialsFor(baseUrl || getApiBases()[0]) === 'same-origin') {
    headers['X-Requested-With'] = 'XMLHttpRequest'
  }

  if (includeTurnstile && includeTurnstileToken) {
    const turnstileToken = localStorage.getItem(STORAGE.TURNSTILE_TOKEN)
    if (turnstileToken) {
      headers['X-Turnstile-Token'] = turnstileToken
    }
  }

  if (includeTurnstileVerified) {
    const turnstileVerified = localStorage.getItem(TURNSTILE_VERIFIED_KEY)
    if (turnstileVerified) {
      headers['X-Turnstile-Verified'] = turnstileVerified
    }
  }
  
  return headers
}

const handleResponse = async (res, options = {}) => {
  const { autoRedirect = true, baseUrl = null } = options
  
  if (res.status === 401) {
    purgeLegacyJwt()
    setAdminSessionHint(false)
    if (autoRedirect) {
      redirectToAdminLogin()
    }
    return { error: DEFAULT_ERROR_MESSAGES[401], status: 401 }
  }
  
  if (res.status === 403) {
    localStorage.removeItem(STORAGE.TURNSTILE_TOKEN)
    localStorage.removeItem(TURNSTILE_VERIFIED_KEY)
    if (autoRedirect) {
      reloadOnce('koala-reload-403')
    }
    return { error: DEFAULT_ERROR_MESSAGES[403], status: 403 }
  }
  
  if (!res.ok) {
    let errorMessage = DEFAULT_ERROR_MESSAGES[res.status] || 'Request failed'
    let errorCode = res.status
    let errorMessageKey = null
    try {
      const data = await res.json()
      if (data.message) {
        errorMessageKey = data.message
      }
      if (data.error) {
        errorMessage = data.error
      }
      if (data.code) {
        errorCode = data.code
        if (!data.error && typeof data.code === 'string') {
          errorMessage = data.code
        }
      }
    } catch (e) {
      // ignore
    }
    return { error: errorMessage, code: errorCode, status: res.status, message: errorMessageKey }
  }
  
  try {
    const data = await res.json()
    if (data && data.turnstile_verified) {
      localStorage.setItem(TURNSTILE_VERIFIED_KEY, data.turnstile_verified)
      localStorage.removeItem(STORAGE.TURNSTILE_TOKEN)
    }
    return { data, status: res.status }
  } catch (e) {
    return { data: null, status: res.status }
  }
}

const doFetch = async (url, init, timeoutMs = null) => {
  const callerSignal = init?.signal || null
  if (!timeoutMs) {
    return fetch(url, init)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onCallerAbort = () => controller.abort()
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort()
    else callerSignal.addEventListener?.('abort', onCallerAbort, { once: true })
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener?.('abort', onCallerAbort)
  }
}

// In-flight GET dedupe: identical concurrent GETs share one request.
// Keyed by base+url+auth/turnstile mode; never caches past settle.
const inflightGets = new Map()
const dedupeGet = (key, factory) => {
  if (inflightGets.has(key)) return inflightGets.get(key)
  const promise = factory().finally(() => { inflightGets.delete(key) })
  inflightGets.set(key, promise)
  return promise
}

const request = async (method, url, body, options = {}) => {
  const { includeAuth = true, includeTurnstile = true, autoRedirect = true, baseUrl = null, timeoutMs = null, signal = null } = options
  const base = baseUrl || getApiBases()[0]
  const headers = createHeaders(includeAuth, includeTurnstile, base, { ...options, method })

  const run = async () => {
    try {
      const res = await doFetch(`${base}${url}`, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        credentials: credentialsFor(base),
        signal: signal || undefined
      }, timeoutMs)
      return { ...(await handleResponse(res, { autoRedirect, baseUrl: base })), baseUrl: base }
    } catch (e) {
      if (e.name === 'AbortError') {
        return { error: signal?.aborted ? 'aborted' : 'timeout', status: 0, baseUrl: base, timeout: !signal?.aborted }
      }
      return { error: e.message || 'Network error', status: 0, baseUrl: base }
    }
  }
  if (method === 'GET' && !signal) {
    const key = [base, url, includeAuth, includeTurnstile,
      options.includeTurnstileToken ?? '', options.includeTurnstileVerified ?? '',
      autoRedirect].join('|')
    return dedupeGet(key, run)
  }
  return run()
}

const fetchWithBase = async (baseUrl, url, options, method = 'GET', body = null) => {
  const { includeAuth = true, includeTurnstile = true, autoRedirect = true, timeoutMs = null } = options
  const headers = createHeaders(includeAuth, includeTurnstile, baseUrl, { ...options, method })

  try {
    const res = await doFetch(`${baseUrl}${url}`, {
      method,
      headers,
      body,
      credentials: credentialsFor(baseUrl)
    }, timeoutMs)
    const result = await handleResponse(res, { autoRedirect, baseUrl })
    return { ...result, baseUrl }
  } catch (e) {
    if (e.name === 'AbortError') {
      return { error: 'timeout', status: 0, baseUrl, timeout: true }
    }
    throw e
  }
}

export const http = {
  get(url, options = {}) {
    return request('GET', url, null, options)
  },

  post(url, body = {}, options = {}) {
    return request('POST', url, body, options)
  },

  put(url, body = {}, options = {}) {
    return request('PUT', url, body, options)
  },

  delete(url, options = {}) {
    return request('DELETE', url, null, options)
  },

  async getAll(url, options = {}) {
    const bases = getApiBases()
    if (bases.length === 0) {
      const result = await this.get(url, options)
      return [{ ...result, baseUrl: getApiBases()[0] }]
    }

    const promises = bases.map(baseUrl =>
      fetchWithBase(baseUrl, url, options, 'GET', null)
    )

    const settled = await Promise.allSettled(promises)
    return settled.map((r, i) => r.status === 'fulfilled' ? r.value : { error: r.reason?.message || 'Request failed', status: 0, baseUrl: bases[i] })
  },

  async getAllWithProgress(url, onResult, options = {}) {
    const bases = getApiBases()
    if (bases.length === 0) {
      const result = await this.get(url, options)
      onResult({ ...result, baseUrl: getApiBases()[0] })
      return
    }

    const promises = bases.map(baseUrl =>
      fetchWithBase(baseUrl, url, options, 'GET', null)
        .then(result => {
          onResult({ ...result, baseUrl })
        })
        .catch(e => {
          const isCors = /failed to fetch|networkerror|cors/i.test(e.message)
          onResult({ error: e.message, status: 0, baseUrl, corsError: isCors })
        })
    )

    await Promise.allSettled(promises)
  },

  async postAll(url, body = {}, options = {}) {
    const bases = getApiBases()
    if (bases.length === 0) {
      const result = await this.post(url, body, options)
      return [{ ...result, baseUrl: getApiBases()[0] }]
    }

    const promises = bases.map(baseUrl =>
      fetchWithBase(baseUrl, url, options, 'POST', JSON.stringify(body))
    )

    const settled = await Promise.allSettled(promises)
    return settled.map(r => r.status === 'fulfilled' ? r.value : { error: r.reason?.message || 'Request failed', status: 0, baseUrl: '' })
  },

  getByIndex(url, index = 0, options = {}) {
    const bases = getApiBases()
    const base = (bases.length > 0 && bases[index] !== undefined) ? bases[index] : getApiBases()[0]
    return this.get(url, { ...options, baseUrl: base })
  },

  postByIndex(url, body = {}, index = 0, options = {}) {
    const bases = getApiBases()
    const base = (bases.length > 0 && bases[index] !== undefined) ? bases[index] : getApiBases()[0]
    return this.post(url, body, { ...options, baseUrl: base })
  }
}

export const isAdminLoggedIn = () => hasAdminSessionHint()

export default http
