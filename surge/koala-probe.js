// 小考拉 VPS 探針 Surge 面板（完善版）
// 數據來源：https://koala.xiaokaola.cv/api/servers

const URL = "https://koala.xiaokaola.cv/api/servers";
const FLAGS = { TW: "🇹🇼", KR: "🇰🇷", US: "🇺🇸" };

function fmtSpeed(b) {
  if (b == null) return "-";
  if (b < 1024) return b + " B/s";
  if (b < 1048576) return (b / 1024).toFixed(1) + " KB/s";
  if (b < 1073741824) return (b / 1048576).toFixed(2) + " MB/s";
  return (b / 1073741824).toFixed(2) + " GB/s";
}

function fmtBytes(b) {
  if (b == null) return "-";
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(1) + " KB";
  if (b < 1073741824) return (b / 1048576).toFixed(1) + " MB";
  if (b < 1099511627776) return (b / 1073741824).toFixed(2) + " GB";
  return (b / 1099511627776).toFixed(2) + " TB";
}

// ram/disk 字段單位為 MB
function fmtMB(mb) {
  if (mb == null) return "-";
  if (mb < 1024) return Math.round(mb) + " MB";
  return (mb / 1024).toFixed(2) + " GB";
}

function pct(u, t) { return t ? Math.round(u / t * 100) + "%" : "-"; }

function bar(u, t) {
  if (!t) return "";
  const n = Math.max(0, Math.min(10, Math.round(u / t * 10)));
  return "█".repeat(n) + "░".repeat(10 - n);
}

function uptime(boot) {
  const ms = Date.now() - Number(boot || 0);
  if (!boot || ms < 0) return "-";
  const d = Math.floor(ms / 86400000);
  const h = Math.floor(ms % 86400000 / 3600000);
  const m = Math.floor(ms % 3600000 / 60000);
  return d > 0 ? d + " 天 " + h + " 小時" : h + " 小時 " + m + " 分";
}

function routes(tags, name) {
  if (!tags) return "";
  return tags.split(",").map(t => t.trim())
    .filter(t => t && t !== name)
    .map(t => t.replace(/^(電信|聯通|移動)\s*/, "$1 "))
    .join("・");
}

function val(v, unit) { return (v === false || v == null) ? "-" : v + (unit || ""); }

$httpClient.get({ url: URL, headers: { "User-Agent": "Surge Koala Probe" } }, (err, resp, data) => {
  if (err || !data) {
    $done({ title: "小考拉 VPS 探針", content: "❌ 探針連線失敗，請稍後下拉刷新", icon: "server.rack", "icon-color": "#FF3B30" });
    return;
  }
  try {
    const servers = JSON.parse(data).servers || [];
    const now = Date.now();
    const blocks = servers.map(s => {
      const online = s.last_updated && (now - s.last_updated < 180000);
      const flag = FLAGS[s.region] || "🌐";
      const load = String(s.load_avg || "-").trim().split(/\s+/).join(" / ");
      const route = routes(s.tags, s.name);
      const rows = [
        (online ? "✅" : "❌") + " " + flag + " " + s.name + (online ? "・在線" : "・離線"),
        "━━━━━━━━━━━━━━",
        "🕐 運行時間：" + uptime(s.boot_time),
        "⚙️ CPU 使用：" + Number(s.cpu || 0).toFixed(1) + "%（" + (s.cpu_cores || "-") + " 核）",
        "📈 系統負載：" + load,
        "🧠 記憶體：" + fmtMB(s.ram_used) + " / " + fmtMB(s.ram_total) + "（" + pct(s.ram_used, s.ram_total) + "）",
        "　　" + bar(s.ram_used, s.ram_total),
        "💾 磁碟空間：" + fmtMB(s.disk_used) + " / " + fmtMB(s.disk_total) + "（" + pct(s.disk_used, s.disk_total) + "）",
        "　　" + bar(s.disk_used, s.disk_total)
      ];
      if (s.swap_total) {
        rows.push("🔀 Swap：" + fmtMB(s.swap_used) + " / " + fmtMB(s.swap_total) + "（" + pct(s.swap_used, s.swap_total) + "）");
      }
      if (s.disk && (s.disk.read_bps || s.disk.write_bps)) {
        rows.push("💿 磁碟 I/O：讀 " + fmtSpeed(s.disk.read_bps) + "・寫 " + fmtSpeed(s.disk.write_bps));
      }
      rows.push(
        "📶 三網延遲（湖南）",
        "　　電信 " + val(s.ping_ct, " ms") + "・聯通 " + val(s.ping_cu, " ms"),
        "　　移動 " + val(s.ping_cm, " ms") + "・中華 " + val(s.ping_node_1, " ms"),
        "📉 三網丟包：電信 " + val(s.loss_ct, "%") + "・聯通 " + val(s.loss_cu, "%") + "・移動 " + val(s.loss_cm, "%")
      );
      if (route) rows.push("🌐 線路標籤：" + route);
      rows.push(
        "⬇️ 即時下行：" + fmtSpeed(s.net_in_speed),
        "⬆️ 即時上行：" + fmtSpeed(s.net_out_speed),
        "📊 本月流量：↓ " + fmtBytes(s.net_rx_monthly) + "・↑ " + fmtBytes(s.net_tx_monthly),
        "🗂️ 累計流量：↓ " + fmtBytes(s.net_rx) + "・↑ " + fmtBytes(s.net_tx),
        "🔌 連接數：TCP " + val(s.tcp_conn) + "・UDP " + val(s.udp_conn) + "・程序 " + val(s.processes)
      );
      if (s.os) rows.push("🖥️ 系統：" + String(s.os).replace(/\s+/g, " ").trim());
      if (s.kernel_version) rows.push("🐧 內核：" + s.kernel_version);
      if (s.cpu_info) rows.push("🔲 處理器：" + String(s.cpu_info).replace(/\s+/g, " ").trim());
      return rows.join("\n");
    });
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, "0");
    const mm = String(t.getMinutes()).padStart(2, "0");
    const ss = String(t.getSeconds()).padStart(2, "0");
    $done({
      title: "小考拉 VPS 探針",
      content: blocks.join("\n\n") + "\n\n🕒 更新時間：" + hh + ":" + mm + ":" + ss,
      icon: "server.rack",
      "icon-color": "#22D3EE"
    });
  } catch (e) {
    $done({ title: "小考拉 VPS 探針", content: "❌ 數據解析失敗", icon: "server.rack", "icon-color": "#FF3B30" });
  }
});
