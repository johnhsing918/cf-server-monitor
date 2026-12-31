import assert from 'node:assert/strict';
import test from 'node:test';
import { MetricsBroadcaster } from '../src/durable/MetricsBroadcaster.js';
import {
  getReportMetrics,
  mergeDuplicateTimestampSamples,
  normalizeMetricSamples,
  planHistoryWrite,
  recordHistoryWrite,
  deferHistoryAggregate,
  sanitizeBroadcastMetrics
} from '../src/handlers/update.js';
import {
  buildAgentConfig,
  getStrictWssReportScheduleState,
  isStrictWssReportConfigured
} from '../src/utils/agentConfig.js';
import { clearSiteSettingsCache } from '../src/utils/settings.js';

globalThis.WebSocketRequestResponsePair = class WebSocketRequestResponsePair {
  constructor(request, response) {
    this.request = request;
    this.response = response;
  }
};

function makeSocket(attachment) {
  const socket = {
    attachment,
    sent: [],
    closed: [],
    deserializeAttachment() { return this.attachment; },
    serializeAttachment(value) { this.attachment = value; },
    send(message) { this.sent.push(JSON.parse(message)); },
    close(code, reason) { this.closed.push({ code, reason }); }
  };
  return socket;
}

function makeBroadcaster(webSockets = [], env = { DB: {} }) {
  const accepted = [];
  const alarms = [];
  const broadcaster = new MetricsBroadcaster({
    setWebSocketAutoResponse() {},
    getWebSockets() { return webSockets; },
    acceptWebSocket(ws, tags) { accepted.push({ ws, tags }); },
    storage: {
      async get() { return null; },
      async put() {},
      async setAlarm(ts) { alarms.push(ts); },
      async deleteAlarm() { alarms.push(null); }
    }
  }, env);
  broadcaster._accepted = accepted;
  broadcaster._alarms = alarms;
  return broadcaster;
}

function makeSettingsDb(settings = {}, hiddenIds = []) {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          return { value: JSON.stringify({ jwt_secret: 'x'.repeat(40), ...settings }) };
        },
        async all() {
          if (String(sql).includes('is_hidden')) {
            return { results: hiddenIds.map(id => ({ id })) };
          }
          return { results: [] };
        },
        async run() { return { success: true }; }
      };
    }
  };
}

// --- Item 25: WSS schedule invalid values fail closed ---
test('strict WSS schedule fails closed on invalid enabled/hours', () => {
  const noon = Date.UTC(2026, 0, 1, 12);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'maybe' }, noon).active, false);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'maybe' }, noon).reason, 'wss_schedule_invalid');
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: 12 }, noon).active, false);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: { 12: true } }, noon).active, false);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: [12, 'x'] }, noon).active, false);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: [24] }, noon).active, false);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: 'garbage' }, noon).active, false);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: [12] }, noon).active, true);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: '12,13' }, noon).active, true);
  assert.equal(getStrictWssReportScheduleState({ wss_report_enabled: 'true', wss_report_hours: [] }, noon).active, false);
  assert.equal(isStrictWssReportConfigured({ wss_report_enabled: 'true', wss_report_hours: [] }), true); // valid empty = legacy auto+inactive
  assert.equal(isStrictWssReportConfigured({ wss_report_enabled: 'maybe' }), false);
});

test('agent config pins invalid schedule / connection_mode to HTTP', () => {
  const server = { collect_interval: 0, report_interval: 60, reset_day: 1, connection_mode: 'auto' };
  const bad = buildAgentConfig(server, { wss_report_enabled: 'maybe', wss_report_hours: [1] });
  assert.equal(bad.connection_mode, 'http');
  const empty = buildAgentConfig(server, { wss_report_enabled: 'true', wss_report_hours: [] });
  assert.equal(empty.connection_mode, 'auto'); // valid empty schedule, legacy semantics
  const good = buildAgentConfig(server, { wss_report_enabled: 'true', wss_report_hours: [1, 2] });
  assert.equal(good.connection_mode, 'auto');
  const badMode = buildAgentConfig(
    { ...server, connection_mode: 'carrier-pigeon' },
    { wss_report_enabled: 'true', wss_report_hours: [1] }
  );
  assert.equal(badMode.connection_mode, 'http');
});

// --- Item 19: broadcast whitelist ---
test('sanitizeBroadcastMetrics drops unknown and nested fields, caps strings', () => {
  const out = sanitizeBroadcastMetrics({
    cpu: 50,
    secret: 'nope',
    name: 'spoofed',
    price: 999,
    evil: { nested: 'x'.repeat(10000) },
    cpu_info: 'y'.repeat(5000),
    disk: { read_bps: 10, evil: 1 },
    gpu_info: ['a'.repeat(500)]
  });
  assert.equal(out.cpu, 50);
  assert.equal('secret' in out, false);
  assert.equal('name' in out, false);
  assert.equal('price' in out, false);
  assert.equal('evil' in out, false);
  assert.equal(out.cpu_info.length, 200);
  assert.equal(out.disk.read_bps, 10);
  assert.equal('evil' in out.disk, false);
  assert.ok(JSON.stringify(out).length < 8192);
});

