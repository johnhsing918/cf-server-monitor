import {
  DEFAULT_SITE_TITLE,
  JWT_SECRET_MIN_LENGTH,
  SITE_SETTINGS_CACHE_TTL_MS
} from './config.js';
import { normalizePct } from './traffic.js';
import {
  decryptSecretValue,
  encryptSecretValue,
  isEncryptedSecret,
  setLegacyAgentSecretEnabled
} from './security.js';
import {
  AUTO_LANGUAGE,
  DEFAULT_NOTIFICATION_LANGUAGE,
  normalizeLanguagePreference,
  normalizeNotificationLanguagePreference
} from '../shared/languages.js';

export const APPEARANCE_FIELDS = ['site_title', 'custom_bg', 'custom_bg_mobile', 'favicon', 'custom_head', 'custom_script', 'csp_static', 'csp_api', 'display_mode', 'preferred_theme', 'default_language', 'theme_options'];

export const SITE_FIELDS = ['auto_discovery', 'is_public', 'show_price', 'show_expire', 'show_tf', 'show_three_net_details', 'wss_report_enabled', 'wss_report_hours', 'frontend_ws_timeout_minutes', 'long_history_points', 'tg_notify', 'tg_bot_token', 'tg_chat_id', 'notification_timezone', 'notification_language', 'expire_notification_time', 'notification_webhook_enabled', 'notification_webhook_url', 'notification_webhook_method', 'notification_webhook_format', 'notification_webhook_headers', 'notification_webhook_body', 'notification_template', 'turnstile_enabled', 'turnstile_login_enabled', 'turnstile_site_key', 'turnstile_secret_key', 'jwt_secret', 'username', 'password', 'cloudflare_account_id', 'cloudflare_token', 'custom_ct', 'custom_cu', 'custom_cm', 'custom_bd', 'node_1', 'node_2', 'node_3', 'node_4', 'custom_ct_name', 'custom_cu_name', 'custom_cm_name', 'custom_bd_name', 'node_1_name', 'node_2_name', 'node_3_name', 'node_4_name', 'expire_reminder', 'resource_alert_rules', 'traffic_alert_threshold', 'theme_url', 'servers_optimized', 'ua', 'app_password', 'token_version',
  'legacy_agent_secret_enabled', 'notify_role', 'theme_sri'];

// 导出/导入服务器时一并迁移站点与外观设置。备份文件会被下载、转发、存档，
// 因此所有凭据/密钥类字段一律既不导出也不导入（v81 residual）：
// - username/password/jwt_secret/token_version：覆盖后旧凭据失效，当前登录会被强制退出
// - turnstile_*：站点密钥绑定域名白名单，覆盖后未加白的新域名会直接不可访问
// - tg_bot_token：Telegram bot token，同时也是 SMTP 渠道的 smtp://user:pass@host
//   目标串（内含邮箱密码）；tg_chat_id 为目标会话标识，一并排除
// - notification_webhook_url/headers/body：URL 常内嵌 token，headers 含鉴权头，
//   body 模板可能硬编码密钥；enabled/method/format 等非密偏好保留
// - cloudflare_account_id/cloudflare_token：Cloudflare 账号与 API token
// - ua：自定义 UA 通常配套域名防护规则，覆盖后上报全部失败，机器全部掉线
// - app_password：第三方 App 的共享口令，覆盖后旧口令立即失效、新口令扩散到别的站点
// - custom_head/custom_script：可执行代码且可能内嵌密钥，导入即持久化 XSS 面
// - resource_alert_rules：规则里存的是服务器 ID，跨站点覆盖后 ID 对不上
// - csp_static/csp_api：CSP 白名单按域名配置，跨站点覆盖会拦掉本站静态资源与接口
// - servers_optimized：历史分区迁移完成标记，跨库覆盖会让目标库重排 history_partition_id
// 迁移后需在目标站重新填写上述凭据。白名单显式枚举：新增 SITE_FIELDS/APPEARANCE_FIELDS
// 字段不会自动进入备份，必须在此显式加入（测试断言白名单与排除表恰好划分全集）。
export const SETTINGS_EXCLUDED_FIELDS = [
  'username',
  'password',
  'jwt_secret',
  'token_version',
  'turnstile_enabled',
  'turnstile_login_enabled',
  'turnstile_site_key',
  'turnstile_secret_key',
  'tg_bot_token',
  'tg_chat_id',
  'notification_webhook_url',
  'notification_webhook_headers',
  'notification_webhook_body',
  'cloudflare_account_id',
  'cloudflare_token',
  'ua',
  'app_password',
  'custom_head',
  'custom_script',
  'resource_alert_rules',
  'csp_static',
  'csp_api',
  'servers_optimized',
  'legacy_agent_secret_enabled',
  'notify_role',
  'theme_sri'
];

export const IMPORTABLE_SITE_FIELDS = [
  'auto_discovery', 'is_public', 'show_price', 'show_expire', 'show_tf',
  'show_three_net_details', 'wss_report_enabled', 'wss_report_hours',
  'frontend_ws_timeout_minutes', 'long_history_points', 'tg_notify',
  'notification_timezone', 'notification_language', 'expire_notification_time',
  'notification_webhook_enabled', 'notification_webhook_method',
  'notification_webhook_format', 'notification_template',
  'custom_ct', 'custom_cu', 'custom_cm', 'custom_bd',
  'node_1', 'node_2', 'node_3', 'node_4',
  'custom_ct_name', 'custom_cu_name', 'custom_cm_name', 'custom_bd_name',
  'node_1_name', 'node_2_name', 'node_3_name', 'node_4_name',
  'expire_reminder', 'traffic_alert_threshold', 'theme_url'
];
export const IMPORTABLE_APPEARANCE_FIELDS = [
  'site_title', 'custom_bg', 'custom_bg_mobile', 'favicon',
  'display_mode', 'preferred_theme', 'default_language', 'theme_options'
];

