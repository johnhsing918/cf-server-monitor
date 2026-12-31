import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'vite'

const root = new URL('..', import.meta.url).pathname
const read = (rel) => readFileSync(join(root, rel), 'utf8')

class FakeWebSocket {
  static instances = []
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(handler)
  }
  emit(type, event = {}) {
    for (const handler of this.listeners.get(type) || []) handler(event)
  }
  send() {}
  close(code, reason = '') { this.emit('close', { code, reason }) }
}

test('v82 WS: jittered backoff, open-then-close burns budget, fallback reason', async () => {
  const vite = await createServer({
    configFile: false, root, appType: 'custom', logLevel: 'silent',
    server: { middlewareMode: true }
  })
  const api = await vite.ssrLoadModule('/src/frontend/utils/api.js')
  const reauth = await vite.ssrLoadModule('/src/frontend/utils/reauth.js')

  // Backoff: exponential base with jitter in [base/2, base], capped.
  assert.equal(api.reconnectDelayMs(1, () => 0), 500)
  assert.equal(api.reconnectDelayMs(1, () => 1), 1000)
  assert.equal(api.reconnectDelayMs(3, () => 1), 4000)
  assert.equal(api.reconnectDelayMs(99, () => 1), 30000)
  assert.ok(api.reconnectDelayMs(5, () => 0.5) >= 4000)

  // Re-auth diff: echoing loaded secrets does not prompt, changing does.
  const loaded = { tg_bot_token: 'x', is_public: true, site_title: 'a' }
  assert.equal(reauth.sensitiveSettingsChanged(loaded,
    { tg_bot_token: 'x', is_public: 'true', site_title: 'b' }), false)
  assert.equal(reauth.sensitiveSettingsChanged(loaded,
    { tg_bot_token: 'y', is_public: 'true' }), true)
  assert.equal(reauth.sensitiveSettingsChanged(null, { theme_url: 'https://x' }), true)
  assert.equal(reauth.sensitiveSettingsChanged(null, { site_title: 'a' }), false)

  // Online口径: 180s, report_timestamp wins over last_updated.
  const now = 1_000_000_000_000
  assert.equal(api.isServerOnline(
    { report_timestamp: now - 179000, last_updated: now - 999000 }, now), true)
  assert.equal(api.isServerOnline(
    { report_timestamp: now - 181000, last_updated: now }, now), false)

  const saved = {
    window: globalThis.window, localStorage: globalThis.localStorage,
    WebSocket: globalThis.WebSocket, setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout
  }
  globalThis.window = { location: { origin: 'https://example.com', protocol: 'https:', host: 'example.com' } }
  globalThis.localStorage = { getItem: () => '', setItem() {}, removeItem() {} }
  globalThis.WebSocket = FakeWebSocket
  const timers = []
  globalThis.setTimeout = (callback, delay) => {
    const timer = { callback, delay, cleared: false }
    timers.push(timer)
    return timer
  }
  globalThis.clearTimeout = (timer) => { if (timer) timer.cleared = true }
  FakeWebSocket.instances = []
  const runReconnectTimer = () => {
    const timer = timers.find(t => !t.cleared && !t.ran && t.delay !== api.WS_STABLE_MS)
    assert.ok(timer, 'reconnect timer scheduled')
    timer.ran = true
    timer.callback()
  }

  let socket = null
  try {
    const statuses = []
    socket = api.createLiveSocket('all', { onStatus: s => statuses.push(s) })
    // No token ever reaches the WS URL.
    assert.doesNotMatch(FakeWebSocket.instances[0].url, /token=/)
    // Flapping: open then immediately close, repeatedly. The budget
    // must exhaust (open does not reset it) and report the reason
    // callers use to start HTTP fallback polling.
    for (let i = 0; i < 12; i++) {
      const ws = FakeWebSocket.instances.at(-1)
      ws.emit('open')
      ws.emit('close', { reason: 'flap' })
      if (statuses.at(-1)?.reason === 'max reconnect attempts reached') break
      runReconnectTimer()
    }
    assert.equal(statuses.at(-1).reason, 'max reconnect attempts reached')
    assert.ok(FakeWebSocket.instances.length <= 12)

    // Stable connection (messages received) resets the budget:
    // after reconnect(), two messages then a close schedules the
    // initial ~1s backoff again, not an exhausted budget.
    socket.reconnect()
    const ws2 = FakeWebSocket.instances.at(-1)
    ws2.emit('open')
    ws2.emit('message', { data: JSON.stringify({ type: 'ping' }) })
    ws2.emit('message', { data: JSON.stringify({ type: 'ping' }) })
    ws2.emit('close', { reason: 'drop' })
    const timer = timers.find(t => !t.cleared && !t.ran && t.delay !== api.WS_STABLE_MS)
    assert.ok(timer && timer.delay <= 1000, `initial backoff, got ${timer?.delay}`)
  } finally {
    socket?.close()
    Object.assign(globalThis, saved)
    await vite.close()
  }
})

