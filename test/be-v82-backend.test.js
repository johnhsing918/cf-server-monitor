import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { Miniflare } from 'miniflare';

import {
  loadSiteSettings, saveSiteOptions, saveAppearanceOptions,
  clearSiteSettingsCache, clearAppearanceSettingsCache, setSettingsRootSecret
} from '../src/utils/settings.js';
import {
  reserveAuthAttempts, verifyAgentSecret, setLegacyAgentSecretEnabled,
  perServerAgentSecret, isAdminWriteOriginAllowed
} from '../src/utils/security.js';
import { validateCredentials, hashAppPassword, verifyAppPasswordAccess } from '../src/middleware/auth.js';
import { projectShowFields } from '../src/handlers/dashboard.js';
import { buildCspHeader } from '../src/utils/csp.js';
import { billingPeriodKey, reconcileMonthlyUsage } from '../src/utils/traffic.js';
import worker from '../src/index.js';

const miniflare = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("OK"); } }',
  d1Databases: { DB: 'be-v82-backend-test' }
});
const db = await miniflare.getD1Database('DB');
await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)').run();
after(async () => { await miniflare.dispose(); });

const ENV = { API_SECRET: 'be-test-root-secret-value' };

async function seedSite(obj) {
  await db.prepare('DELETE FROM settings').run();
  if (obj !== null) {
    await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .bind('site_options', typeof obj === 'string' ? obj : JSON.stringify(obj)).run();
  }
  clearSiteSettingsCache();
  clearAppearanceSettingsCache();
}

test('missing/corrupt settings fail closed, stored public preserved', async () => {
  await seedSite(null);
  let sys = await loadSiteSettings(db, { env: ENV });
  assert.equal(sys.is_public, 'false');
  assert.equal(sys._settings_degraded, true);

  await seedSite('{corrupt');
  sys = await loadSiteSettings(db, { env: ENV });
  assert.equal(sys.is_public, 'false');
  assert.equal(sys._settings_corrupt, true);
  const row = await db.prepare("SELECT value FROM settings WHERE key='site_options'").first();
  assert.equal(row.value, '{corrupt', 'corrupt row must not be overwritten');

  await seedSite({ is_public: 'true', show_price: 'true', jwt_secret: 'x'.repeat(40) });
  sys = await loadSiteSettings(db, { env: ENV });
  assert.equal(sys.is_public, 'true');
  assert.equal(sys.show_tf, 'false', 'absent show_* fails closed');
});

test('atomic partial saves merge and bump epoch; appearance partial keeps fields', async () => {
  await seedSite({ is_public: 'true', jwt_secret: 'x'.repeat(40), site_title: 'keep' });
  await saveSiteOptions(db, { show_price: 'true' }, { env: ENV });
  await saveSiteOptions(db, { show_expire: 'true' }, { env: ENV });
  const row = await db.prepare("SELECT value FROM settings WHERE key='site_options'").first();
  const stored = JSON.parse(row.value);
  assert.equal(stored.is_public, 'true');
  assert.equal(stored.show_price, 'true');
  assert.equal(stored.show_expire, 'true');
  const version = await db.prepare("SELECT value FROM settings WHERE key='settings_version'").first();
  assert.equal(version.value, '2');

  await db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    .bind('appearance_options', JSON.stringify({ custom_head: '<x>', site_title: 'Old' })).run();
  await saveAppearanceOptions(db, { site_title: 'New' });
  const app = JSON.parse((await db.prepare(
    "SELECT value FROM settings WHERE key='appearance_options'").first()).value);
  assert.equal(app.site_title, 'New');
  assert.equal(app.custom_head, '<x>', 'partial appearance save must not clear fields');
});

test('secret settings encrypt at rest and decrypt on load', async () => {
  setSettingsRootSecret(ENV.API_SECRET);
  await seedSite({ jwt_secret: 'x'.repeat(40) });
  await saveSiteOptions(db, { tg_bot_token: 'plain-token-value' }, { env: ENV });
  const stored = JSON.parse((await db.prepare(
    "SELECT value FROM settings WHERE key='site_options'").first()).value);
  assert.ok(stored.tg_bot_token.startsWith('enc:v1:'));
  assert.equal(stored.tg_bot_token.includes('plain-token-value'), false);
  clearSiteSettingsCache();
  const sys = await loadSiteSettings(db, { env: ENV });
  assert.equal(sys.tg_bot_token, 'plain-token-value');
});