export const DEFAULT_USER_AGENT = 'cfsm';
export const USER_AGENT_MAX_LENGTH = 100;
export const APP_PASSWORD_MIN_LENGTH = 16;
export const APP_PASSWORD_MAX_LENGTH = 32;
export const TG_NOTIFY_MINUTES_MIN = 2;
export const TG_NOTIFY_MINUTES_MAX = 30;
export const TG_NOTIFY_LEGACY_TRUE_MINUTES = 5;
export const EXPIRE_REMINDER_DAYS_MAX = 365;
export const LONG_HISTORY_POINT_OPTIONS = [60, 120, 180, 240];
export const DEFAULT_LONG_HISTORY_POINTS = 120;
export const FRONTEND_WS_TIMEOUT_MINUTES_MAX = 1440;
export const DEFAULT_NOTIFICATION_TIMEZONE = 'UTC';
export { DEFAULT_NOTIFICATION_LANGUAGE };
export const DEFAULT_EXPIRE_NOTIFICATION_TIME = '12';
export const ALL_WSS_REPORT_HOURS = Object.freeze(Array.from({ length: 24 }, (_, hour) => hour));
export const RESOURCE_ALERT_WINDOW_MIN = 5;
export const RESOURCE_ALERT_WINDOW_MAX = 10;
export const RESOURCE_ALERT_MODE_CONTINUOUS = 'continuous';
export const RESOURCE_ALERT_MODE_AVERAGE = 'average';
export const RESOURCE_ALERT_RULES_MAX = 20;
export const DEFAULT_NOTIFICATION_TEMPLATE = '{{emoji}}【CF Server Monitor】{{event}}\n\n{{message}}\n\n{{time}}';
export const DEFAULT_NOTIFICATION_WEBHOOK_BODY = '{\n  "title": "{{emoji}} {{event}}",\n  "content": "{{notification}}"\n}';
const LEGACY_DEFAULT_NOTIFICATION_TEMPLATES = [
  '{{emoji}}【CF Server Monitor】{{event}}\n\n{{message}}\n\n时间: {{time}}',
  '{{emoji}}【CF Server Monitor】{{event}}\n服务器: {{client}}\n详情:\n{{message}}\n时间: {{time}}',
  '事件: {{event}}\n服务名: {{client}}\n消息: {{message}}\n时间: {{time}}',
  '【CF Server Monitor】{{event}}\n服务器: {{client}}\n数量: {{count}}\n详情:\n{{message}}\n时间: {{time}}',
  '{{emoji}}【CF Server Monitor】{{event}}\n服务器: {{client}}\n数量: {{count}}\n详情:\n{{message}}\n时间: {{time}}'
];
const LEGACY_DEFAULT_NOTIFICATION_WEBHOOK_BODIES = [
  '{\n  "event": "{{event}}",\n  "client": "{{client}}",\n  "message": "{{message}}",\n  "time": "{{time}}"\n}',
  '{\n  "title": "{{title}}",\n  "event": "{{event}}",\n  "client": "{{client}}",\n  "clients": "{{clients}}",\n  "count": "{{count}}",\n  "message": "{{message}}",\n  "notification": "{{notification}}",\n  "time": "{{time}}"\n}',
  '{\n  "title": "{{event}}",\n  "content": "{{notification}}"\n}'
];
export const NOTIFICATION_WEBHOOK_METHODS = ['GET', 'POST'];
export const NOTIFICATION_WEBHOOK_FORMATS = ['json', 'form', 'text'];
export const RESOURCE_ALERT_METRIC_CPU = 'cpu';
export const RESOURCE_ALERT_METRIC_RAM = 'ram';
export const RESOURCE_ALERT_METRIC_DISK = 'disk';
export const RESOURCE_ALERT_METRIC_NET_IN = 'netIn';
export const RESOURCE_ALERT_METRIC_NET_OUT = 'netOut';
export const RESOURCE_ALERT_METRIC_TCP_CONN = 'tcpConn';
export const RESOURCE_ALERT_METRIC_UDP_CONN = 'udpConn';
export const RESOURCE_ALERT_METRICS = [
  RESOURCE_ALERT_METRIC_CPU,
  RESOURCE_ALERT_METRIC_RAM,
  RESOURCE_ALERT_METRIC_DISK,
  RESOURCE_ALERT_METRIC_NET_IN,
  RESOURCE_ALERT_METRIC_NET_OUT,
  RESOURCE_ALERT_METRIC_TCP_CONN,
  RESOURCE_ALERT_METRIC_UDP_CONN
];
// 连接数类指标的阈值是绝对数量，不是百分比或 Mbps。
const RESOURCE_ALERT_CONNECTION_METRICS = [
  RESOURCE_ALERT_METRIC_TCP_CONN,
  RESOURCE_ALERT_METRIC_UDP_CONN
];
const RESOURCE_ALERT_CONNECTION_THRESHOLD_MAX = 10000000;
const BYTES_PER_MEGABIT = 1000 * 1000 / 8;
let cachedSiteSettings = null;
let siteSettingsCacheExpiry = 0;
// Settings epoch (#12): every settings write bumps the settings_version row
// in the same statement; isolates that ask for an epoch check compare it at
// most every 2s, so revocation / password / public-toggle changes land
// across isolates in ~2s instead of waiting out the 120s cache TTL.
let cachedSettingsVersion = null;
let lastEpochCheckAt = 0;
const EPOCH_CHECK_INTERVAL_MS = 2000;
// Root for settings-secret encryption; registered by the Worker entry from
// env.API_SECRET (never persisted). Isolates that never see it (DO) simply
// cannot decrypt third-party tokens and fail closed on those fields.
let settingsRootSecret = '';
export function setSettingsRootSecret(root) {
  if (typeof root === 'string' && root) settingsRootSecret = root;
}
export const ENCRYPTED_SETTING_FIELDS = ['tg_bot_token', 'turnstile_secret_key',
  'cloudflare_token', 'notification_webhook_url', 'notification_webhook_headers',
  'notification_webhook_body'];
async function readSettingsVersion(db) {
  const row = await db.prepare(
    "SELECT value FROM settings WHERE key = 'settings_version'").first();
  return row && row.value !== undefined ? String(row.value) : '';
}
export async function bumpSettingsVersionStatement(db) {
  return db.prepare(
    `INSERT INTO settings (key, value) VALUES ('settings_version', '1')
     ON CONFLICT(key) DO UPDATE SET value =
       CAST(COALESCE(CAST(value AS INTEGER), 0) + 1 AS TEXT)`);
}
let cachedAppearanceOptions = null;
let appearanceOptionsCacheExpiry = 0;

const defaults = {
  site_title: DEFAULT_SITE_TITLE,
  custom_bg: '',
  custom_bg_mobile: '',
  favicon: '',
  custom_head: '',
  custom_script: '',
  csp_static: '',
  csp_api: '',
  display_mode: 'ring',
  preferred_theme: 'auto',
  default_language: 'auto',
  theme_options: {},
  auto_discovery: 'false',
  is_public: 'true',
  show_price: 'true',
  show_expire: 'true',
  show_tf: 'true',
  show_three_net_details: 'true',
  wss_report_enabled: 'true',
  wss_report_hours: [...ALL_WSS_REPORT_HOURS],
  frontend_ws_timeout_minutes: '0',
  long_history_points: String(DEFAULT_LONG_HISTORY_POINTS),
  tg_notify: '0',
  tg_bot_token: '',
  tg_chat_id: '',
  notification_timezone: DEFAULT_NOTIFICATION_TIMEZONE,
  notification_language: DEFAULT_NOTIFICATION_LANGUAGE,
  expire_notification_time: DEFAULT_EXPIRE_NOTIFICATION_TIME,
  notification_webhook_enabled: 'false',
  notification_webhook_url: '',
  notification_webhook_method: 'POST',
  notification_webhook_format: 'json',
  notification_webhook_headers: '',
  notification_webhook_body: DEFAULT_NOTIFICATION_WEBHOOK_BODY,
  notification_template: DEFAULT_NOTIFICATION_TEMPLATE,
  turnstile_enabled: 'false',
  turnstile_login_enabled: 'false',
  turnstile_site_key: '',
  turnstile_secret_key: '',
  jwt_secret: '',
  cloudflare_account_id: '',
  cloudflare_token: '',
  custom_ct: 'gd-ct-dualstack.ip.zstaticcdn.com',
  custom_cu: 'gd-cu-dualstack.ip.zstaticcdn.com',
  custom_cm: 'gd-cm-dualstack.ip.zstaticcdn.com',
  custom_bd: '',
  node_1: '',
  node_2: '',
  node_3: '',
  node_4: '',
  custom_ct_name: '电信',
  custom_cu_name: '联通',
  custom_cm_name: '移动',
  custom_bd_name: 'BGP',
  node_1_name: 'Node 1',
  node_2_name: 'Node 2',
  node_3_name: 'Node 3',
  node_4_name: 'Node 4',
  expire_reminder: '0',
  resource_alert_rules: [],
  traffic_alert_threshold: '0',
  theme_url: '',
  servers_optimized: 'false',
  ua: DEFAULT_USER_AGENT,
  app_password: '',
  token_version: '1',
  // Migration bridge: absent means legacy global agent secret still works;
  // operator sets 'false' after agents carry per-server secrets.
  legacy_agent_secret_enabled: 'true',
  // Only the primary deployment sends scheduled notifications; the backup
  // deployment is flipped to 'secondary' in D1 (see index scheduled()).
  notify_role: 'primary',
  theme_sri: ''
};