test('normalizeMetricSamples whitelists and merges exact-duplicate timestamps', () => {
  const now = Date.now();
  const samples = normalizeMetricSamples({
    samples: [
      { ts: now, metrics: { cpu: 10, net_in_speed: 100, hacker: 'x' } },
      { ts: now, metrics: { cpu: 30, net_in_speed: 50 } },
      { ts: now + 500, metrics: { cpu: 40 } }
    ]
  });
  assert.equal(samples.length, 2);
  assert.equal(samples[0].metrics.cpu, 20); // avg policy, not silent drop
  assert.equal(samples[0].metrics.net_in_speed, 100); // max policy
  assert.equal('hacker' in samples[0].metrics, false);
  const report = getReportMetrics({ metrics: { cpu: 1, secret: 'x' } }, samples[1]);
  assert.equal('secret' in report, false);
  assert.equal(mergeDuplicateTimestampSamples(samples).length, 2);
});

test('HTTP history plan defers same-second writes and carries aggregate', () => {
  const id = 'do-test-server';
  const t = Date.UTC(2026, 0, 1, 0, 0, 10, 500);
  assert.equal(planHistoryWrite(id, t).write, true);
  recordHistoryWrite(id, Math.floor(t / 1000));
  assert.equal(planHistoryWrite(id, t + 100).write, false);
  deferHistoryAggregate(id, { max: { net_in_speed: 123 }, avg: {} });
  const next = planHistoryWrite(id, t + 2000);
  assert.equal(next.write, true);
  assert.equal(next.pendingAggregate.max.net_in_speed, 123);
});

// --- Item 1: hibernation accept + unauthenticated cleanup ---
test('agent socket uses hibernation accept with tag, no standard accept', () => {
  const broadcaster = makeBroadcaster([]);
  const server = makeSocket(null);
  let standardAccepted = false;
  server.accept = () => { standardAccepted = true; };
  const attachment = { kind: 'agent-report', authenticated: false, authDeadlineAt: Date.now() + 10000 };
  const ws = broadcaster._acceptAgentWebSocket(server, attachment);
  assert.equal(ws, server);
  assert.equal(standardAccepted, false);
  assert.deepEqual(broadcaster._accepted, [{ ws: server, tags: ['agent-report'] }]);
  assert.deepEqual(server.attachment, attachment);
});

test('unauthenticated agent sockets are swept by deadline, authenticated kept', () => {
  const now = Date.now();
  const expired = makeSocket({ kind: 'agent-report', authenticated: false, authDeadlineAt: now - 1 });
  const missing = makeSocket({ kind: 'agent-report', authenticated: false });
  const fresh = makeSocket({ kind: 'agent-report', authenticated: false, authDeadlineAt: now + 5000 });
  const authed = makeSocket({ kind: 'agent-report', authenticated: true, serverId: 's1' });
  const broadcaster = makeBroadcaster([expired, missing, fresh, authed]);
  assert.equal(broadcaster._sweepUnauthenticatedAgentSockets(now), 2);
  assert.equal(expired.closed[0].code, 1008);
  assert.equal(missing.closed.length, 1);
  assert.equal(fresh.closed.length, 0);
  assert.equal(authed.closed.length, 0);
});

test('agent message after auth deadline is rejected before processing', async () => {
  const broadcaster = makeBroadcaster([]);
  const ws = makeSocket({ kind: 'agent-report', authenticated: false, authDeadlineAt: Date.now() - 1 });
  await broadcaster._handleAgentReportMessage(ws, JSON.stringify({ metrics: { cpu: 1 } }), ws.attachment);
  assert.equal(ws.sent[0].code, 401);
  assert.equal(ws.closed.length, 1);
});

test('health counts hibernated agent sockets', async () => {
  const agent = makeSocket({ kind: 'agent-report', authenticated: true });
  const frontend = makeSocket({ kind: 'frontend', scope: 'all', serverIds: [] });
  const broadcaster = makeBroadcaster([agent, frontend]);
  const response = await broadcaster.fetch(new Request('http://internal/health'));
  const body = await response.json();
  assert.equal(body.agentSockets, 1);
  assert.equal(body.subscribers, 1);
  assert.equal(body.sockets, 2);
});

