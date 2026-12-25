// Muse 狀態 Surge 面板（臺灣繁體）
// 數據來自小考拉探針 API；Emby 保號與每週檢查為排程計算。
const URL = "https://koala.xiaokaola.cv/api/servers";
const FLAGS = { TW: "🇹🇼", KR: "🇰🇷", US: "🇺🇸" };
// Emby 保號排程（Asia/Taipei）：名稱、首次日期時間、間隔天數
const EMBY = [
  ["SNTP Media Lite", "2027-01-04T03:00:00+08:00", 14],
  ["墨云阁", "2027-01-05T03:30:00+08:00", 14],
  ["飞跃彩虹01/02", "2027-01-10T03:00:00+08:00", 19],
  ["悲伤小鸡", "2027-01-12T03:00:00+08:00", 21],
  ["大西瓜🍉", "2027-01-19T03:00:00+08:00", 28],
  ["隨時跑路01/02", "2027-01-19T04:00:00+08:00", 28],
  ["叶子HDemby", "2027-01-19T04:30:00+08:00", 28],
  ["Mirai01/02/03", "2027-01-19T05:00:00+08:00", 28],
  ["Youno's Emby01/02/03", "2027-01-19T06:00:00+08:00", 28],
  ["非越媒体库01/02", "2027-01-19T07:30:00+08:00", 28]
];
function nextRun(iso, everyDays, now) {
  let t = new Date(iso).getTime();
  const step = everyDays * 86400000;
  while (t < now) t += step;
  return t;
}
function fmtDate(t) {
  const d = new Date(t + 8 * 3600000); // 轉 Asia/Taipei 顯示
  const p = n => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
function fmtCountdown(t, now) {
  const diff = t - now;
  const days = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  if (days > 0) return `還有 ${days} 天 ${hours} 小時`;
  if (hours > 0) return `還有 ${hours} 小時`;
  return `還有 ${Math.max(1, Math.round(diff / 60000))} 分鐘`;
}
function buildLines(probeLine) {
  const now = Date.now();
  const upcoming = EMBY
    .map(([name, iso, every]) => ({ name, t: nextRun(iso, every, now) }))
    .sort((a, b) => a.t - b.t);
  const lines = ["🐨 小考拉領域 · Muse 守望中", probeLine, ""];
  lines.push(`🎬 下一個 Emby 保號：${upcoming[0].name}`);
  lines.push(`　${fmtDate(upcoming[0].t)}（${fmtCountdown(upcoming[0].t, now)}）`);
  upcoming.slice(1, 3).forEach(u => {
    lines.push(`　接著 ${u.name} · ${fmtDate(u.t)}`);
  });
  lines.push("", "🔍 每週 Fork 更新檢查：週一上午", "　有新功能才通知，不打擾");
  const d = new Date(now + 8 * 3600000);
  const p = n => String(n).padStart(2, "0");
  lines.push("", `更新時間：${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`);
  return lines.join("\n");
}
$httpClient.get({ url: URL, headers: { "User-Agent": "Surge Muse Status" } }, (err, resp, data) => {
  let probeLine = "❌ 探針連線失敗（Muse 本體狀態以聊天回覆為準）";
  if (!err && data) {
    try {
      const servers = JSON.parse(data).servers || [];
      const now = Date.now();
      const online = servers.filter(s => s.last_updated && now - s.last_updated < 180000);
      const flags = servers.map(s => FLAGS[s.region] || "🌐").join(" ");
      probeLine = `${online.length === servers.length && servers.length ? "✅" : "⚠️"} VPS 在線 ${online.length}/${servers.length}　${flags}`;
    } catch (e) { /* keep failure line */ }
  }
  $done({
    title: "Muse 狀態",
    content: buildLines(probeLine),
    icon: "sparkles",
    "icon-color": "#F472B6"
  });
});