export function normalizeLongHistoryPoints(value) {
  const points = Number(value);
  return String(
    LONG_HISTORY_POINT_OPTIONS.includes(points)
      ? points
      : DEFAULT_LONG_HISTORY_POINTS
  );
}

// 自定义 UA 会同时出现在四个载体上：上报请求头、/update 响应头、agent 的 config.conf、
// 安装命令（shell / PowerShell / docker -e）。因此只放行一套在所有载体上都安全的字符：
// 字母、数字、空格，以及 . _ - / , : ; ( ) + = @ # * ? ~
// 排除项及其原因：引号和反斜杠破坏 KV 格式；单引号破坏 shell 引号；反引号/$/&/|/<>/^ 破坏
// shell 语义；% 会被误当转义；! 在部分 shell 有历史展开；非 ASCII 会让 header 写入直接报错。
const USER_AGENT_ALLOWED_RE = /^[A-Za-z0-9 _.\-/,:;()+=@#*?~]+$/;

export function validateUserAgent(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { valid: true, value: DEFAULT_USER_AGENT };
  if (raw.length > USER_AGENT_MAX_LENGTH) return { valid: false, value: DEFAULT_USER_AGENT };
  if (!USER_AGENT_ALLOWED_RE.test(raw)) {
    return { valid: false, value: DEFAULT_USER_AGENT };
  }
  return { valid: true, value: raw };
}

export function sanitizeUserAgent(value) {
  const result = validateUserAgent(value);
  return result.valid ? result.value : DEFAULT_USER_AGENT;
}

// 第三方 App / iOS 小组件使用的共享口令：留空表示不启用，启用时必须 16-32 位。
// 只允许可见 ASCII 且不含空格，保证能原样放进请求头。
const APP_PASSWORD_ALLOWED_RE = /^[\x21-\x7E]+$/;

export function validateAppPassword(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { valid: true, value: '' };
  if (raw.length < APP_PASSWORD_MIN_LENGTH || raw.length > APP_PASSWORD_MAX_LENGTH) {
    return { valid: false, value: '' };
  }
  if (!APP_PASSWORD_ALLOWED_RE.test(raw)) {
    return { valid: false, value: '' };
  }
  return { valid: true, value: raw };
}

export const APP_PASSWORD_HASH_PREFIX = 'sha256$';
export const APP_PASSWORD_SLOW_HASH_PREFIX = 'app1$';
export function isAppPasswordHash(value) {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  return /^sha256\$[a-f0-9]{64}$/.test(raw) ||
    /^app1\$pbkdf2_sha256\$\d+\$[a-f0-9]+\$[a-f0-9]+$/.test(raw);
}
export function isAppPasswordSlowHash(value) {
  return typeof value === 'string' &&
    /^app1\$pbkdf2_sha256\$\d+\$[a-f0-9]+\$[a-f0-9]+$/.test(value.trim());
}
// 读到非法值（例如手改库、旧数据）时按未启用处理，避免带着异常值继续放行。
// v81 起新保存的口令以 sha256$<hex> 落库（口令本身要求 16-32 位可见 ASCII，
// 不是低熵用户密码）；旧明文值继续兼容验证，下次保存时自动转杂湊。
export function normalizeAppPassword(value) {
  const raw = String(value ?? '').trim();
  if (isAppPasswordHash(raw)) return raw;
  const result = validateAppPassword(value);
  return result.valid ? result.value : '';
}
export function normalizeTokenVersion(value) {
  const n = Number(value);
  return String(Number.isInteger(n) && n >= 1 && n <= 1000000 ? n : 1);
}

export function normalizeFrontendWsTimeoutMinutes(value) {
  const minutes = Number(value);
  return String(
    Number.isInteger(minutes) && minutes >= 0 && minutes <= FRONTEND_WS_TIMEOUT_MINUTES_MAX
      ? minutes
      : 0
  );
}

export function normalizeTgNotify(value) {
  if (value === true || value === 'true') return String(TG_NOTIFY_LEGACY_TRUE_MINUTES);
  if (
    value === false ||
    value === 'false' ||
    value === undefined ||
    value === null ||
    value === ''
  ) {
    return '0';
  }

  const minutes = Number(value);
  if (
    Number.isInteger(minutes) &&
    (minutes === 0 || (minutes >= TG_NOTIFY_MINUTES_MIN && minutes <= TG_NOTIFY_MINUTES_MAX))
  ) {
    return String(minutes);
  }

  return '0';
}

export function getTgNotifyMinutes(value) {
  return Number(normalizeTgNotify(value));
}

export function normalizeExpireReminder(value) {
  if (value === true || value === 'true') return String(EXPIRE_REMINDER_DAYS_MAX);
  if (
    value === false ||
    value === 'false' ||
    value === undefined ||
    value === null ||
    value === ''
  ) {
    return '0';
  }

  const days = Number(value);
  if (Number.isInteger(days) && days >= 0 && days <= EXPIRE_REMINDER_DAYS_MAX) {
    return String(days);
  }

  return '0';
}

export function getExpireReminderDays(value) {
  return Number(normalizeExpireReminder(value));
}

// 月流量告警全局阈值：百分比整数，夹 0..100（'0'/''=关闭），以字符串存储与其它数值设置一致
export function normalizeTrafficAlertThreshold(value) {
  return String(normalizePct(value));
}

export function normalizeNotificationTimezone(value) {
  const timezone = String(value || '').trim();
  if (!timezone || timezone.length > 64) return DEFAULT_NOTIFICATION_TIMEZONE;

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date(0));
    return timezone;
  } catch (_) {
    return DEFAULT_NOTIFICATION_TIMEZONE;
  }
}