// --- Items 2 + 11: hidden leak + show_* projection ---
test('flush never delivers hidden servers to public, admin still receives', async () => {
  clearSiteSettingsCache();
  const pub = makeSocket({
    kind: 'frontend', scope: 'all', serverIds: ['visible-1', 'hidden-1'], canViewPrivate: false,
    show: { showPrice: true, showExpire: true, showTf: false, showThreeNet: false },
    showUpdatedAt: Date.now()
  });
  const admin = makeSocket({
    kind: 'frontend', scope: 'all', serverIds: ['visible-1', 'hidden-1'], canViewPrivate: true
  });
  const broadcaster = makeBroadcaster([pub, admin], {
    DB: makeSettingsDb({ is_public: 'true', show_tf: 'false', show_three_net_details: 'false' }, ['hidden-1'])
  });
  broadcaster.hiddenServerIds = new Set(['hidden-1']);
  broadcaster.hiddenLoadedAt = Date.now();
  broadcaster.pendingFrontendBroadcasts.set('hidden-1', {
    serverId: 'hidden-1', samples: [{ ts: 1, data: { cpu: 1, ping_ct: 9 } }]
  });
  broadcaster.pendingFrontendBroadcasts.set('visible-1', {
    serverId: 'visible-1',
    samples: [{ ts: 2, data: { cpu: 2, ping_ct: 9, net_rx_monthly: 5, price: 3 } }]
  });
  broadcaster.pendingFrontendBroadcastTs = Date.now();
  await broadcaster._flushFrontendBroadcastBatch();
  // Hidden set survives the flush (the old bug cleared it here).
  assert.equal(broadcaster.hiddenServerIds.has('hidden-1'), true);
  assert.equal(pub.sent.length, 1);
  assert.deepEqual(pub.sent[0].updates.map(u => u.serverId), ['visible-1']);
  const pubData = pub.sent[0].updates[0].samples[0].data;
  assert.equal('ping_ct' in pubData, false);
  assert.equal('net_rx_monthly' in pubData, false);
  assert.equal(admin.sent.length, 1);
  assert.deepEqual(
    admin.sent[0].updates.map(u => u.serverId).sort(),
    ['hidden-1', 'visible-1']
  );
});

test('broadcast fails closed for public while hidden state is unknown', () => {
  const pub = makeSocket({ kind: 'frontend', scope: 'all', serverIds: ['s1'], canViewPrivate: false });
  const admin = makeSocket({ kind: 'frontend', scope: 'all', serverIds: ['s1'], canViewPrivate: true });
  const broadcaster = makeBroadcaster([pub, admin], { DB: {} });
  broadcaster._broadcastBatch([{ serverId: 's1', samples: [{ ts: 1, data: { cpu: 1 } }] }], Date.now());
  assert.equal(pub.sent.length, 0);
  assert.equal(admin.sent.length, 1);
});

test('latest-report-updates filters hidden and show groups unless private', async () => {
  clearSiteSettingsCache();
  const broadcaster = makeBroadcaster([], {
    DB: makeSettingsDb({ show_three_net_details: 'false', show_tf: 'true' }, ['hidden-1'])
  });
  broadcaster._cacheLatestReportUpdates([
    { serverId: 'hidden-1', samples: [{ ts: 1, data: { cpu: 1 } }] },
    { serverId: 'visible-1', samples: [{ ts: 2, data: { cpu: 2, ping_ct: 7, secret: 'x' } }] }
  ], Date.now());

  const pubResponse = await broadcaster.fetch(new Request('http://internal/latest-report-updates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverIds: ['hidden-1', 'visible-1'] })
  }));
  const pub = await pubResponse.json();
  assert.deepEqual(pub.updates.map(u => u.serverId), ['visible-1']);
  assert.equal('ping_ct' in pub.updates[0].samples[0].data, false);
  assert.equal('secret' in pub.updates[0].samples[0].data, false);

  const adminResponse = await broadcaster.fetch(new Request('http://internal/latest-report-updates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverIds: ['hidden-1', 'visible-1'], canViewPrivate: true })
  }));
  const admin = await adminResponse.json();
  assert.deepEqual(admin.updates.map(u => u.serverId).sort(), ['hidden-1', 'visible-1']);
});

// --- Items 9 + 13: rate limits, revalidation, expiry ---
test('connect rate cap returns retry-after seconds', () => {
  const broadcaster = makeBroadcaster([]);
  const now = Date.now();
  assert.equal(broadcaster._checkConnectRate('frontend', '1.2.3.4', 2, now), 0);
  assert.equal(broadcaster._checkConnectRate('frontend', '1.2.3.4', 2, now), 0);
  assert.ok(broadcaster._checkConnectRate('frontend', '1.2.3.4', 2, now) >= 1);
  assert.equal(broadcaster._checkConnectRate('frontend', '5.6.7.8', 2, now), 0);
});

