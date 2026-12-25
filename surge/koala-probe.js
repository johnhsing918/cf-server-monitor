// 小考拉 VPS 探針 Surge 面板
const URL = "https://koala.xiaokaola.cv/api/servers";
const FLAGS = { TW: "🇹🇼", KR: "🇰🇷", US: "🇺🇸" };
function fmtSpeed(b) { if (!b && b !== 0) return "-"; if (b < 1024) return b + " B/s"; if (b < 1048576) return (b/1024).toFixed(1) + " KB/s"; return (b/1048576).toFixed(2) + " MB/s"; }
function pct(u, t) { return t ? Math.round(u / t * 100) + "%" : "-"; }
function routes(tags, name) {
  if (!tags) return "";
  return tags.split(",").map(t => t.trim())
    .filter(t => t && t !== name)
    .map(t => t.replace(/^(電信|聯通|移動)\s*/, "$1 "))
    .join("・");
}
$httpClient.get({ url: URL, headers: { "User-Agent": "Surge Koala Probe" } }, (err, resp, data) => {
  if (err || !data) { $done({ title: "小考拉 VPS 探針", content: "❌ 探針連線失敗", icon: "server.rack", "icon-color": "#FF3B30" }); return; }
  try {
    const servers = JSON.parse(data).servers || [];
    const now = Date.now();
    const lines = servers.map(s => {
      const online = s.last_updated && (now - s.last_updated < 180000);
      const flag = FLAGS[s.region] || "🌐";
      const ping = [s.ping_ct, s.ping_cu, s.ping_cm].map(v => v === false || v == null ? "-" : v).join("/");
      const loss = [s.loss_ct, s.loss_cu, s.loss_cm].map(v => v === false || v == null ? "-" : v).join("/");
      const route = routes(s.tags, s.name);
      const rows = [
        `${online ? "✅" : "❌"} ${flag} ${s.name}${online ? "" : "（離線）"}`,
        `延遲 ${ping} ms・丟包 ${loss}%`,
        `CPU ${Number(s.cpu||0).toFixed(1)}%・記憶 ${pct(s.ram_used, s.ram_total)}・磁碟 ${pct(s.disk_used, s.disk_total)}`,
        `流量 ↓${fmtSpeed(s.net_in_speed)} ↑${fmtSpeed(s.net_out_speed)}`
      ];
      if (route) rows.push(`線路 ${route}`);
      return rows.join("\n");
    });
    $done({ title: "小考拉 VPS 探針", content: lines.join("\n\n"), icon: "server.rack", "icon-color": "#22D3EE" });
  } catch (e) { $done({ title: "小考拉 VPS 探針", content: "❌ 數據解析失敗", icon: "server.rack", "icon-color": "#FF3B30" }); }
});