export function normalizeExpireNotificationTime(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return DEFAULT_EXPIRE_NOTIFICATION_TIME;
  const legacyTimeMatch = raw.match(/^([01]?\d|2[0-3]):[0-5]\d$/);
  const hour = Number(legacyTimeMatch ? legacyTimeMatch[1] : raw);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    ? String(hour)
    : DEFAULT_EXPIRE_NOTIFICATION_TIME;
}

export function normalizeNotificationWebhookMethod(value) {
  const method = String(value || '').trim().toUpperCase();
  return NOTIFICATION_WEBHOOK_METHODS.includes(method) ? method : 'POST';
}

export function normalizeNotificationWebhookFormat(value) {
  const format = String(value || '').trim().toLowerCase();
  return NOTIFICATION_WEBHOOK_FORMATS.includes(format) ? format : 'json';
}

export function normalizeNotificationWebhookHeaders(value) {
  return String(value || '').slice(0, 4000);
}

export function normalizeNotificationWebhookBody(value) {
  const body = String(value || '').trim();
  if (LEGACY_DEFAULT_NOTIFICATION_WEBHOOK_BODIES.includes(body)) {
    return DEFAULT_NOTIFICATION_WEBHOOK_BODY;
  }
  return (body || DEFAULT_NOTIFICATION_WEBHOOK_BODY).slice(0, 8000);
}

export function normalizeNotificationTemplate(value) {
  const template = String(value || '').trim();
  if (LEGACY_DEFAULT_NOTIFICATION_TEMPLATES.includes(template)) {
    return DEFAULT_NOTIFICATION_TEMPLATE;
  }
  return (template || DEFAULT_NOTIFICATION_TEMPLATE).slice(0, 4000);
}

export function normalizeResourceAlertWindowMinutes(value) {
  const minutes = Number(value);
  if (
    Number.isInteger(minutes) &&
    (minutes === 0 || (minutes >= RESOURCE_ALERT_WINDOW_MIN && minutes <= RESOURCE_ALERT_WINDOW_MAX))
  ) {
    return String(minutes);
  }
  return '0';
}

export function normalizeResourceAlertIntervalMinutes(value) {
  const normalized = normalizeResourceAlertWindowMinutes(value);
  return normalized === '0' ? String(RESOURCE_ALERT_WINDOW_MIN) : normalized;
}

export function normalizeResourceAlertPercent(value) {
  if (value === undefined || value === null || value === '') return '0';
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100) return '0';
  return String(Math.round(number * 100) / 100);
}

export function normalizeResourceAlertMbps(value) {
  if (value === undefined || value === null || value === '') return '0';
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100000) return '0';
  return String(Math.round(number * 100) / 100);
}

function normalizeResourceAlertConnectionCount(value) {
  if (value === undefined || value === null || value === '') return '0';
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > RESOURCE_ALERT_CONNECTION_THRESHOLD_MAX) return '0';
  return String(Math.round(number));
}

function isResourceAlertConnectionMetric(metric) {
  return RESOURCE_ALERT_CONNECTION_METRICS.includes(metric);
}

export function normalizeResourceAlertMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return mode === RESOURCE_ALERT_MODE_CONTINUOUS
    ? RESOURCE_ALERT_MODE_CONTINUOUS
    : RESOURCE_ALERT_MODE_AVERAGE;
}

export function normalizeResourceAlertMetric(value) {
  const metric = String(value || '').trim();
  return RESOURCE_ALERT_METRICS.includes(metric) ? metric : RESOURCE_ALERT_METRIC_CPU;
}

