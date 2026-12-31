/**
 * 月流量告警共用工具
 * - 规范化：limit(GB) 与阈值百分比，读写两侧唯一入口，避免 "1000"/"1000.0"/1000 之类
 *   字符串/浮点格式差异导致相等判定失真。
 * - getTrafficUsageBytes：与前端 useServerCardData.getTrafficUsageBytes 算法逐一对齐
 *   （total/ul/dl/max，GB = 1024³）。
 */

export const GB = 1024 * 1024 * 1024;

// 规范化 traffic_limit（单位 GB）：有限正数否则 0
export const MAX_TRAFFIC_LIMIT_GB = 10000000; // 10 PB sanity ceiling
export function normalizeTrafficLimitGb(value) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_TRAFFIC_LIMIT_GB) : 0;
}

// 规范化阈值百分比：整数并夹取到 0..100
export function normalizePct(value) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

// 逐台月流量告警阈值三态规范化：
// - null / undefined / ''（未设置）→ null：跟随全局阈值
// - 其余（含显式 0）→ 夹取到 0..100 的整数：0 = 该服务器显式关闭告警
export function normalizePctOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// 按计算类型取当月已用字节
export function getTrafficUsageBytes(rxMonthly, txMonthly, calcType) {
  const sane = v => {
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : 0;
  };
  const rx = sane(rxMonthly);
  const tx = sane(txMonthly);
  switch (calcType) {
    case 'dl': return rx;
    case 'ul': return tx;
    case 'max': return Math.max(rx, tx);
    default: return rx + tx; // total
  }
}

// ---------- Monthly traffic reconciliation (#22) ----------
// The agent reports net_rx_monthly/net_tx_monthly from its own baseline,
// which resets on the server's reset_day in the agent's local timezone.
// The Worker cannot observe that boundary exactly (phase unknown), so this
// reconciles conservatively and never invents usage:
// - period key = most recent reset_day date (UTC) on/before today;
// - when the period rolls but the agent has not reset yet (reported still
//   near last period's total), the reported value becomes the baseline and
//   usage counts only growth above it until the agent's own reset drops
//   the counter, at which point the baseline clears;
// - a mid-period drop (reinstall/correction) re-baselines to the reported
//   value instead of going negative or double-counting.
// Pending live verification at a real month boundary (agent timezone phase
// vs UTC period key) before treating reconciled figures as billing truth.
export function billingPeriodKey(resetDay, now = Date.now()) {
  const day = Math.min(31, Math.max(1, Math.trunc(Number(resetDay)) || 1));
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const clampDay = (yy, mm) => Math.min(day, new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate());
  let start = Date.UTC(y, m, clampDay(y, m));
  if (d.getTime() < start) {
    start = Date.UTC(y, m - 1, clampDay(y, m - 1));
  }
  return new Date(start).toISOString().slice(0, 10);
}

export function reconcileMonthlyUsage({ reportedRx, reportedTx, previous = null, resetDay = 1, now = Date.now() } = {}) {
  const sane = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : 0;
  };
  const rx = sane(reportedRx);
  const tx = sane(reportedTx);
  const period = billingPeriodKey(resetDay, now);
  const prev = previous && typeof previous === 'object' ? previous : null;
  let baseRx = sane(prev?.baseRx);
  let baseTx = sane(prev?.baseTx);
  let resetDetected = false;

  if (!prev || prev.period !== period) {
    // New period: if the agent already reset, reported is small and is the
    // usage; if it has not, baseline at the reported total so last
    // period's usage is not re-counted. Heuristic boundary: reported
    // below half of last period's final reported value counts as reset.
    const prevRx = sane(prev?.rx);
    const prevTx = sane(prev?.tx);
    baseRx = prev && rx >= prevRx * 0.5 && prevRx > 0 ? rx : 0;
    baseTx = prev && tx >= prevTx * 0.5 && prevTx > 0 ? tx : 0;
    resetDetected = Boolean(prev);
  } else {
    // Agent reset caught up: counter fell below the baseline.
    if (baseRx > 0 && rx < baseRx * 0.5) { baseRx = 0; resetDetected = true; }
    if (baseTx > 0 && tx < baseTx * 0.5) { baseTx = 0; resetDetected = true; }
  }

  return {
    period,
    rx: Math.max(0, rx - baseRx),
    tx: Math.max(0, tx - baseTx),
    baseRx,
    baseTx,
    reportedRx: rx,
    reportedTx: tx,
    resetDetected,
    source: baseRx > 0 || baseTx > 0 ? 'reconciled' : 'agent'
  };
}