test('v82 static: cookie auth, route guard, honest numbers, version', () => {
  const walk = (dir) => readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
  const frontend = walk(join(root, 'src/frontend'))
    .filter(p => /\.(js|vue)$/.test(p))
    .map(p => readFileSync(p, 'utf8')).join('\n')
  // JWT never stored/read as auth; only legacy purge (removeItem).
  assert.doesNotMatch(frontend, /setItem\(STORAGE\.JWT_TOKEN/)
  assert.doesNotMatch(frontend, /getItem\(STORAGE\.JWT_TOKEN/)
  assert.doesNotMatch(frontend, /headers\[.Authorization.\]\s*=/)
  assert.match(frontend, /current_password/)
  assert.match(frontend, /credentialsFor/)

  const koala = read('public/koala/koala.js')
  assert.match(koala, /isDashboard/)
  assert.match(koala, /koala-route-leave/)
  assert.doesNotMatch(koala, /Math\.max\(1,Math\.round\(r\[field\]-delta\)\)/)
  assert.match(koala, /score:\(med!=null&&loss!=null\)/)
  assert.match(koala, /丟包未知|丟包 '\+\(\(cell\.on&&cell\.loss!=null\)\?cell\.loss\+'%':'未知'\)/)
  assert.match(koala, /fetchJsonMeta/)
  // 100 mascot dialogues preserved (LINES pool entries are quoted lines
  // in the fun module; count a few anchors + pool marker).
  assert.match(koala, /點我十下也不會壞，放心點/)
  assert.match(koala, /🇹🇼/)

  const index = read('index.html')
  assert.match(index, /probe v82/)
  assert.match(index, /koala\.css\?v=82/)
  assert.match(index, /koala\.js\?v=82/)

  const detail = read('src/frontend/views/ServerDetail.vue')
  assert.match(detail, /isPingValid/)
  assert.match(detail, /dataStale/)
})

test('v82 integration static: per-server install secret + turnstile login', () => {
  const admin = read('src/frontend/views/admin/index.vue')
  // Install commands fetch the per-server secret; the global
  // api_secret is never read from get_settings.
  assert.match(admin, /action: 'get_agent_secret'/)
  assert.match(admin, /agentSecretCache/)
  assert.match(admin, /agentSecretForCommand\(copyServerId\.value\)/)
  assert.match(admin, /agentSecretForCommand\('auto-discovery'\)/)
  assert.doesNotMatch(admin, /data\.api_secret/)
  assert.doesNotMatch(admin, /apiSecret\.value/)
  // Copy refuses to copy a placeholder when the fetch failed.
  assert.match(admin, /if \(!await fetchAgentSecret\(copyServerId\.value\)\)/)
  assert.match(admin, /if \(!await fetchAgentSecret\('auto-discovery'\)\)/)

  // Turnstile: widget renders when login is enabled with a site key
  // (ready flag tracked), token is stored and sent as X-Turnstile-Token.
  const useTurnstile = read('src/frontend/views/admin/composables/useTurnstile.js')
  assert.match(useTurnstile, /turnstile_login_ready/)
  assert.match(useTurnstile, /turnstileLoginReady/)
  assert.match(admin, /renderTurnstile\('#admin-turnstile-container', turnstileSiteKey\.value\)/)
  const api = read('src/frontend/utils/api.js')
  assert.match(api, /localStorage\.setItem\(STORAGE\.TURNSTILE_TOKEN, turnstileToken\)/)
  const http = read('src/frontend/utils/http.js')
  assert.match(http, /headers\['X-Turnstile-Token'\] = turnstileToken/)
})