function parseResourceAlertRulesValue(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function hasExplicitResourceAlertRulesValue(value) {
  if (Array.isArray(value)) return true;
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeResourceAlertRuleId(value, index) {
  const id = String(value || '').trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64);
  return id || `rule_${index + 1}`;
}

function normalizeResourceAlertRuleName(value, metric, index) {
  const name = String(value || '').trim().slice(0, 80);
  if (name) return name;
  const labels = {
    [RESOURCE_ALERT_METRIC_CPU]: 'CPU',
    [RESOURCE_ALERT_METRIC_RAM]: 'RAM',
    [RESOURCE_ALERT_METRIC_DISK]: 'DISK',
    [RESOURCE_ALERT_METRIC_NET_IN]: 'NET In',
    [RESOURCE_ALERT_METRIC_NET_OUT]: 'NET Out',
    [RESOURCE_ALERT_METRIC_TCP_CONN]: 'TCP Conn',
    [RESOURCE_ALERT_METRIC_UDP_CONN]: 'UDP Conn'
  };
  return `${labels[metric] || 'Resource'} Alert ${index + 1}`;
}

function normalizeResourceAlertServers(value) {
  const source = Array.isArray(value)
    ? value
    : (Array.isArray(value?.servers) ? value.servers : []);
  const seen = new Set();
  const servers = [];
  for (const item of source) {
    const id = String(item || '').trim();
    if (!id || id.length > 64 || !/^[A-Za-z0-9._:-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    servers.push(id);
  }
  return servers.slice(0, 1000);
}

function getDefaultResourceAlertThreshold(metric) {
  if (isResourceAlertConnectionMetric(metric)) return '1000';
  return metric === RESOURCE_ALERT_METRIC_NET_IN || metric === RESOURCE_ALERT_METRIC_NET_OUT
    ? '100'
    : '80';
}

export function normalizeResourceAlertThreshold(value, metric) {
  const fallback = getDefaultResourceAlertThreshold(metric);
  let normalized;
  if (isResourceAlertConnectionMetric(metric)) {
    normalized = normalizeResourceAlertConnectionCount(value);
  } else if (metric === RESOURCE_ALERT_METRIC_NET_IN || metric === RESOURCE_ALERT_METRIC_NET_OUT) {
    normalized = normalizeResourceAlertMbps(value);
  } else {
    normalized = normalizeResourceAlertPercent(value);
  }
  return Number(normalized) > 0 ? normalized : fallback;
}

export function normalizeResourceAlertRule(rule, index = 0) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  const metric = normalizeResourceAlertMetric(rule.metric);
  const intervalMinutes = normalizeResourceAlertIntervalMinutes(
    rule.intervalMinutes ?? rule.windowMinutes ?? rule.interval ?? rule.minutes
  );

  return {
    id: normalizeResourceAlertRuleId(rule.id, index),
    name: normalizeResourceAlertRuleName(rule.name, metric, index),
    metric,
    threshold: normalizeResourceAlertThreshold(rule.threshold, metric),
    servers: normalizeResourceAlertServers(rule.servers ?? rule.serverIds),
    intervalMinutes,
    mode: normalizeResourceAlertMode(rule.mode)
  };
}

export function normalizeResourceAlertRules(value) {
  const explicitRulesValue = hasExplicitResourceAlertRulesValue(value);
  const source = parseResourceAlertRulesValue(value);
  const seenIds = new Set();
  const rules = source
    .slice(0, RESOURCE_ALERT_RULES_MAX)
    .map((rule, index) => normalizeResourceAlertRule(rule, index))
    .filter(Boolean)
    .map((rule, index) => {
      let id = rule.id;
      if (seenIds.has(id)) {
        const suffix = `_${index + 1}`;
        id = `${id.slice(0, Math.max(0, 64 - suffix.length))}${suffix}`;
        let attempt = index + 1;
        while (seenIds.has(id)) {
          attempt += 1;
          const nextSuffix = `_${attempt}`;
          id = `${rule.id.slice(0, Math.max(0, 64 - nextSuffix.length))}${nextSuffix}`;
        }
      }
      seenIds.add(id);
      return { ...rule, id };
    });

  if (rules.length > 0 || explicitRulesValue) return rules;
  return [];
}

export function getResourceAlertRuleThresholds(rule) {
  const metric = normalizeResourceAlertMetric(rule?.metric);
  const threshold = Number(normalizeResourceAlertThreshold(rule?.threshold, metric));
  return {
    cpuPercent: metric === RESOURCE_ALERT_METRIC_CPU ? threshold : 0,
    ramPercent: metric === RESOURCE_ALERT_METRIC_RAM ? threshold : 0,
    diskPercent: metric === RESOURCE_ALERT_METRIC_DISK ? threshold : 0,
    netInBps: metric === RESOURCE_ALERT_METRIC_NET_IN ? threshold * BYTES_PER_MEGABIT : 0,
    netOutBps: metric === RESOURCE_ALERT_METRIC_NET_OUT ? threshold * BYTES_PER_MEGABIT : 0,
    netTotalBps: 0,
    tcpConn: metric === RESOURCE_ALERT_METRIC_TCP_CONN ? threshold : 0,
    udpConn: metric === RESOURCE_ALERT_METRIC_UDP_CONN ? threshold : 0
  };
}

export function getResourceAlertConfig(settings = {}) {
  const rules = normalizeResourceAlertRules(settings.resource_alert_rules, settings);

  return {
    enabled: rules.length > 0,
    rules,
    hasRules: rules.length > 0
  };
}

export function generateRandomSecret(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let result = '';
  for (const byte of bytes) {
    result += byte.toString(16).padStart(2, '0');
  }
  return result;
}

export function isValidJwtSecret(secret) {
  return typeof secret === 'string' && secret.length >= JWT_SECRET_MIN_LENGTH;
}

function tryParseJSON(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch (e) {
    return null;
  }
}

function copyFields(target, source, fields) {
  if (!source || typeof source !== 'object') return;
  for (const field of fields) {
    if (source[field] !== undefined) {
      target[field] = source[field];
    }
  }
}

export function normalizeDisplayMode(value, fallback = 'bar') {
  const mode = String(value || '').trim().toLowerCase();
  if (mode === 'list') return 'table';
  if (mode === 'bar' || mode === 'ring' || mode === 'table') return mode;
  return fallback === 'ring' || fallback === 'table' ? fallback : 'bar';
}

export function normalizePreferredTheme(value, fallback = 'auto') {
  const theme = String(value || '').trim().toLowerCase();
  if (theme === 'dark' || theme === 'light' || theme === 'auto') return theme;
  return fallback === 'dark' || fallback === 'light' ? fallback : 'auto';
}

export function normalizeDefaultLanguage(value, fallback = AUTO_LANGUAGE) {
  return normalizeLanguagePreference(value, fallback);
}

export function normalizeNotificationLanguage(value) {
  return normalizeNotificationLanguagePreference(value);
}

export function normalizeBooleanSetting(value, fallback = 'false') {
  if (value === true || value === 1) return 'true';
  if (value === false || value === 0) return 'false';
  if (value === null || value === undefined || value === '') {
    return fallback === 'true' ? 'true' : 'false';
  }

  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return 'true';
  if (['false', '0', 'no', 'off'].includes(normalized)) return 'false';
  return fallback === 'true' ? 'true' : 'false';
}

// Invalid stored values for these fields must NOT be laundered into
// permissive defaults (wss on / all hours / details shown): the raw
// marker is preserved so the strict layer (agentConfig
// getStrictWssReportScheduleState, === 'true' checks) fails closed.
// Valid values normalize exactly as before.
const VALID_BOOLEAN_SETTING_VALUES = new Set([
  true, false, 1, 0, '', null, undefined,
  'true', 'false', '1', '0', 'yes', 'no', 'on', 'off'
]);
export function isValidBooleanSettingValue(value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : value;
  return VALID_BOOLEAN_SETTING_VALUES.has(key);
}
export function preserveInvalidBooleanSetting(value, fallback = 'false') {
  if (isValidBooleanSettingValue(value)) {
    return normalizeBooleanSetting(value, fallback);
  }
  // Cap the marker so a corrupt row cannot bloat settings payloads.
  return typeof value === 'string' ? value.slice(0, 64) : '__invalid__';
}
export function isValidWssReportHoursValue(value) {
  if (value === undefined || value === null || value === '') return true;
  let source = value;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (trimmed.startsWith('[')) {
      try { source = JSON.parse(trimmed); } catch (_) { return false; }
    } else {
      source = trimmed.split(',').map(item => item.trim());
      if (source.some(item => item === '')) return false;
    }
  }
  if (!Array.isArray(source)) return false;
  return source.every(item => {
    const hour = typeof item === 'number' ? item
      : (typeof item === 'string' && /^\d{1,2}$/.test(item.trim()) ? Number(item.trim()) : NaN);
    return Number.isInteger(hour) && hour >= 0 && hour <= 23;
  });
}
export function preserveInvalidWssReportHours(value) {
  if (isValidWssReportHoursValue(value)) return normalizeWssReportHours(value);
  return typeof value === 'string' ? value.slice(0, 256) : '__invalid__';
}

export function normalizeWssReportHours(value) {
  if (value === undefined || value === null || value === '') {
    return [...ALL_WSS_REPORT_HOURS];
  }

  let source = value;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch (_) {
      source = source.split(',').map(item => item.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(source)) return [...ALL_WSS_REPORT_HOURS];

  return Array.from(new Set(source
    .map(hour => {
      if (typeof hour === 'number') return hour;
      if (typeof hour === 'string' && /^\d{1,2}$/.test(hour.trim())) return Number(hour);
      return NaN;
    })
    .filter(hour => Number.isInteger(hour) && hour >= 0 && hour <= 23)))
    .sort((a, b) => a - b);
}

export function isWssReportConfigured(settings = {}) {
  return normalizeBooleanSetting(settings?.wss_report_enabled) === 'true';
}

export function getWssReportScheduleState(settings = {}, now = Date.now()) {
  const date = now instanceof Date ? now : new Date(now);
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;

  if (!isWssReportConfigured(settings)) {
    return {
      configured: false,
      active: false,
      mode: 'disabled',
      reason: 'wss_disabled'
    };
  }

  const hours = normalizeWssReportHours(settings?.wss_report_hours);
  if (hours.length === 0) {
    return {
      configured: true,
      active: false,
      mode: 'inactive',
      reason: 'wss_schedule_empty'
    };
  }

  const currentHour = safeDate.getUTCHours();
  if (hours.includes(currentHour)) {
    return {
      configured: true,
      active: true,
      mode: 'active',
      reason: 'wss_schedule_active'
    };
  }

  return {
    configured: true,
    active: false,
    mode: 'inactive',
    reason: 'wss_schedule_inactive'
  };
}

export function isWssReportEnabled(settings = {}, now = Date.now()) {
  return getWssReportScheduleState(settings, now).active;
}

// 这些字段是在旧版「逐 key 存 settings」方案废弃之后才加入的，库里不可能存在对应的旧行，
// 因此缺失时直接回退默认值即可。把它们排除在 hasMissingFields 之外，避免老部署每次
// 刷新设置缓存都多做一次 SELECT * FROM settings 的兼容查询。
const LEGACY_FALLBACK_EXEMPT_FIELDS = new Set(['ua', 'app_password', 'token_version',
  'theme_url', 'legacy_agent_secret_enabled', 'notify_role', 'theme_sri']);

function hasMissingFields(source, fields) {
  if (!source || typeof source !== 'object') return true;
  return fields.some(field => source[field] === undefined && !LEGACY_FALLBACK_EXEMPT_FIELDS.has(field));
}

async function loadLegacySettings(db, fields) {
  // Column- and key-filtered (#15): the settings table can hold large
  // media/base64 rows under other keys; never SELECT * it.
  const wanted = fields.filter(field => !LEGACY_FALLBACK_EXEMPT_FIELDS.has(field));
  if (!wanted.length) return {};
  const legacy = {};
  const placeholders = wanted.map(() => '?').join(', ');
  const { results } = await db.prepare(
    `SELECT key, value FROM settings WHERE key IN (${placeholders})`
  ).bind(...wanted).all();
  if (results && results.length > 0) {
    results.forEach(r => { legacy[r.key] = r.value; });
  }
  return legacy;
}

async function saveJwtSecretIfMissing(db, secret) {
  await db.prepare(`
    INSERT INTO settings (key, value)
    VALUES ('site_options', json_object('jwt_secret', ?))
    ON CONFLICT(key) DO UPDATE SET value = CASE
      WHEN json_valid(value)
        AND typeof(json_extract(value, '$.jwt_secret')) = 'text'
        AND length(json_extract(value, '$.jwt_secret')) >= ?
      THEN value
      WHEN json_valid(value) AND json_type(value) = 'object'
      THEN json_set(value, '$.jwt_secret', ?)
      ELSE value
    END
  `).bind(secret, JWT_SECRET_MIN_LENGTH, secret).run();

  const siteRow = await db.prepare(
    "SELECT value FROM settings WHERE key = 'site_options'"
  ).first();
  const siteOptions = siteRow && siteRow.value
    ? tryParseJSON(siteRow.value)
    : null;

  // Corrupt site_options is left untouched for manual repair; returning ''
  // makes JWT verification fail closed instead of minting tokens under an
  // ephemeral secret nobody else can verify.
  return isValidJwtSecret(siteOptions?.jwt_secret) ? siteOptions.jwt_secret : '';
}

async function ensurePersistedJwtSecret(db, result, siteOptions) {
  if (isValidJwtSecret(siteOptions?.jwt_secret)) {
    return siteOptions.jwt_secret;
  }

  const secret = isValidJwtSecret(result.jwt_secret)
    ? result.jwt_secret
    : generateRandomSecret(32);

  return saveJwtSecretIfMissing(db, secret);
}

const BOOLEAN_SITE_FIELDS = ['is_public', 'show_price', 'show_expire', 'show_tf',
  'show_three_net_details', 'turnstile_enabled', 'turnstile_login_enabled'];
function normalizeBooleanSiteFields(result) {
  // Corrupt/hand-edited values fail closed instead of truthy-string surprises.
  for (const field of BOOLEAN_SITE_FIELDS) {
    if (result[field] !== undefined) result[field] = normalizeBooleanSetting(result[field], 'false');
  }
  if (result.token_version !== undefined) result.token_version = normalizeTokenVersion(result.token_version);
  return result;
}

export async function loadSiteSettings(db, options = {}) {
  const opts = options === true ? { forceRefresh: true } : (options || {});
  if (opts.env?.API_SECRET) setSettingsRootSecret(opts.env.API_SECRET);
  let forceRefresh = Boolean(opts.forceRefresh);
  const now = Date.now();
  if (!forceRefresh && cachedSiteSettings && now < siteSettingsCacheExpiry) {
    if (opts.epochCheck && now - lastEpochCheckAt >= EPOCH_CHECK_INTERVAL_MS) {
      lastEpochCheckAt = now;
      try {
        const version = await readSettingsVersion(db);
        if (cachedSettingsVersion === null || version !== cachedSettingsVersion) {
          cachedSettingsVersion = version;
          forceRefresh = true;
        }
      } catch (_) { /* epoch check is best-effort; TTL still bounds staleness */ }
    }
    if (!forceRefresh) {
      debug('Settings缓存命中');
      return cachedSiteSettings;
    }
  }
  debug('Settings缓存更新');

  const result = { ...defaults };
  let siteOptions = null;
  let settingsCorrupt = false;
  const storedFields = new Set();

  try {
    const siteRow = await db.prepare(
      "SELECT value FROM settings WHERE key = 'site_options'"
    ).first();
    if (siteRow) {
      const parsed = tryParseJSON(siteRow.value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        siteOptions = parsed;
      } else {
        // Row exists but is corrupt: fail closed and never overwrite it
        // here; an operator repairs it in D1 (see saveJwtSecretIfMissing).
        settingsCorrupt = true;
      }
    }

    let legacy = {};
    if (!settingsCorrupt && hasMissingFields(siteOptions, SITE_FIELDS)) {
      legacy = await loadLegacySettings(db, SITE_FIELDS);
      copyFields(result, legacy, SITE_FIELDS);
    }
    copyFields(result, siteOptions, SITE_FIELDS);
    for (const field of SITE_FIELDS) {
      if ((siteOptions && siteOptions[field] !== undefined) || legacy[field] !== undefined) {
        storedFields.add(field);
      }
    }
    if (settingsCorrupt || !siteRow) {
      // Missing/corrupt settings: private by default. A stored explicit
      // is_public='true' (existing public site) is never overridden.
      result.is_public = 'false';
      result.auto_discovery = 'false';
      result.wss_report_enabled = 'false';
      result.show_price = 'false';
      result.show_expire = 'false';
      result.show_tf = 'false';
      result.show_three_net_details = 'false';
      result._settings_degraded = true;
      if (settingsCorrupt) result._settings_corrupt = true;
    } else {
      // Fields absent from storage fail closed instead of inheriting the
      // permissive built-in defaults.
      for (const field of ['is_public', 'show_price', 'show_expire', 'show_tf',
        'show_three_net_details']) {
        if (!storedFields.has(field)) result[field] = 'false';
      }
    }

    if (!isValidJwtSecret(siteOptions?.jwt_secret) || !isValidJwtSecret(result.jwt_secret)) {
      result.jwt_secret = await ensurePersistedJwtSecret(db, result, siteOptions);
    }
    result.tg_notify = normalizeTgNotify(result.tg_notify);
    result.expire_reminder = normalizeExpireReminder(result.expire_reminder);
    result.long_history_points = normalizeLongHistoryPoints(result.long_history_points);
    result.resource_alert_rules = normalizeResourceAlertRules(result.resource_alert_rules);
    result.auto_discovery = normalizeBooleanSetting(result.auto_discovery);
    result.show_three_net_details = normalizeBooleanSetting(result.show_three_net_details, 'false');
    result.wss_report_enabled = normalizeBooleanSetting(result.wss_report_enabled, defaults.wss_report_enabled);
    result.wss_report_hours = normalizeWssReportHours(result.wss_report_hours);
    result.frontend_ws_timeout_minutes = normalizeFrontendWsTimeoutMinutes(result.frontend_ws_timeout_minutes);
    result.notification_webhook_enabled = normalizeBooleanSetting(result.notification_webhook_enabled);
    result.notification_webhook_method = normalizeNotificationWebhookMethod(result.notification_webhook_method);
    result.notification_webhook_format = normalizeNotificationWebhookFormat(result.notification_webhook_format);
    result.notification_webhook_headers = normalizeNotificationWebhookHeaders(result.notification_webhook_headers);
    result.notification_webhook_body = normalizeNotificationWebhookBody(result.notification_webhook_body);
    result.notification_template = normalizeNotificationTemplate(result.notification_template);
    result.notification_timezone = normalizeNotificationTimezone(result.notification_timezone);
    result.notification_language = normalizeNotificationLanguage(result.notification_language);
    result.expire_notification_time = normalizeExpireNotificationTime(result.expire_notification_time);
    result.traffic_alert_threshold = normalizeTrafficAlertThreshold(result.traffic_alert_threshold);
    result.ua = sanitizeUserAgent(result.ua);
    result.app_password = normalizeAppPassword(result.app_password);
    result.legacy_agent_secret_enabled =
      normalizeBooleanSetting(result.legacy_agent_secret_enabled, 'true');
    result.notify_role = result.notify_role === 'secondary' ? 'secondary' : 'primary';
    result.theme_sri = typeof result.theme_sri === 'string' ? result.theme_sri.slice(0, 200) : '';
    for (const field of ENCRYPTED_SETTING_FIELDS) {
      if (isEncryptedSecret(result[field])) {
        result[field] = await decryptSecretValue(result[field], settingsRootSecret, field);
        if (!result[field]) result._secrets_unavailable = true;
      }
    }
    setLegacyAgentSecretEnabled(result.legacy_agent_secret_enabled);
    normalizeBooleanSiteFields(result);
    // Re-apply invalid markers for stored values (normalizers above and
    // normalizeBooleanSiteFields would otherwise wash them to defaults).
    // Only stored fields: absent fields keep their fail-closed defaults,
    // and the degraded/corrupt path above already forced 'false'.
    if (!settingsCorrupt && siteRow) {
      const rawStored = field => (siteOptions && siteOptions[field] !== undefined)
        ? siteOptions[field] : legacy[field];
      for (const field of ['wss_report_enabled', 'show_three_net_details']) {
        if (storedFields.has(field) && !isValidBooleanSettingValue(rawStored(field))) {
          result[field] = preserveInvalidBooleanSetting(rawStored(field));
        }
      }
      if (storedFields.has('wss_report_hours') &&
          !isValidWssReportHoursValue(rawStored('wss_report_hours'))) {
        result.wss_report_hours = preserveInvalidWssReportHours(rawStored('wss_report_hours'));
      }
    }
  } catch (e) {
    console.error('加载站点设置失败:', e);
    if (!cachedSiteSettings) {
      // Fail closed on a cold DB failure: never fall back to public/no-Turnstile
      // defaults just because settings could not be read.
      result.is_public = 'false';
      result.auto_discovery = 'false';
      result.wss_report_enabled = 'false';
      result.show_price = 'false';
      result.show_expire = 'false';
      result.show_tf = 'false';
      result.show_three_net_details = 'false';
      result._settings_degraded = true;
      cachedSiteSettings = result;
      siteSettingsCacheExpiry = now + 5000;
      return result;
    }
    if (cachedSiteSettings) {
      // 保留上次配置，避免 D1 抖动把通知等设置重置为默认值。
      // 沿用 120s 刷新间隔，防止缓存过期后每次请求都重试 D1；强制刷新仍可提前恢复。
      siteSettingsCacheExpiry = now + SITE_SETTINGS_CACHE_TTL_MS;
      return cachedSiteSettings;
    }
  }

  cachedSiteSettings = result;
  siteSettingsCacheExpiry = now + SITE_SETTINGS_CACHE_TTL_MS;
  return result;
}

export function clearSiteSettingsCache() {
  cachedSiteSettings = null;
  siteSettingsCacheExpiry = 0;
  lastEpochCheckAt = 0;
}

// 外观设置的公共归一化。只处理实际存在的字段：老库可能还靠 legacy 单键存这几项，
// 凭空补默认值会把原设置覆盖掉。
export function normalizeAppearanceOptions(options = {}) {
  if (!isValidThemeOptions(options.theme_options)) {
    delete options.theme_options;
  }
  if ('display_mode' in options) {
    options.display_mode = normalizeDisplayMode(options.display_mode, defaults.display_mode);
  }
  if ('preferred_theme' in options) {
    options.preferred_theme = normalizePreferredTheme(options.preferred_theme);
  }
  if ('default_language' in options) {
    options.default_language = normalizeDefaultLanguage(options.default_language);
  }
  return options;
}

export async function loadAppearanceOptions(db) {
  const now = Date.now();
  if (cachedAppearanceOptions && now < appearanceOptionsCacheExpiry) {
    debug('Appearance缓存命中');
    return cachedAppearanceOptions;
  }
  debug('Appearance缓存更新');

  const result = {};
  copyFields(result, defaults, APPEARANCE_FIELDS);
  let appearanceOptions = null;

  try {
    const appearanceRow = await db.prepare(
      "SELECT value FROM settings WHERE key = 'appearance_options'"
    ).first();
    if (appearanceRow) {
      const parsed = tryParseJSON(appearanceRow.value);
      if (parsed) {
        appearanceOptions = parsed;
      }
    }

    const needsLegacyAppearance = hasMissingFields(appearanceOptions, APPEARANCE_FIELDS);
    if (needsLegacyAppearance) {
      const legacy = await loadLegacySettings(db, APPEARANCE_FIELDS);
      copyFields(result, legacy, APPEARANCE_FIELDS);
    }
    copyFields(result, appearanceOptions, APPEARANCE_FIELDS);
    normalizeAppearanceOptions(result);
  } catch (e) {
    console.error('加载外观设置失败:', e);
  }

  cachedAppearanceOptions = result;
  appearanceOptionsCacheExpiry = now + SITE_SETTINGS_CACHE_TTL_MS;
  return result;
}

export function clearAppearanceSettingsCache() {
  cachedAppearanceOptions = null;
  appearanceOptionsCacheExpiry = 0;
}

export function isValidThemeOptions(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    if (JSON.stringify(value).length > 32768) return false;
  } catch (_) { return false; }
  const seen = new Set();
  const walk = (node, depth) => {
    if (depth > 6) return false;
    if (node === null || typeof node === 'boolean' || typeof node === 'number') {
      return typeof node !== 'number' || Number.isFinite(node);
    }
    if (typeof node === 'string') return node.length <= 2000;
    if (Array.isArray(node)) {
      return node.length <= 100 && node.every(item => walk(item, depth + 1));
    }
    if (typeof node === 'object') {
      if (seen.has(node)) return false;
      seen.add(node);
      const entries = Object.entries(node);
      return entries.length <= 100 && entries.every(([key, item]) =>
        key.length <= 64 && !['__proto__', 'constructor', 'prototype'].includes(key) &&
        walk(item, depth + 1));
    }
    return false;
  };
  return walk(value, 0);
}

// Atomic partial settings write (#12): one statement json_patch-merges only
// the provided fields into the stored object and bumps settings_version, so
// concurrent saves of different fields cannot lose each other and other
// isolates notice via the epoch check. A corrupt stored object is never
// overwritten; the caller gets settingsCorrupt instead.
async function atomicSettingsPatch(db, key, patch) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  if (row && row.value !== undefined && row.value !== null && row.value !== '') {
    const parsed = tryParseJSON(row.value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('settingsCorrupt');
    }
  }
  const patchJson = JSON.stringify(patch);
  await db.prepare(
    `INSERT INTO settings (key, value)
     VALUES (?1, json_patch('{}', ?2)), ('settings_version', '1')
     ON CONFLICT(key) DO UPDATE SET value = CASE
       WHEN settings.key = 'settings_version'
         THEN CAST(COALESCE(CAST(settings.value AS INTEGER), 0) + 1 AS TEXT)
       WHEN json_valid(settings.value) AND json_type(settings.value) = 'object'
         THEN json_patch(settings.value, ?2)
       ELSE settings.value
     END`
  ).bind(key, patchJson).run();
}

