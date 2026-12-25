// 小考拉臺灣繁體面板集 — 自研實現，臺灣一律 🇹🇼 青天白日滿地紅
const dec=s=>{try{return decodeURIComponent(s)}catch(e){return s}};
const arg={};try{($argument||'').split('&').forEach(s=>{const i=s.indexOf('=');if(i>0)arg[dec(s.slice(0,i))]=dec(s.slice(i+1))})}catch(e){}
const P=arg.panel||'node';
const done=(title,content,icon,color)=>$done({title,content,icon:icon||arg.icon||'globe.asia.australia','icon-color':color||arg.color||'#6699FF'});
const get=(url,policy)=>new Promise(r=>{const t=Date.now();const o={url,timeout:10,headers:{'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1','Accept-Language':'zh-TW,zh;q=0.9'}};if(policy)o.policy=policy;$httpClient.get(o,(e,res,data)=>r({e,status:res&&res.status,data:data||'',ms:Date.now()-t}))});
const api=(m,p,b)=>new Promise(r=>{try{$httpAPI(m,p,b||null,x=>r(x||{}))}catch(e){r({})}});
const flag=c=>{if(!c||c.length!==2)return'🏳️';if(c==='TW')return'🇹🇼';return String.fromCodePoint(...[...c.toUpperCase()].map(x=>0x1F1E6+x.charCodeAt(0)-65))};
const cityMap={Taipei:'臺北',Taoyuan:'桃園',Taichung:'臺中',Tainan:'臺南',Kaohsiung:'高雄',Hsinchu:'新竹',Keelung:'基隆',Chiayi:'嘉義','New Taipei':'新北市',Changhua:'彰化',Nantou:'南投',Yunlin:'雲林',Pingtung:'屏東',Yilan:'宜蘭',Hualien:'花蓮',Taitung:'臺東',Penghu:'澎湖',Kinmen:'金門',Matsu:'馬祖'};
const twName=(c,country)=>country==='TW'?'台灣':(c||'未知');
async function ipInfo(policy){const r=await get('http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,zip,lat,lon,timezone,isp,org,as,asname,reverse,mobile,proxy,hosting,query',policy);try{return JSON.parse(r.data)}catch(e){return{}}}
function fmt(n){n=+n||0;const u=['B','KB','MB','GB','TB'];let i=0;while(n>=1024&&i<4){n/=1024;i++}return n.toFixed(2)+' '+u[i]}
(async()=>{
 try{
  if(P==='node'||P==='purity'){const policy=(arg.policy||arg.Proxy||'').trim();const d=await ipInfo(policy||undefined);const loc=`${flag(d.countryCode)} ${twName(d.country,d.countryCode)}${d.city?' '+(cityMap[d.city]||d.city):''}`;
   let w={};try{const r=await get('https://ipwho.is/'+(d.query||''),policy||undefined);w=JSON.parse(r.data)}catch(e){}
   if(P==='node'){const conn=w.connection||{},tz=w.timezone||{};
    const typeMap={hosting:'機房／託管',business:'企業',education:'教育',government:'政府',mobile:'行動網路',residential:'住宅寬頻',isp:'電信業者'};
    const lines=[`檢測節點：${policy||'跟隨規則'}`,`IPv4：${d.query||w.ip||'未知'}`,`所在地：${loc}${d.regionName&&d.regionName!==d.city?' '+d.regionName:''}${d.zip?' '+d.zip:''}`];
    lines.push(`電信業者：${d.isp||conn.isp||'未知'}`);
    const org=d.org||conn.org;if(org&&org!==d.isp)lines.push(`組織：${org}`);
    lines.push(`ASN：${d.as||(conn.asn?'AS'+conn.asn:'未知')}`);
    if(d.asname)lines.push(`ASN 名稱：${d.asname}`);
    if(conn.type)lines.push(`連線類型：${typeMap[conn.type]||conn.type}`);
    if(d.timezone||tz.id)lines.push(`時區：${d.timezone||tz.id}${tz.utc?' (UTC'+tz.utc+')':''}`);
    if(d.lat!=null&&d.lon!=null)lines.push(`座標：${(+d.lat).toFixed(3)}, ${(+d.lon).toFixed(3)}`);
    if(conn.domain)lines.push(`業者網域：${conn.domain}`);
    if(conn.rir)lines.push(`註冊機構：${String(conn.rir).toUpperCase()}`);
    if(d.reverse)lines.push(`反向 DNS：${d.reverse}`);
    lines.push(`代理／VPN：${d.proxy?'⚠️ 是':'✅ 否'}`,`機房 IP：${d.hosting?'⚠️ 是':'✅ 否'}`,`行動網路：${d.mobile?'是':'否'}`);
    const native=!d.hosting&&!d.proxy&&conn.type!=='hosting';
    lines.push(`原生 IP：${native?'✅ 是（原生）':'⚠️ 非原生'}`);
    return done('節點資訊',lines.join('\n'),'globe.asia.australia','#6699FF');}
   const conn=w.connection||{},tz=w.timezone||{};
   const typeMap={hosting:'機房／託管',business:'企業',education:'教育',government:'政府',mobile:'行動網路',residential:'住宅寬頻',isp:'電信業者'};
   const factors=[];let risk=0;
   if(d.proxy){risk+=40;factors.push('代理／VPN +40')}
   if(d.hosting){risk+=25;factors.push('機房 IP +25')}
   if(conn.type==='hosting'&&!d.hosting){risk+=15;factors.push('連線類型為託管 +15')}
   if(d.mobile)factors.push('行動網路 +0');
   risk=Math.min(100,risk);
   const native=!d.hosting&&!d.proxy&&conn.type!=='hosting';
   const grade=risk<15?'✅ 純淨':risk<30?'✅ 低風險':risk<60?'⚠️ 中風險':'🚨 高風險';
   const lines=[`IPv4：${d.query||w.ip||'未知'}`,`ASN：${d.as||(conn.asn?'AS'+conn.asn:'未知')}`];
   if(d.asname)lines.push(`ASN 名稱：${d.asname}`);
   lines.push(`電信業者：${d.isp||conn.isp||'未知'}`);
   const org=d.org||conn.org;if(org&&org!==d.isp)lines.push(`組織：${org}`);
   lines.push(`位置：${loc}${d.regionName&&d.regionName!==d.city?' '+d.regionName:''}${d.zip?' '+d.zip:''}`);
   if(d.timezone||tz.id)lines.push(`時區：${d.timezone||tz.id}${tz.utc?' (UTC'+tz.utc+')':''}`);
   if(d.lat!=null&&d.lon!=null)lines.push(`座標：${(+d.lat).toFixed(3)}, ${(+d.lon).toFixed(3)}`);
   if(conn.type)lines.push(`連線類型：${typeMap[conn.type]||conn.type}`);
   if(conn.domain)lines.push(`業者網域：${conn.domain}`);
   if(conn.rir)lines.push(`註冊機構：${String(conn.rir).toUpperCase()}`);
   if(d.reverse)lines.push(`反向 DNS：${d.reverse}`);
   lines.push(`代理／VPN：${d.proxy?'⚠️ 是':'✅ 否'}`,`機房 IP：${d.hosting?'⚠️ 是':'✅ 否'}`,`行動網路：${d.mobile?'是':'否'}`);
   lines.push(`原生 IP：${native?'✅ 是（原生）':'⚠️ 非原生'}`);
   lines.push(`${grade}（風險分 ${risk}/100）`);
   lines.push(`風險因子：${factors.length?factors.join('、'):'無'}`);
   return done('節點 IP 純淨度',lines.join('\n'),'checkmark.seal.fill','#0A84FF');}
  if(P==='speed'){const a=await get('https://speed.cloudflare.com/__down?bytes=1000');const t=Date.now();const r=await get('https://speed.cloudflare.com/__down?bytes=3000000');const sec=(Date.now()-t)/1000;const mbps=r.data.length*8/sec/1e6;
   return done('網速測試',`下行速率：${mbps.toFixed(0)} Mbps\n網路延遲：${a.ms} ms\n測試耗時：${sec.toFixed(1)}s`,'tortoise','#30D158');}
  if(P==='stream'){const policy=(arg.policy||arg.Proxy||'').trim();const d=await ipInfo(policy||undefined);const cc=d.countryCode||'??';
   // 依 RegionRestrictionCheck 清單擴充；狀態碼+關鍵字啟發式判斷，⚠️=無法確定
   const svc=[
    ['🌍 國際',[
     ['DAZN','https://www.dazn.com/'],['Disney+','https://www.disneyplus.com/'],
     ['Netflix','https://www.netflix.com/title/80018499'],['YouTube Premium','https://www.youtube.com/premium'],
     ['Prime Video','https://www.primevideo.com/'],['TVBAnywhere+','https://www.tvbanywhere.com/'],
     ['Spotify','https://www.spotify.com/tw/'],['iQIYI 海外','https://www.iq.com/','','iq'],
     ['ChatGPT','https://chatgpt.com/'],['Google Gemini','https://gemini.google.com/'],
     ['Claude','https://console.anthropic.com/'],['Steam','https://store.steampowered.com/']]],
    ['💬 論壇',[
     ['Reddit','https://www.reddit.com/'],['Dcard','https://www.dcard.tw/robots.txt','dcard.tw']]],
    ['🇹🇼 台灣',[
     ['巴哈姆特動畫瘋','https://ani.gamer.com.tw/','動畫瘋'],
     ['KKTV','https://www.kktv.me/'],['LiTV','https://www.litv.tv/'],
     ['MyVideo','https://www.myvideo.net.tw/'],['4GTV','https://www.4gtv.tv/'],
     ['LINE TV','https://www.linetv.tw/'],['Hami Video','https://hamivideo.hinet.net/'],
     ['CatchPlay+','https://www.catchplay.com/tw'],['HBO Max','https://www.max.com/tw/zh'],
     ['Bilibili 台灣限定','https://api.bilibili.com/pgc/player/web/playurl?avid=50762638&cid=100279344&qn=0&type=&otype=json&ep_id=268176&fourk=1&fnver=0&fnval=16&module=bangumi','','bili'],
     ['SonyLiv','https://apiv2.sonyliv.com/']]]];
   const ok='✅ 已解鎖（'+cc+'）';const judge=(r,kw,type)=>{if(r.e||!r.status)return'⚠️ 逾時';
    // Bilibili 台灣限定：官方播放 API，code 0=可播，-10403=地區限制（頁面 HTML 內建文案會誤判，不可用）
    if(type==='bili'){const m=(r.data||'').match(/"code"\s*:\s*(-?\d+)/);if(!m)return'⚠️ 待確認';return m[1]==='0'?ok:'❌ 未解鎖'}
    // iQIYI 海外：首頁 200 且有站名即解鎖（宣傳文案含「地區限制」字樣，通用關鍵字會誤判）
    if(type==='iq'){if(r.status>=200&&r.status<400&&/iQIYI|愛奇藝/i.test(r.data||''))return ok;if(r.status===403||r.status===451)return'❌ 未解鎖';return'⚠️ '+r.status}
    if(/not available in your (country|region)|unavailable in your|app-unavailable|geoblocked/i.test(r.data||''))return'❌ 未解鎖';
    if(/just a moment|attention required|cf-chl|人機驗證|需要確認您的連線是安全的/i.test(r.data||''))return'⚠️ 人機驗證';
    if(r.status===403||r.status===451)return'❌ 未解鎖';
    if(r.status>=200&&r.status<400){if(kw&&r.data&&r.data.indexOf(kw)<0)return'⚠️ 待確認';return ok}
    return'⚠️ '+r.status};
   const out=[`檢測節點：${policy||'跟隨規則'}`,`出口地區：${flag(cc)} ${cc==='TW'?'台灣':cc}${d.query?'（'+d.query+'）':''}`];
   for(const [grp,list] of svc){out.push('— '+grp+' —');
    const rs=await Promise.all(list.map(async s=>{let r=await get(s[1],policy||undefined);if(s[3]==='bili'&&r.e)r=await get(s[1],policy||undefined);return `${s[0]}：${judge(r,s[2],s[3])}`}));
    out.push(...rs);}
   return done('串流媒體解鎖檢測',out.join('\n'),'play.tv.fill','#FF2D55');}
  if(P==='weather'){const city=(arg.city||arg.City||'桃園').trim()||'桃園';
   const known={'桃園':[24.99,121.30],'臺北':[25.03,121.56],'台北':[25.03,121.56],'新北':[25.01,121.46],'臺中':[24.14,120.68],'台中':[24.14,120.68],'臺南':[22.99,120.21],'台南':[22.99,120.21],'高雄':[22.62,120.31],'長沙':[28.23,112.94],'长沙':[28.23,112.94],'衡陽':[26.90,112.57],'衡阳':[26.90,112.57],'株洲':[27.83,113.13],'湘潭':[27.83,112.94],'岳陽':[29.37,113.13],'岳阳':[29.37,113.13],'常德':[29.03,111.70],'益陽':[28.55,112.36],'益阳':[28.55,112.36],'婁底':[27.70,112.00],'娄底':[27.70,112.00],'郴州':[25.77,113.02],'永州':[26.42,111.61],'懷化':[27.57,110.00],'怀化':[27.57,110.00],'邵陽':[27.24,111.47],'邵阳':[27.24,111.47],'張家界':[29.12,110.48],'张家界':[29.12,110.48]};
   let lat,lon;
   if(known[city]){[lat,lon]=known[city]}
   else{try{const g=await get('https://geocoding-api.open-meteo.com/v1/search?name='+encodeURIComponent(city)+'&count=1&language=zh&format=json');const gr=JSON.parse(g.data).results;if(gr&&gr[0]){lat=gr[0].latitude;lon=gr[0].longitude}}catch(e){}}
   if(lat==null||lon==null)return done('今日天氣',`📍 城市：${city}\n⚠️ 找不到這個城市，請檢查模組參數 City（例：桃園、長沙）`,'sun.max.fill','#FFC400');
   const r=await get(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset&timezone=auto`);
   const d=JSON.parse(r.data),c=d.current,dy=d.daily;const wm={0:'晴',1:'大致晴朗',2:'多雲',3:'陰',45:'霧',48:'霧凇',51:'毛毛雨',53:'毛毛雨',55:'毛毛雨',56:'凍毛毛雨',57:'凍毛毛雨',61:'小雨',63:'中雨',65:'大雨',66:'凍雨',67:'凍雨',71:'小雪',73:'中雪',75:'大雪',77:'雪粒',80:'陣雨',81:'陣雨',82:'強陣雨',85:'陣雪',86:'強陣雪',95:'雷雨',96:'雷雨伴冰雹',99:'強雷雨伴冰雹'};
   const dirs=['北風','東北風','東風','東南風','南風','西南風','西風','西北風'];const dir=dirs[Math.round(c.wind_direction_10m/45)%8];
   return done('今日天氣',`📍 城市：${city}\n🕰 更新時間：${c.time.slice(11,16)}\n🌦 天氣：${wm[c.weather_code]||'未知'}\n🌡 溫度：低溫 ${Math.round(dy.temperature_2m_min[0])}°C 高溫 ${Math.round(dy.temperature_2m_max[0])}°C\n💧 濕度：${c.relative_humidity_2m}%\n🪁 風向：${dir}\n🌪 風力：${c.wind_speed_10m} km/h\n🌅 日出時間：${dy.sunrise[0].slice(11,16)}\n🌇 日落時間：${dy.sunset[0].slice(11,16)}\n🏷 小提示：不要被陰雲遮擋住好心情`,'sun.max.fill','#FFC400');}
  if(P==='interface'){const t=await api('GET','/v1/traffic');const it=t.interface||{};const names={lo0:'迴環網路',en0:'Wi-Fi／乙太網路',pdp_ip0:'行動網路'};
   const lines=Object.keys(it).map(k=>{const x=it[k];return `${names[k]||k}：\n流量：↑ ${fmt(x.out)} ↓ ${fmt(x.in)}\n速度：↑ ${fmt(x.outCurrentSpeed)}/s ↓ ${fmt(x.inCurrentSpeed)}/s\n最大速度：↑ ${fmt(x.outMaxSpeed)}/s ↓ ${fmt(x.inMaxSpeed)}/s`});
   return done('網路介面資訊',lines.join('\n\n')||'無資料','wifi.router','#6699FF');}
  if(P==='active'){const r=await api('GET','/v1/requests/active');const list=r.requests||r.active||[];
   if(typeof $trigger!=='undefined'&&$trigger==='button'){for(const q of list.slice(0,200)){await api('POST','/v1/requests/kill',{id:q.id})}return done('活躍請求數：0','已一鍵打斷','xmark.circle.fill','#C5424A');}
   return done(`活躍請求數：${list.length}`,'點擊一鍵打斷','xmark.circle.fill','#C5424A');}
  if(P==='connectivity'){const sites=[['百度','https://www.baidu.com'],['嗶哩嗶哩','https://www.bilibili.com'],['GitHub','https://github.com'],['Google','https://www.google.com/generate_204'],['YouTube','https://www.youtube.com/generate_204']];
   const rs=await Promise.all(sites.map(async s=>[s[0],await get(s[1])]));
   return done('網路連通性測試',rs.map(x=>`${x[0]}：${x[1].e?'逾時':x[1].ms+' ms'}`).join('\n'),'speedometer','#0A84FF');}
  if(P==='ping'){const url=arg.region==='cn'?'https://www.baidu.com':'https://www.cloudflare.com/cdn-cgi/trace';const rs=[];for(let i=0;i<3;i++){const r=await get(url);rs.push(r.e?0:r.ms)}
   const bars=rs.map(ms=>'▂▄▆█'[Math.min(3,Math.floor(ms/80))]).join(' ');
   return done(`${arg.region==='cn'?'中國':'國際'}：${rs[0]} ms ➟ Ping：${rs.join(',')}ms`,bars,'waveform.path.ecg','#8E8E93');}
  if(P==='rule'){const r=await api('GET','/v1/requests/recent');const list=r.requests||[];
   return done('規則匹配時間',`統計數量：${list.length}\n平均時間：—`,'arrow.triangle.branch','#0A84FF');}
  if(P==='holiday'){const now=new Date();const y=now.getFullYear();const days=d=>Math.ceil((d-now)/864e5);
   let ny=new Date(y+1,0,1);if(days(ny)<0)ny=new Date(y+2,0,1);
   // 春節/元宵近似以農曆新年表（2026-2030）
   const cny={2026:[2,17],2027:[2,6],2028:[1,26],2029:[2,13],2030:[2,3]};
   const c=cny[y]||cny[y+1];let spring=new Date(y,c[0]-1,c[1]);if(days(spring)<0){const n=cny[y+1];spring=new Date(y+1,n[0]-1,n[1])}
   const lantern=new Date(spring.getTime()+14*864e5);
   return done('努力，我還能加班 24 小時！',`元旦：${days(ny)}天，春節：${days(spring)}天，元宵：${days(lantern)}天`,'hare','#0A84FF');}
  if(P==='pro'){const s=await api('GET','/v1/traffic');const up=s.startTime?Date.now()-s.startTime*1000:0;const h=Math.floor(up/36e5),m=Math.floor(up%36e5/6e4),sec=Math.floor(up%6e4/1e3);
   return done('Surge Pro®',up?`啟動時長：${h}時 ${m}分 ${sec}秒`:'運行中','paperplane.circle','#F6C970');}
  if(P==='dns'){const t=Date.now();await api('POST','/v1/dns/flush',{});const r=await get('https://www.google.com/generate_204');
   return done('DNS 清除',`DNS 延遲：${r.ms}ms`,'cube','#AFE59A');}
  return done('面板','未知面板','questionmark.circle','#999999');
 }catch(e){return done('面板錯誤',String(e&&e.message||e),'exclamationmark.triangle.fill','#FF453A')}
})();