test('login reservation is atomic across scopes', async () => {
  await db.prepare('DROP TABLE IF EXISTS auth_rate_limits').run();
  const entries = [{ scope: 'be:a', limit: 2 }, { scope: 'be:global', limit: 3 }];
  assert.equal((await reserveAuthAttempts(db, entries, 60000)).allowed, true);
  assert.equal((await reserveAuthAttempts(db, entries, 60000)).allowed, true);
  assert.equal((await reserveAuthAttempts(db, entries, 60000)).allowed, false);
});

test('API_SECRET is not a login credential without admin password', async () => {
  const result = await validateCredentials('admin', ENV.API_SECRET, ENV, { username: 'admin' });
  assert.equal(result.valid, false);
  assert.equal(result.setupRequired, true);
});

test('legacy agent secret flag gates global secret only', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  setLegacyAgentSecretEnabled('true');
  assert.equal(verifyAgentSecret(ENV, id, ENV.API_SECRET), true);
  setLegacyAgentSecretEnabled('false');
  assert.equal(verifyAgentSecret(ENV, id, ENV.API_SECRET), false);
  assert.equal(verifyAgentSecret(ENV, id, perServerAgentSecret(ENV, id)), true);
  setLegacyAgentSecretEnabled('true');
});

test('app password slow hash verifies', async () => {
  const stored = await hashAppPassword('app-pass-0123456789');
  assert.ok(stored.startsWith('app1$pbkdf2_sha256$'));
  const req = new Request('https://example.com/', {
    headers: { 'X-App-Password': 'app-pass-0123456789' }
  });
  assert.equal(await verifyAppPasswordAccess(req, { app_password: stored }), true);
});

test('show_* projection strips hidden categories', () => {
  const item = {
    price: '1', expire_date: '2027-01-01', net_rx_monthly: 5,
    ping_ct: 10, loss_ct: 0, cpu: 1
  };
  projectShowFields(item, {
    show_price: 'false', show_expire: 'false',
    show_tf: 'false', show_three_net_details: 'false'
  }, false);
  assert.deepEqual(Object.keys(item), ['cpu']);
});

test('CSP script-src has no unsafe-inline; origin check rejects cross-site', () => {
  const csp = buildCspHeader({});
  const scriptSrc = csp.split(';').find(d => d.startsWith('script-src '));
  assert.equal(scriptSrc.includes('unsafe-inline'), false);
  const cross = new Request('https://example.com/admin/api', {
    method: 'POST', headers: { Origin: 'https://evil.example' }
  });
  assert.equal(isAdminWriteOriginAllowed(cross, []), false);
  const same = new Request('https://example.com/admin/api', {
    method: 'POST', headers: { Origin: 'https://example.com' }
  });
  assert.equal(isAdminWriteOriginAllowed(same, []), true);
});

test('monthly traffic reconciliation handles boundary phase', () => {
  assert.equal(billingPeriodKey(1, Date.UTC(2026, 0, 15)), '2026-01-01');
  assert.equal(billingPeriodKey(15, Date.UTC(2026, 0, 10)), '2025-12-15');
  const prev = { period: '2025-12-01', rx: 1000, tx: 500, baseRx: 0, baseTx: 0 };
  // Agent has not reset yet at the new period: baseline, no double count.
  let out = reconcileMonthlyUsage({
    reportedRx: 1010, reportedTx: 505, previous: prev, resetDay: 1,
    now: Date.UTC(2026, 0, 1, 1)
  });
  assert.equal(out.rx, 0);
  assert.equal(out.source, 'reconciled');
  // Agent reset catches up: baseline clears.
  out = reconcileMonthlyUsage({
    reportedRx: 20, reportedTx: 5,
    previous: { period: out.period, rx: 1010, tx: 505, baseRx: out.baseRx, baseTx: out.baseTx },
    resetDay: 1, now: Date.UTC(2026, 0, 2)
  });
  assert.equal(out.rx, 20);
  assert.equal(out.source, 'agent');
});