export async function saveThemeOptions(db, themeOptions) {
  const themeJson = JSON.stringify(themeOptions);
  await db.prepare(
    `INSERT INTO settings (key, value)
     VALUES ('appearance_options', json_object('theme_options', json(?1))),
            ('settings_version', '1')
     ON CONFLICT(key) DO UPDATE SET value = CASE
       WHEN settings.key = 'settings_version'
         THEN CAST(COALESCE(CAST(settings.value AS INTEGER), 0) + 1 AS TEXT)
       WHEN json_valid(settings.value) AND json_type(settings.value) = 'object'
         THEN json_set(settings.value, '$.theme_options', json(?1))
       ELSE settings.value
     END`
  ).bind(themeJson).run();

  clearAppearanceSettingsCache();
  return themeOptions;
}

// Partial appearance save merges per-field; untouched fields (custom code,
// CSP, background) are never cleared by a partial update.
export async function saveAppearanceOptions(db, updates = {}) {
  const patch = {};
  for (const field of APPEARANCE_FIELDS) {
    if (updates[field] !== undefined && updates[field] !== null) patch[field] = updates[field];
  }
  normalizeAppearanceOptions(patch);
  if (Object.keys(patch).length) {
    await atomicSettingsPatch(db, 'appearance_options', patch);
  }
  clearAppearanceSettingsCache();
  return patch;
}