test('subscribe rate limit closes with 1013 and retry hint', async () => {
  clearSiteSettingsCache();
  const ws = makeSocket({
    kind: 'frontend', scope: 'all', serverIds: [], canViewPrivate: true,
    authKind: 'jwt', authEpoch: '1', lastAuthCheckAt: Date.now(),
    subscribeWindowStart: Date.now(), subscribeCount: 30,
    lastSubscribeAt: Date.now() - 1000
  });
  const broadcaster = makeBroadcaster([ws], { DB: makeSettingsDb({ token_version: '1' }) });
  await broadcaster.webSocketMessage(ws, JSON.stringify({ type: 'subscribe', scope: 'all', ids: [] }));
  assert.equal(ws.closed[0].code, 1013);
  assert.match(ws.closed[0].reason, /retry-after=/);
  assert.equal(ws.sent[0].code, 429);
  assert.ok(ws.sent[0].retryAfterSeconds >= 1);
});

test('private socket is revoked when token_version rotates', async () => {
  clearSiteSettingsCache();
  const ws = makeSocket({
    kind: 'frontend', scope: 'all', serverIds: [], canViewPrivate: true,
    authKind: 'jwt', authEpoch: '1', lastAuthCheckAt: 0
  });
  const broadcaster = makeBroadcaster([ws], {
    DB: makeSettingsDb({ token_version: '2', is_public: 'true' })
  });
  const result = await broadcaster._revalidateFrontendSocket(ws, ws.attachment, { force: true });
  assert.equal(result, null);
  assert.equal(ws.closed[0].code, 1008);
  assert.equal(ws.closed[0].reason, 'auth_revoked');
});

test('public socket is revoked when site goes private; expired socket closed', async () => {
  clearSiteSettingsCache();
  const pub = makeSocket({
    kind: 'frontend', scope: 'all', serverIds: [], canViewPrivate: false,
    authKind: 'public', lastAuthCheckAt: 0
  });
  const broadcaster = makeBroadcaster([pub], {
    DB: makeSettingsDb({ is_public: 'false' })
  });
  assert.equal(await broadcaster._revalidateFrontendSocket(pub, pub.attachment, { force: true }), null);
  assert.equal(pub.closed[0].reason, 'auth_revoked');

  const expired = makeSocket({
    kind: 'frontend', scope: 'all', serverIds: ['s1'], canViewPrivate: true,
    expiresAt: Date.now() - 1
  });
  const broadcaster2 = makeBroadcaster([expired]);
  broadcaster2.hiddenLoadedAt = Date.now();
  broadcaster2._broadcastBatch([{ serverId: 's1', samples: [{ ts: 1, data: { cpu: 1 } }] }], Date.now());
  assert.equal(expired.sent.length, 0);
  assert.equal(expired.closed[0].code, 1001);
});

// --- Item 19: DO history same-second deferral ---
test('DO history write defers same-second sample instead of colliding', async () => {
  const saved = [];
  const db = {
    prepare() {
      return {
        bind(...args) {
          return { async run() { saved.push(args); return { meta: { changes: 1 } }; } };
        }
      };
    }
  };
  const broadcaster = makeBroadcaster([], { DB: db });
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  let attachment = { reportIntervalMs: 1000, lastD1WriteTs: now - 2000, lastHistorySecond: now / 1000 };
  const ws = makeSocket(attachment);
  const deferred = await broadcaster._persistAgentHistoryIfDue(ws, attachment, {
    serverId: 's1', historyPartitionId: 42, metrics: { cpu: 10 },
    regionCode: '', timestamp: now + 400, agentVersion: 't', reportIntervalMs: 1000
  });
  assert.equal(deferred.persisted, false);
  assert.equal(deferred.deferredSameSecond, true);
  assert.equal(saved.length, 0);
  // Aggregate is retained for the next write, not dropped.
  assert.ok(broadcaster.agentHistoryWrites.get('s1').pendingHistoryAggregate);
});

test('authenticated agent context reuses fresh attachment without DB lookup', async () => {
  const broadcaster = makeBroadcaster([], {
    DB: { prepare() { throw new Error('DB must not be queried'); } }
  });
  const ws = makeSocket({});
  const attachment = {
    kind: 'agent-report', authenticated: true, serverId: 's1',
    historyPartitionId: 42, serverCheckedAt: Date.now(),
    authenticatedAt: Date.now(), reportIntervalMs: 60000, wssReportIntervalMs: 2000
  };
  const context = await broadcaster._resolveAgentContext(ws, attachment, { id: 's1' });
  assert.equal(context.serverId, 's1');
  assert.equal(context.historyPartitionId, 42);
  assert.ok(context.attachment.expiresAt > Date.now());
});

test('sanitizeBroadcastMetrics bounds timestamp-like strings', () => {
  const out = sanitizeBroadcastMetrics({ cpu: 1, timestamp: 'x'.repeat(100000), ping: '999999999' });
  assert.equal('timestamp' in out, false);
  assert.ok(out.ping <= 4102444800000);
});