test('backup asset HEAD/Range reads only overlapping chunks', async () => {
  await db.prepare(`CREATE TABLE IF NOT EXISTS backup_assets
    (path TEXT, idx INTEGER, content_type TEXT, data TEXT)`).run();
  await db.prepare('DELETE FROM backup_assets').run();
  const payload = Buffer.from('0123456789abcdef'.repeat(100));
  const b64 = payload.toString('base64');
  const half = Math.floor(b64.length / 2 / 4) * 4;
  await db.prepare('INSERT INTO backup_assets VALUES (?, ?, ?, ?)')
    .bind('/koala/splash.mp4', 0, 'video/mp4', b64.slice(0, half)).run();
  await db.prepare('INSERT INTO backup_assets VALUES (?, ?, ?, ?)')
    .bind('/koala/splash.mp4', 1, 'video/mp4', b64.slice(half)).run();
  const env = { DB: db, API_SECRET: ENV.API_SECRET };

  const head = await worker.fetch(
    new Request('https://example.com/koala/splash.mp4', { method: 'HEAD' }), env, {});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(payload.length));
  assert.equal(await head.text(), '');

  const range = await worker.fetch(new Request('https://example.com/koala/splash.mp4', {
    headers: { Range: 'bytes=10-19' }
  }), env, {});
  assert.equal(range.status, 206);
  assert.equal(await range.text(), payload.subarray(10, 20).toString());

  const suffix = await worker.fetch(new Request('https://example.com/koala/splash.mp4', {
    headers: { Range: 'bytes=-4' }
  }), env, {});
  assert.equal(await suffix.text(), payload.subarray(-4).toString());
});

// --- Integration fixes (post-workstream) ---
import { readFileSync } from 'node:fs';
import { getStrictWssReportScheduleState } from '../src/utils/agentConfig.js';
import { saveMetricsHistory } from '../src/database/schema.js';
import { createHistoryTableSql } from '../src/utils/historyFields.js';
import { handleUpdate } from '../src/handlers/update.js';
import { serveFrontend } from '../src/handlers/frontend.js';
import { autoDiscoveryAgentSecret } from '../src/utils/security.js';
import { clearServerDetailCache } from '../src/utils/cache.js';

test('integration: invalid wss/show settings preserved, strict layer fails closed', async () => {
  await seedSite({
    is_public: 'true', jwt_secret: 'x'.repeat(40),
    wss_report_enabled: 'maybe', wss_report_hours: { 12: true },
    show_three_net_details: 'perhaps'
  });
  const sys = await loadSiteSettings(db, { env: ENV });
  assert.equal(sys.wss_report_enabled, 'maybe');
  assert.equal(sys.wss_report_hours, '__invalid__');
  assert.equal(sys.show_three_net_details, 'perhaps');
  assert.equal(getStrictWssReportScheduleState(sys).valid, false);
  assert.equal(getStrictWssReportScheduleState(sys).active, false);

  await seedSite({
    is_public: 'true', jwt_secret: 'x'.repeat(40),
    wss_report_enabled: 'true', wss_report_hours: [1, 2],
    show_three_net_details: 'true',
    legacy_agent_secret_enabled: 'false', notify_role: 'secondary'
  });
  const valid = await loadSiteSettings(db, { env: ENV });
  assert.equal(valid.wss_report_enabled, 'true');
  assert.deepEqual(valid.wss_report_hours, [1, 2]);
  assert.equal(valid.show_three_net_details, 'true');
  assert.equal(valid.legacy_agent_secret_enabled, 'false');
  assert.equal(valid.notify_role, 'secondary');
  setLegacyAgentSecretEnabled('true');
});

test('integration: saveMetricsHistory merges same-second conflict and returns result', async () => {
  await db.prepare('DROP TABLE IF EXISTS metrics_history').run();
  await db.prepare(createHistoryTableSql()).run();
  const ts = Date.UTC(2026, 0, 1, 0, 0, 10);
  const first = await saveMetricsHistory(db, 'srv-1', 7,
    { cpu: 10, net_in_speed: 100, ping_ct: 20, loss_ct: 0, os: 'debian' }, 'TW', ts, '1.0');
  assert.equal(first.success, true);
  const second = await saveMetricsHistory(db, 'srv-1', 7,
    { cpu: 30, net_in_speed: 50, ping_ct: 40, loss_ct: 10, os: '' }, 'TW', ts + 400, '1.0');
  assert.equal(second.success, true);
  const rows = (await db.prepare('SELECT * FROM metrics_history').all()).results;
  assert.equal(rows.length, 1, 'same second merges into one row');
  assert.equal(rows[0].cpu, 20, 'cpu averaged');
  assert.equal(rows[0].net_in_speed, 100, 'rate maxed');
  assert.equal(rows[0].ping_ct, 30, 'ping averaged');
  assert.equal(rows[0].loss_ct, 5, 'loss averaged');
  assert.equal(rows[0].os, 'debian', 'latest non-empty text kept');
});