export async function loadSettings(db, options = {}) {
  const [siteSettings, appearanceOptions] = await Promise.all([
    loadSiteSettings(db, options),
    loadAppearanceOptions(db)
  ]);
  return { ...defaults, ...siteSettings, ...appearanceOptions };
}

const SITE_FIELD_NORMALIZERS = {
  tg_notify: normalizeTgNotify,
  expire_reminder: normalizeExpireReminder,
  long_history_points: normalizeLongHistoryPoints,
  resource_alert_rules: normalizeResourceAlertRules,
  auto_discovery: v => normalizeBooleanSetting(v),
  show_three_net_details: v => preserveInvalidBooleanSetting(v, 'false'),
  wss_report_enabled: v => preserveInvalidBooleanSetting(v, defaults.wss_report_enabled),
  wss_report_hours: preserveInvalidWssReportHours,
  frontend_ws_timeout_minutes: normalizeFrontendWsTimeoutMinutes,
  notification_webhook_enabled: v => normalizeBooleanSetting(v),
  notification_webhook_method: normalizeNotificationWebhookMethod,
  notification_webhook_format: normalizeNotificationWebhookFormat,
  notification_webhook_headers: normalizeNotificationWebhookHeaders,
  notification_webhook_body: normalizeNotificationWebhookBody,
  notification_template: normalizeNotificationTemplate,
  notification_timezone: normalizeNotificationTimezone,
  notification_language: normalizeNotificationLanguage,
  expire_notification_time: normalizeExpireNotificationTime,
  traffic_alert_threshold: normalizeTrafficAlertThreshold,
  ua: sanitizeUserAgent,
  app_password: normalizeAppPassword,
  legacy_agent_secret_enabled: v => normalizeBooleanSetting(v, 'false'),
  notify_role: v => (v === 'secondary' ? 'secondary' : 'primary'),
  theme_sri: v => (typeof v === 'string' ? v.slice(0, 200) : '')
};

export async function saveSiteOptions(db, updates, options = {}) {
  if (options.env?.API_SECRET) setSettingsRootSecret(options.env.API_SECRET);
  const patch = {};
  for (const field of SITE_FIELDS) {
    if (!updates || updates[field] === undefined || updates[field] === null) continue;
    patch[field] = SITE_FIELD_NORMALIZERS[field]
      ? SITE_FIELD_NORMALIZERS[field](updates[field])
      : updates[field];
  }
  normalizeBooleanSiteFields(patch);
  if (!Object.keys(patch).length) return patch;

  const storedPatch = { ...patch };
  if (settingsRootSecret) {
    for (const field of ENCRYPTED_SETTING_FIELDS) {
      if (typeof storedPatch[field] === 'string' && storedPatch[field]) {
        storedPatch[field] = await encryptSecretValue(storedPatch[field], settingsRootSecret, field);
      }
    }
  }
  await atomicSettingsPatch(db, 'site_options', storedPatch);
  if (patch.legacy_agent_secret_enabled !== undefined) {
    setLegacyAgentSecretEnabled(patch.legacy_agent_secret_enabled);
  }
  clearSiteSettingsCache();
  return patch;
}

export async function getSettingByKey(db, key, returnBoolean = false) {
  const settings = await loadSiteSettings(db);
  if (returnBoolean) {
    const value = String(settings[key] ?? '').trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(value)) return true;
    return false;
  }
  return settings[key];
}

let isDebugEnabled = false;

export function setDebug(debug) {
  isDebugEnabled = debug === 1 || debug === '1' || debug === true;
  if(isDebugEnabled) console.log('DEBUG模式:', isDebugEnabled);
}

export function debug(...args) {
  if (isDebugEnabled) {
    console.debug('[DEBUG]', ...args);
  }
}