test('integration: /update header pre-auth rejects before body parse or DB', async () => {
  clearServerDetailCache();
  let dbQueries = 0;
  const countingDb = {
    prepare() {
      dbQueries++;
      return {
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() { return { success: true }; }
      };
    }
  };
  const env = { DB: countingDb, API_SECRET: ENV.API_SECRET };
  const ctx = { waitUntil() {} };

  // Wrong header secret + invalid JSON body: 401, body never parsed, no DB.
  const rejected = await handleUpdate(new Request('https://example.com/update', {
    method: 'POST',
    headers: { 'X-Agent-Id': 'srv-1', 'X-Agent-Secret': 'wrong-secret', 'CF-Connecting-IP': '203.0.113.9' },
    body: 'not json{{{'
  }), env, ctx);
  assert.equal(rejected.status, 401);
  assert.equal(dbQueries, 0);

  // Correct per-server header secret, no body secret: passes auth and
  // reaches the server lookup (404 for the unknown server).
  const accepted = await handleUpdate(new Request('https://example.com/update', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Agent-Id': 'srv-1',
      'X-Agent-Secret': perServerAgentSecret(env, 'srv-1'),
      'CF-Connecting-IP': '203.0.113.9'
    },
    body: JSON.stringify({ id: 'srv-1', metrics: { cpu: 1 } })
  }), env, ctx);
  assert.equal(accepted.status, 404);
  assert.ok(dbQueries > 0);

  // Legacy body-secret protocol still authenticates.
  clearServerDetailCache();
  const legacy = await handleUpdate(new Request('https://example.com/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
    body: JSON.stringify({ id: 'srv-1', secret: perServerAgentSecret(env, 'srv-1'), metrics: { cpu: 1 } })
  }), env, ctx);
  assert.equal(legacy.status, 404);
});

test('integration: auto-discovery derived secret only works for empty id', () => {
  setLegacyAgentSecretEnabled('false');
  try {
    const secret = autoDiscoveryAgentSecret(ENV);
    assert.ok(secret);
    assert.equal(verifyAgentSecret(ENV, '', secret), true);
    assert.equal(verifyAgentSecret(ENV, 'srv-1', secret), false);
    assert.equal(verifyAgentSecret(ENV, '', ENV.API_SECRET), false);
  } finally {
    setLegacyAgentSecretEnabled('true');
  }
});

test('integration: theme SRI mismatch rejects, match serves', async () => {
  const html = '<html><head><title>t</title></head><body>theme</body></html>';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html));
  const sri = 'sha256-' + Buffer.from(digest).toString('base64');
  const settings = {
    theme_url: 'https://github.com/owner/repo/tree/' + 'a'.repeat(40),
    site_title: 'T'
  };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(html, { status: 200 });
  try {
    const ok = await serveFrontend(
      new Request('https://example.com/'), { DB: db }, { ...settings, theme_sri: sri });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /theme/);

    const bad = await serveFrontend(
      new Request('https://example.com/'), { DB: db },
      { ...settings, theme_sri: 'sha256-' + Buffer.alloc(32, 1).toString('base64') });
    assert.equal(bad.status, 502, 'SRI mismatch must not serve the theme');
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('integration: dashboard passes canViewPrivate to DO latest-report-updates', () => {
  const source = readFileSync(new URL('../src/handlers/dashboard.js', import.meta.url), 'utf8');
  assert.match(source, /canViewPrivate: canViewPrivate === true/);
  const updateSource = readFileSync(new URL('../src/handlers/update.js', import.meta.url), 'utf8');
  assert.doesNotMatch(updateSource, /hasAppPasswordAccess/);
  assert.match(updateSource, /await verifyAppPasswordAccess\(request, settings\)/);
});
