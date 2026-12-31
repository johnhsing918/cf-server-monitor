// Koala v71: Hunan Telecom latency source fix (Taiwan only), all data paths.
// The native agent measures ping_ct by TCP connect to a Hunan CT node,
// but CT delays SYN-ACK/echo replies to the Taiwan source by ~250ms
// (Taiwan showed ~272ms while real RTT to Changsha backbone is ~28ms).
// cf-city-ping on each VPS measures CT via TTL backbone probe when TCP is
// delayed, reported through cf-route-updater /city-ping (changsha-ct).
// Correct every path that feeds a view, Taiwan only, only while the
// city-ping data is fresh (<10 min): /api/servers (scalar + ping series +
// latestReportUpdates replay), /api/server (detail legend scalar),
// /api/history/all (history chart series, delta subtracted to keep shape),
// and live WebSocket batchUpdate samples. Other carriers (cu/cm/node_1)
// match city-ping as-is and are left untouched; loss series stay real.
(function(){
  if(window.__koalaCtFix)return;window.__koalaCtFix=1;
  var CITY='https://cf-route-updater.john-box01.workers.dev/city-ping';
  var cityCache=null,cityAt=0,idName={},lastDelta=0;
  try{idName=JSON.parse(localStorage.getItem('koala-id-name')||'{}')||{};}catch(e){idName={};}
  function saveIds(){try{localStorage.setItem('koala-id-name',JSON.stringify(idName));}catch(e){}}
  function ctNode(){
    var e=cityCache&&cityCache['台灣'];
    if(!e||!e.nodes)return null;
    var at=e.updated_at?Date.parse(e.updated_at):cityAt;
    if(!at||at>Date.now()+300000||Date.now()-at>1800000)return null; // v79 audit#9: grace 30min, banner after 10min (see below)
    var n=e.nodes.find(function(x){return x.key==='changsha-ct';});
    // v80 #1 sanity guard: TW->Changsha real ~28ms; reject impossible TTL-probe distortion
    if(!n||typeof n.ms!=='number'||n.ms<18||n.ms>60||(typeof n.loss==='number'&&n.loss>20))return null;
    return n;
  }
  function ctMs(name){if(name!=='台灣')return null;var n=ctNode();return n?n.ms:null;}
  function median(a){if(!a.length)return null;var b=a.slice().sort(function(x,y){return x-y;});return b[Math.floor(b.length/2)];}
  // Subtract the near-constant CT delay from a series, keeping its shape.
  function correctSeries(rows,field,ms){
    if(!Array.isArray(rows))return;
    var vals=[];
    rows.forEach(function(r){if(r&&typeof r[field]==='number'&&r[field]>0)vals.push(r[field]);});
    var med=median(vals.slice(-20));
    if(med==null)return;
    var delta=med-ms;
    if(delta<=80||delta>400)return;
    lastDelta=delta;
    rows.forEach(function(r){
      if(r&&typeof r[field]==='number'&&r[field]>ms+80)r[field]=Math.max(1,Math.round(r[field]-delta));
    });
  }
  function correctScalar(d,ms,loss){
    if(!d||typeof d!=='object')return;
    if(typeof d.ping_ct==='number'&&d.ping_ct>ms+80){
      lastDelta=d.ping_ct-ms; if(lastDelta>400)lastDelta=0;
      d.ping_ct=(lastDelta>80&&d.__koalaLive)?Math.max(1,Math.round(d.ping_ct-lastDelta)):ms;
    }
    if(typeof loss==='number'&&typeof d.loss_ct==='number')d.loss_ct=loss;
    if(Array.isArray(d.ping))correctSeries(d.ping,'ct',ms);
  }
  function correctUpdates(updates){
    var n=ctNode();if(!n||!Array.isArray(updates))return false;
    var changed=false;
    updates.forEach(function(u){
      if(!u||idName[u.serverId]!=='台灣')return;
      (u.samples||[]).forEach(function(smp){
        var d=smp&&(smp.data||smp.payload||smp.metrics);
        if(d&&typeof d.ping_ct==='number'&&d.ping_ct>n.ms+80){
          var raw=d.ping_ct;
          d.ping_ct=(lastDelta>80)?Math.max(1,Math.round(raw-lastDelta)):n.ms;
          if(typeof n.loss==='number'&&typeof d.loss_ct==='number')d.loss_ct=n.loss;
          if(Array.isArray(d.ping))correctSeries(d.ping,'ct',n.ms);
          changed=true;
        }
      });
    });
    return changed;
  }
  // Live WebSocket samples carry the delayed scalar ping_ct and would
  // overwrite the corrected value; rewrite them on the way in.
  var OrigWS=window.WebSocket;
  if(OrigWS&&!window.__koalaWsFix){window.__koalaWsFix=1;
    window.WebSocket=function(url,protocols){var ws=protocols?new OrigWS(url,protocols):new OrigWS(url);
      var origAdd=ws.addEventListener.bind(ws);
      ws.addEventListener=function(type,fn,opts){
        if(type!=='message'||typeof fn!=='function')return origAdd(type,fn,opts);
        return origAdd(type,function(ev){
          try{var msg=JSON.parse(ev.data);
            if(msg&&msg.type==='batchUpdate'&&correctUpdates(msg.updates)){
              ev=new MessageEvent('message',{data:JSON.stringify(msg)});
            }}catch(e){}
          fn(ev);
        },opts);};
      return ws;};
    window.WebSocket.prototype=OrigWS.prototype;
    ['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){window.WebSocket[k]=OrigWS[k];});
  }
  var origFetch=window.fetch;
  function loadCity(){
    if(cityCache&&Date.now()-cityAt<60000)return Promise.resolve(cityCache);
    return Promise.race([origFetch(CITY),new Promise(function(_,rej){setTimeout(rej,4000);})]).then(function(r){return r.json();}).then(function(j){
      if(j&&j.ok){cityCache=j.servers;cityAt=Date.now();}
      return cityCache;
    }).catch(function(){return cityCache;});
  }
  function learnIds(servers){
    if(!Array.isArray(servers))return;
    var changed=false;
    servers.forEach(function(s){if(s&&s.id&&s.name&&idName[s.id]!==s.name){idName[s.id]=s.name;changed=true;}});
    if(changed)saveIds();
  }
  function jsonResponse(resp,data){
    return new Response(JSON.stringify(data),{status:resp.status,statusText:resp.statusText,headers:resp.headers});
  }
  window.fetch=function(input,init){
    if(location.hash.indexOf('admin')!==-1)return origFetch.apply(this,arguments); // audit#6 admin untouched
    var url=typeof input==='string'?input:(input&&input.url)||'';
    var p=origFetch.apply(this,arguments);
    try{var u=new URL(url,location.href); if(u.origin!==location.origin||!/^\/api\/(servers|server|history\/all)$/.test(u.pathname)||(init&&init.method&&init.method!=='GET'))return p;}catch(e){return p;}
    var isServers=url.indexOf('/api/servers')!==-1;
    var isServer=!isServers&&url.indexOf('/api/server')!==-1;
    var isHistory=url.indexOf('/api/history/all')!==-1;
    if(!isServers&&!isServer&&!isHistory)return p;
    return Promise.all([p,loadCity()]).then(function(res){
      var resp=res[0];
      return resp.clone().json().then(function(data){
        var n=ctNode();
        if(isServers){
          if(!data||!data.servers)return resp;
          learnIds(data.servers);
          if(!n)return resp;
          data.servers.forEach(function(s){
            if(s.name!=='台灣')return; // CT delay correction only for Taiwan source; US/KR native TCP is real
            correctScalar(s,n.ms,n.loss);
          });
          correctUpdates(data.latestReportUpdates);
          return jsonResponse(resp,data);
        }
        if(isServer){
          var s=(data&&data.data&&typeof data.data==='object')?data.data:data;
          if(!s||typeof s!=='object')return resp;
          if(s.id&&s.name)learnIds([s]);
          if(!n||s.name!=='台灣')return resp;
          correctScalar(s,n.ms,n.loss);
          correctUpdates(s.latestReportUpdates);
          return jsonResponse(resp,data);
        }
        // /api/history/all?id=... : array of rows (or {data:[...]})
        var rows=Array.isArray(data)?data:(data&&Array.isArray(data.data)?data.data:null);
        if(!rows||!rows.length||!n)return resp;
        var idMatch=url.match(/[?&]id=([^&]+)/);
        var id=idMatch?decodeURIComponent(idMatch[1]):null;
        var isTW=(id&&idName[id]==='台灣')||rows[0].region==='TW';
        if(!isTW)return resp;
        if(id&&idName[id]!=='台灣'){idName[id]='台灣';saveIds();}
        correctSeries(rows,'ping_ct',n.ms);
        return jsonResponse(resp,data);
      }).catch(function(){return resp;});
    });
  };
  loadCity();
  setInterval(function(){if(!document.hidden)loadCity();},120000);
  // v79 audit#9: visible notice when correction data stale, instead of silent 276ms jump
  setInterval(function(){try{var e=cityCache&&cityCache['台灣'];var at=e&&e.updated_at?Date.parse(e.updated_at):cityAt;var stale=!at||Date.now()-at>1800000;var b=document.getElementById('koala-ct-stale');if(stale&&!b){b=document.createElement('div');b.id='koala-ct-stale';b.textContent='⚠ 台灣電信延遲校正數據已過期（>30分鐘），顯示值可能偏高';b.style.cssText='position:fixed;left:50%;transform:translateX(-50%);bottom:14px;z-index:99999;background:rgba(60,20,20,.92);color:#fecaca;padding:8px 14px;border-radius:999px;font-size:12px;border:1px solid rgba(248,113,113,.5)';document.body.appendChild(b);}else if(!stale&&b)b.remove();}catch(e){}},30000); // keep correction fresh on long-open pages
  // Detail pages may never fetch /api/servers, leaving WS samples unmapped;
  // learn id->name once if we do not know the Taiwan id yet.
  var knownTW=Object.keys(idName).some(function(k){return idName[k]==='台灣';});
  if(!knownTW){
    origFetch('/api/servers').then(function(r){return r.json();}).then(function(d){
      if(d)learnIds(d.servers);
    }).catch(function(){});
  }
})();
// Koala v49 premium minimal
(function(){if(window.__koalaV49)return;window.__koalaV49=1;
/* v79 audit#6: global MutationObserver delay removed (affected Vue/admin); koala observers are native + self-throttled where needed */
var IDS=['koala-visitor','koala-globe','koala-overview','koala-arena','koala-funbar','koala-story','koala-sky','koala-sparkles','koala-top','koala-intro-v37','koala-prepaint'];
function dedupe(){IDS.forEach(function(id){var all=document.querySelectorAll('#'+id);for(var i=1;i<all.length;i++)all[i].remove();});}
function order(){dedupe();var v=document.getElementById('koala-visitor');if(v&&v.parentNode&&v.parentNode.firstElementChild!==v){var a=document.querySelector('.terminal-header,.main-panel,.nav-area,.global-stats');if(a&&a.parentNode===v.parentNode)v.parentNode.insertBefore(v,a);else v.parentNode.insertBefore(v,v.parentNode.firstChild);}}document.addEventListener('DOMContentLoaded',order);[300,1000,2500,5000].forEach(function(ms){setTimeout(order,ms)});})();

// koala-force-dark-v6: pin dark theme, strip light class
(function(){
  try{localStorage.setItem('theme_preference','dark');}catch(e){}
  function f(){
    if(!document.body)return;
    if(document.body.classList.contains('light'))document.body.classList.remove('light');
    document.documentElement.style.colorScheme='dark';
  }
  f();
  document.addEventListener('DOMContentLoaded',f);
  if(document.body)new MutationObserver(f).observe(document.body,{attributes:true,attributeFilter:['class']});
})();


// Taiwan flag fix: upstream maps TW -> cn flag; show ROC flag instead.
(function(){var SRC="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20640%20480%22%3E%3Crect%20width%3D%22640%22%20height%3D%22480%22%20fill%3D%22%23fe0000%22%2F%3E%3Crect%20width%3D%22320%22%20height%3D%22240%22%20fill%3D%22%23000095%22%2F%3E%3Cg%20fill%3D%22%23fff%22%3E%3Cpolygon%20points%3D%22199.6%2C114.4%20238.0%2C120.0%20199.6%2C125.6%22%2F%3E%3Cpolygon%20points%3D%22197.1%2C135.0%20227.5%2C159.0%20191.5%2C144.6%22%2F%3E%3Cpolygon%20points%3D%22184.6%2C151.5%20199.0%2C187.5%20175.0%2C157.1%22%2F%3E%3Cpolygon%20points%3D%22165.6%2C159.6%20160.0%2C198.0%20154.4%2C159.6%22%2F%3E%3Cpolygon%20points%3D%22145.0%2C157.1%20121.0%2C187.5%20135.4%2C151.5%22%2F%3E%3Cpolygon%20points%3D%22128.5%2C144.6%2092.5%2C159.0%20122.9%2C135.0%22%2F%3E%3Cpolygon%20points%3D%22120.4%2C125.6%2082.0%2C120.0%20120.4%2C114.4%22%2F%3E%3Cpolygon%20points%3D%22122.9%2C105.0%2092.5%2C81.0%20128.5%2C95.4%22%2F%3E%3Cpolygon%20points%3D%22135.4%2C88.5%20121.0%2C52.5%20145.0%2C82.9%22%2F%3E%3Cpolygon%20points%3D%22154.4%2C80.4%20160.0%2C42.0%20165.6%2C80.4%22%2F%3E%3Cpolygon%20points%3D%22175.0%2C82.9%20199.0%2C52.5%20184.6%2C88.5%22%2F%3E%3Cpolygon%20points%3D%22191.5%2C95.4%20227.5%2C81.0%20197.1%2C105.0%22%2F%3E%3Ccircle%20cx%3D%22160%22%20cy%3D%22120%22%20r%3D%2236%22%2F%3E%3C%2Fg%3E%3Ccircle%20cx%3D%22160%22%20cy%3D%22120%22%20r%3D%2236%22%20fill%3D%22none%22%20stroke%3D%22%23000095%22%20stroke-width%3D%224%22%2F%3E%3C%2Fsvg%3E";function fix(){document.querySelectorAll('img').forEach(function(img){var alt=(img.getAttribute('alt')||'').toUpperCase();var card=img.closest('.server-card,tr');var txt=card?card.textContent:'';if((alt==='TW'||(alt==='CN'&&txt.includes('台灣')))&&!img.dataset.roc){img.dataset.roc='1';img.src=SRC;img.alt='TW';img.title='台灣';}});}fix();new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','alt']});setInterval(function(){if(!document.hidden)fix();},30000);})();
// Hunan city-level latency (TCP 443) injected into each server card.
// Data: cf-route-updater /city-ping, reported by each VPS every 2 min.
(function () {
  var API = 'https://cf-route-updater.john-box01.workers.dev/city-ping';
  var data = null;
  function color(ms) {
    if (ms === null || ms === undefined) return '#f87171';
    if (ms < 80) return '#7dd3fc';
    if (ms < 150) return '#fde68a';
    return '#f9a8d4';
  }

  function matchName(card,data){
    var head=card.querySelector('.server-name,.host-name,.server-card-header,.card-title');
    var ht=head?head.textContent:'';
    var names=Object.keys(data).sort(function(a,b){return b.length-a.length;});
    for(var i=0;i<names.length;i++){if(ht.indexOf(names[i])!==-1)return names[i];}
    for(var j=0;j<names.length;j++){if(card.textContent.indexOf(names[j])!==-1)return names[j];}
    return null;
  }
  function render() {
    if (!data) return;
    document.querySelectorAll('.server-card').forEach(function (card) {
      var name = matchName(card,data);
      if (!name) return;
      var box = card.querySelector('.city-ping-box');
      if (!box) {
        box = document.createElement('div');
        box.className = 'city-ping-box';
        box.style.cssText = 'margin:10px 14px 14px;padding:11px 12px 12px;border-radius:14px;background:rgba(0,0,0,.28);border:1px solid rgba(249,168,212,.16)';
        card.appendChild(box);
      }
      var ctVals=data[name].nodes.filter(function(x){return x.key&&x.key.slice(-3)==='-ct'&&typeof x.ms==='number';}).map(function(x){return x.ms;}).sort(function(a,b){return a-b;});
      var ctMed=ctVals.length?ctVals[Math.floor(ctVals.length/2)]:null;
      var rows = data[name].nodes.map(function (n) {
        var implausible=(ctMed&&n.key&&n.key.slice(-3)==='-ct'&&typeof n.ms==='number'&&n.ms<ctMed*0.55&&(n.loss||0)>=20);
        if(implausible)n={key:n.key,name:n.name,ms:null,loss:n.loss,samples:n.samples,anomaly:true};
        var carrier = n.name.indexOf('電信') !== -1 ? 'ct' : (n.name.indexOf('聯通') !== -1 ? 'cu' : 'cm');
        var val = n.anomaly ? '⚠異常' : (n.ms === null ? 'Timeout' : n.ms + 'ms');
        var pct = n.ms === null ? 100 : Math.max(8, Math.min(100, n.ms / 2));
        var loss = (typeof n.loss === 'number') ? '<span class="city-loss' + (n.loss > 0 ? ' bad' : '') + '">丟包 ' + n.loss + '%' + (n.samples?'·'+n.samples+'樣本':'') + '</span>' : '';
        return '<div class="city-chip ' + carrier + '">' +
          '<span class="city-dot"></span><span class="city-name">' + n.name + '</span>' +
          '<span class="city-val"><b>' + val + '</b>' + loss + '</span>' +
          '<span class="city-bar"><i style="width:' + pct + '%"></i></span></div>';
      }).join('');
      var upd=data[name].updated_at?Date.parse(data[name].updated_at):0;
      var staleTxt=(!upd||Date.now()-upd>600000)?' · ⚠數據偏舊':'';
      var html = '<div class="city-title">湖南市級 · TCP443' + staleTxt + '</div>' +
        '<div class="city-grid">' + rows + '</div>';
      if (box.innerHTML !== html) box.innerHTML = html;
    });
  }
  function load() {
    fetch(API).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) { data = j.servers; render(); }
    }).catch(function () { /* keep last data */ });
  }
  load();
  setInterval(function(){if(!document.hidden)load();},60000);
  new MutationObserver(function(){if(render._q)return;render._q=1;requestAnimationFrame(function(){render._q=0;render();});}).observe(document.documentElement, { childList: true, subtree: true });
})();

// Streaming unlock per server card (v63 RegionRestrictionCheck style):
// Multination + per-country section auto-detected on each VPS by
// cf-city-ping.py (cached 6h), reported via cf-route-updater.
// Logic adapted from lmc999/RegionRestrictionCheck.
(function () {
  var API = 'https://cf-route-updater.john-box01.workers.dev/stream-unlock';
  var LABELS = {
    dazn:'Dazn', disney:'Disney+', netflix:'Netflix', youtube:'YouTube Premium',
    primevideo:'Amazon Prime Video', tvbanywhere:'TVBAnywhere+', spotify:'Spotify',
    onetrust:'OneTrust 地區', iqiyi:'iQiyi 海外地區', bing:'Bing 地區',
    apple:'Apple 地區', youtube_cdn:'YouTube CDN', netflix_cdn:'Netflix CDN',
    chatgpt:'ChatGPT', gemini:'Google Gemini', claude:'Claude',
    wikipedia:'Wikipedia 可編輯', googleplay:'Google Play',
    google_captcha:'Google 搜尋驗證', steam:'Steam 貨幣', reddit:'Reddit',
    sdggge:'SD 鋼彈 G 世代', bahamut:'巴哈姆特動畫瘋',
    kktv:'KKTV', litv:'LiTV', myvideo:'MyVideo', '4gtv':'4GTV.TV',
    linetv:'LineTV.TW', hami:'Hami Video', catchplay:'CatchPlay+',
    hbomax:'HBO Max', sonyliv:'SonyLiv', bilibili_tw:'Bilibili 台灣限定',
    wavve:'Wavve', tving:'Tving', watcha:'WATCHA', coupang:'Coupang Play',
    spotv:'SPOTV NOW', navertv:'Naver TV', afreeca:'Afreeca TV', kbs:'KBS',
    paramount:'Paramount+', discovery:'Discovery+', acorn:'Acorn TV',
    britbox:'BritBox', nbatv:'NBA TV', tlcgo:'TLC GO', shudder:'Shudder',
    fubo:'Fubo TV', tubi:'Tubi TV', pluto:'Pluto TV', kocowa:'KOCOWA',
    amcplus:'AMC+', fox:'FOX', hulu:'Hulu', nfl:'NFL+', espn:'ESPN+',
    mgmplus:'MGM+', starz:'Starz', philo:'Philo', fxnow:'FXNOW',
    crackle:'Crackle', cwtv:'CW TV', aetv:'A&E TV', nbctv:'NBC TV',
    sling:'Sling TV', encoretvb:'encoreTVB', peacock:'Peacock TV',
    popcornflix:'Popcornflix', crunchyroll:'Crunchyroll',
    directv:'DirecTV Stream', metaai:'Meta AI'
  };
  // v66: film-strip icon (option C), refined line SVG icons in glowing circles (Fig2 style), no cheap emoji
  var SICONS = {
    film:'<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M9.5 3v18M14.5 3v18M6 7.5h3.5M6 12h3.5M6 16.5h3.5M14.5 7.5H18M14.5 12H18M14.5 16.5H18"/><path d="M10.8 10.2v3.6l3-1.8z"/>',
    globe:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/>',
    pin:'<path d="M12 21s-7-5.6-7-11a7 7 0 0 1 14 0c0 5.4-7 11-7 11z"/><circle cx="12" cy="10" r="2.6"/>'
  };
  function sico(name, cls) {
    return '<i class="stream-ico ' + (cls || '') + '" aria-hidden="true">' +
      '<svg viewBox="0 0 24 24">' + SICONS[name] + '</svg></i>';
  }
  var GROUP_LABELS = { multination: sico('globe','cyan') + '<span>多國 Multination</span>',
    tw: sico('pin','green') + '<span>🇹🇼 台灣 Taiwan</span>',
    kr: sico('pin','violet') + '<span>🇰🇷 韓國 Korea</span>',
    us: sico('pin','pink') + '<span>🇺🇸 北美 · 美國 North America</span>' };
  var data = null;
  function pill(key, v) {
    v = v || {};
    var badge, cls;
    if (v.status === 'unlocked') { badge = '✓ ' + (v.region || 'Yes'); cls = 'ok'; }
    else if (v.status === 'info') { badge = v.region || '—'; cls = 'info'; }
    else if (v.status === 'risky') { badge = (v.region || '') + ' Risky'; cls = 'unk'; }
    else if (v.status === 'blocked') { badge = '✗ No' + (v.region ? ' ('+v.region+')' : ''); cls = 'no'; }
    else { badge = 'Failed'; cls = 'unk'; }
    return '<span class="stream-pill ' + cls + '"><span class="stream-name">' +
      (LABELS[key] || key) + '</span><span class="stream-badge">' + badge +
      '</span></span>';
  }

  function matchName(card,data){
    var head=card.querySelector('.server-name,.host-name,.server-card-header,.card-title');
    var ht=head?head.textContent:'';
    var names=Object.keys(data).sort(function(a,b){return b.length-a.length;});
    for(var i=0;i<names.length;i++){if(ht.indexOf(names[i])!==-1)return names[i];}
    for(var j=0;j<names.length;j++){if(card.textContent.indexOf(names[j])!==-1)return names[j];}
    return null;
  }
  function render() {
    if (!data) return;
    document.querySelectorAll('.server-card').forEach(function (card) {
      var name = matchName(card,data);
      if (!name) return;
      var box = card.querySelector('.stream-unlock-box');
      if (!box) {
        box = document.createElement('div');
        box.className = 'stream-unlock-box';
        box.style.cssText = 'margin:10px 14px 14px;padding:11px 12px 12px;border-radius:14px;background:rgba(0,0,0,.28);border:1px solid rgba(249,168,212,.16)';
        card.appendChild(box);
      }
      var entry = data[name], svc = entry.services || {};
      var groups = entry.groups || {};
      if (!Object.keys(groups).length) {
        groups = { multination: ['bahamut','netflix','disney','youtube','chatgpt'] };
      }
      // v67 dedupe: Bahamut in country section -> drop from multination
      var seen = {};
      Object.keys(groups).forEach(function (g) {
        if (g !== 'multination') groups[g].forEach(function (k) { seen[k] = 1; });
      });
      if (groups.multination)
        groups.multination = groups.multination.filter(function (k) { return !seen[k]; });
      var checked = entry.checked_at ? new Date(entry.checked_at) : null;
      var checkedTxt = checked && !isNaN(checked)
        ? '檢測於 ' + checked.toLocaleString('zh-TW', {timeZone:'Asia/Taipei',hour12:false, month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'}) + ' (台北時間) · 每 3 小時更新' + ((Date.now()-checked.getTime()>3.5*3600000)?' · ⚠數據偏舊':'')
        : '';
      var html = '<div class="stream-title">' + sico('film','pink') + '<span>串流解鎖</span>' +
        (checkedTxt ? '<span class="stream-checked">' + checkedTxt + '</span>' : '') + '</div>';
      Object.keys(groups).forEach(function (g) {
        html += '<div class="stream-group">' + (GROUP_LABELS[g] || g) + '</div>' +
          '<div class="stream-pills">' +
          groups[g].map(function (k) { return pill(k, svc[k]); }).join('') +
          '</div>';
      });
      if (box.innerHTML !== html) box.innerHTML = html;
    });
  }
  function load() {
    fetch(API).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) { data = j.servers; render(); }
    }).catch(function () { /* keep last data */ });
  }
  load();
  setInterval(function(){if(!document.hidden)load();},120000);
  new MutationObserver(function(){if(render._q)return;render._q=1;requestAnimationFrame(function(){render._q=0;render();});}).observe(document.documentElement, { childList: true, subtree: true });
})();

// koala-beauty-v2: entrance animation + back-to-top
(function(){
  function tag(){document.querySelectorAll('.server-card:not(.koala-in)').forEach(function(c,i){c.style.animationDelay=(i%3)*0.08+'s';c.classList.add('koala-in');});}
  tag();new MutationObserver(tag).observe(document.documentElement,{childList:true,subtree:true});
  var b=document.createElement('button');b.id='koala-top';b.textContent='↑';b.title='回到頂部';
  b.onclick=function(){window.scrollTo({top:0,behavior:'smooth'});};
  document.body.appendChild(b);
  addEventListener('scroll',function(){b.classList.toggle('show',scrollY>500);},{passive:true});
})();

// koala-visitor-v1: greeting banner with visitor IP/origin/system
(function(){
  var API='https://cf-route-updater.john-box01.workers.dev/visitor';
  var COUNTRY={TW:'台灣',HK:'香港',MO:'澳門',CN:'中國大陸',JP:'日本',KR:'韓國',
    US:'美國',CA:'加拿大',GB:'英國',DE:'德國',FR:'法國',NL:'荷蘭',SG:'新加坡',
    MY:'馬來西亞',TH:'泰國',VN:'越南',PH:'菲律賓',ID:'印尼',AU:'澳洲',NZ:'紐西蘭',
    IN:'印度',RU:'俄羅斯',CH:'瑞士',SE:'瑞典',ES:'西班牙',IT:'義大利',BR:'巴西'};
  function flag(cc){
    if(!cc||cc.length!==2)return'';
    return String.fromCodePoint(0x1F1E6+cc.charCodeAt(0)-65,0x1F1E6+cc.charCodeAt(1)-65);
  }
  function greeting(){
    var h=new Date().getHours();
    if(h>=5&&h<11)return'早上好';
    if(h>=11&&h<14)return'午安';
    if(h>=14&&h<18)return'下午好';
    if(h>=18&&h<23)return'晚上好';
    return'夜深了';
  }
  function systemInfo(){
    var ua=navigator.userAgent||'',m,os='未知系統',dev='';
    if(/iPhone/.test(ua)){dev='iPhone';m=ua.match(/iPhone OS (\d+)[_.](\d+)/);os='iOS'+(m?' '+m[1]+'.'+m[2]:'');}
    else if(/iPad/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1)){
      dev='iPad';m=ua.match(/OS (\d+)[_.](\d+)/);os='iPadOS'+(m?' '+m[1]+'.'+m[2]:'');}
    else if(/Android/.test(ua)){m=ua.match(/Android (\d+(?:\.\d+)?)/);os='Android'+(m?' '+m[1]:'');
      dev=/Mobile/.test(ua)?'Android 手機':'Android 平板';}
    else if(/Windows NT 10/.test(ua)){os='Windows 10/11';dev='電腦';}
    else if(/Windows NT/.test(ua)){os='Windows';dev='電腦';}
    else if(/Mac OS X/.test(ua)){m=ua.match(/Mac OS X (\d+)[_.](\d+)/);os='macOS'+(m?' '+m[1]+'.'+m[2]:'');dev='Mac';}
    else if(/Linux/.test(ua)){os='Linux';dev='電腦';}
    var br='瀏覽器';
    if(/Edg\//.test(ua))br='Edge';
    else if(/OPR\//.test(ua))br='Opera';
    else if(/CriOS\//.test(ua))br='Chrome';
    else if(/FxiOS\//.test(ua))br='Firefox';
    else if(/Chrome\//.test(ua))br='Chrome';
    else if(/Firefox\//.test(ua))br='Firefox';
    else if(/Safari\//.test(ua))br='Safari';
    return{os:os,dev:dev,br:br};
  }
  var info=null;
  var ICONS={
    ip:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/>',
    pin:'<path d="M12 21s-7-5.6-7-11a7 7 0 0 1 14 0c0 5.4-7 11-7 11z"/><circle cx="12" cy="10" r="2.6"/>',
    device:'<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
    compass:'<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
    signal:'<path d="M4 18v-3M8.5 18v-6M13 18V8M17.5 18V4"/>',
    clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>'
  };
  function chip(label,value,icon){
    if(!value)return'';
    return '<span class="kv-chip"><i class="kv-ico" aria-hidden="true"><svg viewBox="0 0 24 24">'+ICONS[icon]+'</svg></i><b>'+label+'</b><span class="kv-val"></span></span>';
  }
  function build(){
    var el=document.getElementById('koala-visitor');
    if(!el){
      el=document.createElement('div');
      el.id='koala-visitor';
    }
    var now=new Date();
    var week='日一二三四五六'[now.getDay()];
    var sys=systemInfo();
    var place='';
    if(info){
      var parts=[];
      if(info.country)parts.push(flag(info.country)+' '+(COUNTRY[info.country]||info.country));
      if(info.region&&info.region!==info.city)parts.push(info.region);
      if(info.city)parts.push(info.city);
      place=parts.join(' · ');
    }
    var rows=[
      ['IP',info&&info.ip,'ip'],
      ['來自',place,'pin'],
      ['系統',(sys.dev?sys.dev+' · ':'')+sys.os,'device'],
      ['瀏覽器',sys.br,'compass'],
      ['網絡',info&&info.org,'signal'],
      ['時區',(info&&info.timezone)||Intl.DateTimeFormat().resolvedOptions().timeZone,'clock']
    ].filter(function(r){return r[1];});
    el.innerHTML='<div class="kv-head"><div class="kv-eyebrow">KOALA DOMAIN · VISITOR</div>'+
      '<div class="kv-title">'+greeting()+'，歡迎來到小考拉的 VPS 探針</div>'+
      '<div class="kv-sub">今天是 '+(now.getMonth()+1)+' 月 '+now.getDate()+' 日 · 星期'+week+
      '，很高興見到你</div></div><div class="kv-chips">'+
      rows.map(function(r){return chip(r[0],r[1],r[2]);}).join('')+'</div>';
    var spans=el.querySelectorAll('.kv-chip .kv-val');
    rows.forEach(function(r,i){if(spans[i])spans[i].textContent=r[1];});
    return el;
  }
  function place(){
    var el=build();
    if(el.parentNode)return;
    var anchor=document.querySelector('.main-panel')||
      document.querySelector('.terminal-header')||document.querySelector('.nav-area');
    if(anchor&&anchor.parentNode){anchor.parentNode.insertBefore(el,anchor);return;}
    var stats=document.querySelector('.global-stats')||document.querySelector('.mikus-global-stats');
    if(stats&&stats.parentNode){stats.parentNode.insertBefore(el,stats);return;}
    var app=document.getElementById('app')||document.body;
    if(app)app.insertBefore(el,app.firstChild);
  }
  function start(){
    place();
    new MutationObserver(function(){
      if(!document.getElementById('koala-visitor'))place();
    }).observe(document.documentElement,{childList:true,subtree:true});
    fetch(API).then(function(r){return r.json();}).then(function(j){
      if(j&&j.ok){info=j;var old=document.getElementById('koala-visitor');
        if(old)old.remove();place();}
    }).catch(function(){/* greeting still shows without IP info */});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-visitor-end

// koala-decor-v6: sparkles, scroll bar, card accents, live clock
(function(){
  function sparkles(){return;
    var box=document.createElement('div');box.id='koala-sparkles';box.setAttribute('aria-hidden','true');
    for(var i=0;i<12;i++){
      var s=document.createElement('i'),sz=(Math.random()*2.4+1.2).toFixed(1);
      s.style.width=sz+'px';s.style.height=sz+'px';
      s.style.left=(Math.random()*100)+'%';s.style.top=(Math.random()*100)+'%';
      s.style.setProperty('--d',(3+Math.random()*4.5).toFixed(1)+'s');
      s.style.setProperty('--o',(0.25+Math.random()*0.5).toFixed(2));
      s.style.animationDelay=(Math.random()*5).toFixed(1)+'s';
      if(i%5===0)s.style.background='#a7f3d0';
      else if(i%3===0)s.style.background='#c4b5fd';
      box.appendChild(s);
    }
    document.body.appendChild(box);
  }
  function scrollBar(){
    var bar=document.getElementById('koala-scroll');
    if(!bar){bar=document.createElement('div');bar.id='koala-scroll';document.body.appendChild(bar);}
    var h=document.documentElement;
    var max=h.scrollHeight-h.clientHeight;
    bar.style.width=(max>0?(h.scrollTop/max*100):0)+'%';
  }
  function accents(){
    document.querySelectorAll('.server-card').forEach(function(card,i){
      if(!card.dataset.koalaAccent){
        var t=card.textContent||'';
        card.dataset.koalaAccent=/韓國|Oracle/.test(t)?'kr':(/台灣|Neburst/.test(t)?'tw':'us');
      }
      if(!card.classList.contains('koala-in')){
        card.style.animationDelay=(i*0.09)+'s';
        card.classList.add('koala-in');
      }
    });
  }
  function clock(){
    var chips=document.querySelector('#koala-visitor .kv-chips');
    if(!chips)return;
    var el=chips.querySelector('.kv-clock');
    if(!el){
      el=document.createElement('span');el.className='kv-chip kv-clock';
      el.innerHTML='<i class="kv-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg></i><b>現在</b><span class="kv-val"></span>';
      chips.appendChild(el);
    }
    var n=new Date(),p=function(x){return String(x).padStart(2,'0');};
    var txt=p(n.getHours())+':'+p(n.getMinutes())+':'+p(n.getSeconds());
    var span=el.querySelector('.kv-val');
    if(span&&span.textContent!==txt)span.textContent=txt;
  }
  function run(){if(!document.body)return;sparkles();accents();clock();scrollBar();}
  run();
  document.addEventListener('DOMContentLoaded',run);
  window.addEventListener('scroll',scrollBar,{passive:true});
  setInterval(function(){if(!document.hidden)clock();},1000);
  new MutationObserver(function(){accents();clock();})
    .observe(document.documentElement,{childList:true,subtree:true});
})();
// koala-decor-end



// koala-overview-v7: live overview dashboard from /api/servers
(function(){
  var ACCENT={'美國':'#f472b6','韓國春川':'#818cf8','台灣':'#34d399'};
  var FLAG={'US':'🇺🇸 ','KR':'🇰🇷 ','TW':'🇹🇼 '};
  var ORDER={'台灣':0,'韓國春川':1,'美國':2};
  function el(tag,cls,text){
    var e=document.createElement(tag);
    if(cls)e.className=cls;
    if(text!=null)e.textContent=text;
    return e;
  }
  function fmtSpeed(b){
    if(b==null||isNaN(b))return '—';
    if(b<1024)return b.toFixed(0)+' B/s';
    if(b<1048576)return (b/1024).toFixed(1)+' KB/s';
    return (b/1048576).toFixed(2)+' MB/s';
  }
  function build(){
    var box=document.getElementById('koala-overview');
    if(box)return box;
    box=el('div');box.id='koala-overview';
    var head=el('div','ko-head');
    head.appendChild(el('span','ko-title','即時總覽 · 誰最快'));
    var upd=el('span','ko-updated','載入中…');upd.id='ko-updated';
    head.appendChild(upd);
    head.appendChild(el('span','ko-spacer'));
    var share=el('button','ko-btn');share.innerHTML='<i class="ko-btn-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M10 14a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg></i><span>分享面板</span>';
    share.type='button';
    share.addEventListener('click',function(){
      var url=location.origin+location.pathname;
      function done(){var orig=share.innerHTML;share.innerHTML='<i class="ko-btn-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 12.5l5 5L20 6.5"/></svg></i><span>已複製連結</span>';
        setTimeout(function(){share.innerHTML=orig;},2200);}
      if(navigator.share){navigator.share({title:document.title,url:url}).catch(function(){});}
      else if(navigator.clipboard&&navigator.clipboard.writeText){
        navigator.clipboard.writeText(url).then(done).catch(function(){});
      }
    });
    head.appendChild(share);
    var refresh=el('button','ko-btn','↻ 刷新');
    refresh.type='button';
    refresh.addEventListener('click',function(){load(true);});
    head.appendChild(refresh);
    box.appendChild(head);
    var grid=el('div','ko-grid');grid.id='ko-grid';
    box.appendChild(grid);
    box.appendChild(el('div','ko-foot','小考拉的 VPS 探針 · 湖南三網延遲每 20 秒自動更新 · 線路標籤由 VPS 每 6 小時自動實測'));
    return box;
  }
  function place(){
    var box=build();
    var globe=document.getElementById('koala-globe');
    if(globe&&globe.parentNode){
      if(box.parentNode!==globe.parentNode||box.previousSibling!==globe)
        globe.parentNode.insertBefore(box,globe.nextSibling);
      return;
    }
    if(box.parentNode)return;
    var visitor=document.getElementById('koala-visitor');
    if(visitor&&visitor.parentNode){
      visitor.parentNode.insertBefore(box,visitor.nextSibling);return;
    }
    var anchor=document.querySelector('.main-panel');
    if(anchor&&anchor.parentNode)anchor.parentNode.insertBefore(box,anchor.nextSibling);
  }
  function spark(cv,vals,color){
    var dpr=Math.min(1.25,window.devicePixelRatio||1);
    var w=cv.clientWidth||260,h=38;
    cv.width=w*dpr;cv.height=h*dpr;
    var ctx=cv.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,w,h);var KL=document.documentElement.getAttribute('data-koala-theme')==='kaoruhana';/*koala-globe-light-v32*/
    if(vals.length<2)return;
    var mn=Math.min.apply(null,vals),mx=Math.max.apply(null,vals);
    if(mx-mn<8){mx+=4;mn=Math.max(0,mn-4);}
    var pts=vals.map(function(v,i){
      return [4+(w-8)*i/(vals.length-1),h-5-(h-12)*(v-mn)/(mx-mn)];
    });
    var grad=ctx.createLinearGradient(0,0,0,h);
    grad.addColorStop(0,color+'55');grad.addColorStop(1,color+'00');
    ctx.beginPath();
    pts.forEach(function(p,i){if(i===0)ctx.moveTo(p[0],p[1]);else ctx.lineTo(p[0],p[1]);});
    ctx.lineTo(pts[pts.length-1][0],h);ctx.lineTo(pts[0][0],h);ctx.closePath();
    ctx.fillStyle=grad;ctx.fill();
    ctx.beginPath();
    pts.forEach(function(p,i){if(i===0)ctx.moveTo(p[0],p[1]);else ctx.lineTo(p[0],p[1]);});
    ctx.strokeStyle=color;ctx.lineWidth=2;ctx.lineJoin='round';
    ctx.shadowColor=color;ctx.shadowBlur=6;ctx.stroke();ctx.shadowBlur=0;
    var last=pts[pts.length-1];
    ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(last[0],last[1],3,0,7);ctx.fill();
  }
  function render(servers){
    var grid=document.getElementById('ko-grid');
    var upd=document.getElementById('ko-updated');
    if(!grid)return;
    servers=servers.slice().sort(function(a,b){
      return (ORDER[a.name]!=null?ORDER[a.name]:9)-(ORDER[b.name]!=null?ORDER[b.name]:9);
    });
    var bestOf=function(s){
      var v=[s.ping_ct,s.ping_cu,s.ping_cm].filter(function(x){return typeof x==='number';});
      return v.length?Math.min.apply(null,v):null;
    };
    var fastest=null,fastVal=Infinity;
    servers.forEach(function(s){var b=bestOf(s);var on=s.last_updated&&(Date.now()-s.last_updated<180000);
      if(on&&b!=null&&b<fastVal){fastVal=b;fastest=s.name;}});
    grid.textContent='';
    servers.forEach(function(s){
      var color=ACCENT[s.name]||'#f472b6';
      var card=el('div','ko-card');card.style.setProperty('--ka',color);
      var online=s.last_updated&&(Date.now()-s.last_updated<180000);
      var best=bestOf(s);
      var loss=Math.max(s.loss_ct||0,s.loss_cu||0,s.loss_cm||0);
      var ramPct=s.ram_total?Math.round(100*s.ram_used/s.ram_total):0;
      var state,stateCls='ko-state';
      if(!online){state='離線';stateCls+=' bad';}
      else if(loss>5||(best!=null&&best>300)||s.cpu>85||ramPct>92){state='注意';stateCls+=' warn';}
      else if(best!=null&&best<=60&&loss===0){state='極佳';}
      else{state='良好';}
      var nameRow=el('div','ko-name');
      var dot=el('span','ko-dot'+(online?'':' off'));
      nameRow.appendChild(dot);
      nameRow.appendChild(el('span',null,(FLAG[s.region]||'')+s.name));
      if(s.name===fastest&&online)nameRow.appendChild(el('span','ko-crown','湖南最快 ✦'));
      nameRow.appendChild(el('span',stateCls,state));
      card.appendChild(nameRow);
      var big=el('div','ko-big');
      big.appendChild(document.createTextNode(best!=null?String(best):'—'));
      big.appendChild(el('small',null,' ms 湖南最快線路'));
      card.appendChild(big);
      var routeNames={ping_ct:'電信',ping_cu:'聯通',ping_cm:'移動'};
      var parts=['ping_ct','ping_cu','ping_cm'].map(function(k){
        return routeNames[k]+' '+(typeof s[k]==='number'?s[k]+'ms':'—');
      });
      if(typeof s.ping_node_1==='number')parts.push('中華 '+s.ping_node_1+'ms');
      parts.push('丟包 '+loss+'%');
      card.appendChild(el('div','ko-sub',parts.join(' · ')));
      var cv=document.createElement('canvas');cv.className='ko-spark';
      cv.setAttribute('aria-label',s.name+' 湖南電信延遲走勢');
      card.appendChild(cv);
      var bars=el('div','ko-bars');
      [['CPU',Math.min(100,Math.round(s.cpu||0))],['RAM',ramPct]].forEach(function(pair){
        var row=el('div','ko-bar');
        row.appendChild(el('span',null,pair[0]));
        var track=el('div','ko-track');var fill=el('div','ko-fill');
        fill.style.width=pair[1]+'%';track.appendChild(fill);
        row.appendChild(track);
        row.appendChild(el('span',null,pair[1]+'%'));
        bars.appendChild(row);
      });
      card.appendChild(bars);
      var meta=el('div','ko-meta');
      meta.appendChild(el('span',null,'↓ '+fmtSpeed(s.net_in_speed)));
      meta.appendChild(el('span',null,'↑ '+fmtSpeed(s.net_out_speed)));
      if(s.boot_time){
        var days=Math.floor((Date.now()-Number(s.boot_time))/86400000);
        if(days>=0)meta.appendChild(el('span',null,'已運行 '+days+' 天'));
      }
      if(s.tags)meta.appendChild(el('span',null,''+s.tags.split(',').slice(0,3).join(' · ')));
      card.appendChild(meta);
      grid.appendChild(card);
      var vals=(s.ping||[]).map(function(p){return p.ct;})
        .filter(function(x){return typeof x==='number';}).slice(-24);
      requestAnimationFrame(function(){spark(cv,vals,color);});
    });
    if(upd){
      var n=new Date(),p=function(x){return String(x).padStart(2,'0');};
      upd.textContent='更新於 '+p(n.getHours())+':'+p(n.getMinutes())+':'+p(n.getSeconds());
    }
  }
  var loading=false;
  function load(manual){
    if(loading)return;loading=true;
    fetch('/api/servers',{headers:{'Accept':'application/json'}})
      .then(function(r){return r.json();})
      .then(function(d){if(d&&d.servers)render(d.servers);})
      .catch(function(){
        var upd=document.getElementById('ko-updated');
        if(upd&&manual)upd.textContent='更新失敗，稍後自動重試';
      })
      .then(function(){loading=false;});
  }
  function start(){
    place();load(false);
    setInterval(function(){if(!document.hidden)load(false);},20000);
    new MutationObserver(function(){
      if(!document.getElementById('koala-overview')){place();load(false);}
      else place();
    }).observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-overview-end























// koala-fun-v18: round font toggle, meteor sky, themes, music,
// weather, festival snow, koala mascot, data story, splash
(function(){
  var API='https://cf-route-updater.john-box01.workers.dev';
  function el(tag,cls,text){var e=document.createElement(tag);
    if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;}
  function store(k,v){try{if(v==null)return localStorage.getItem(k);
    localStorage.setItem(k,v);}catch(e){return null;}}
  // favicon / apple-touch-icon: user's cover artwork, replacing the
  // upstream orange-cloud favicon.png everywhere (incl. iOS Now
  // Playing, which uses apple-touch-icon + MediaSession artwork).
  var COVER=API+'/cover.png';
  try{
    document.querySelectorAll('link[rel~="icon"],link[rel="apple-touch-icon"],link[rel="apple-touch-icon-precomposed"]').forEach(function(n){n.remove();});
    [['icon','image/png'],['apple-touch-icon','image/png'],['shortcut icon','image/png']].forEach(function(pair){
      var l=document.createElement('link');l.rel=pair[0];l.type=pair[1];
      l.href=COVER;document.head.appendChild(l);
    });
  }catch(e){}
  // splash
  var splash=el('div');splash.id='koala-splash';
  splash.appendChild(el('div','ksp-koala',''));
  splash.appendChild(el('div',null,'小考拉 VPS 探針載入中…'));
  function showSplash(){
    if(document.body&&!document.getElementById('koala-splash'))
      document.body.appendChild(splash);
    setTimeout(function(){splash.classList.add('ksp-hide');
      setTimeout(function(){splash.remove();},700);},1100);
  }
  // festival
  function festival(){
    var d=new Date(),m=d.getMonth()+1,day=d.getDate();
    if(m===12&&day===24)return{t:'平安夜快樂雪花飄飄三台機器陪你過節',snow:false};
    if(m===12&&day===25)return{t:'聖誕快樂Merry Christmas',snow:false};
    if(m===12&&day===31)return{t:'跨年夜倒數迎接新的一年',snow:false};
    if(m===1&&day===1)return{t:'新年快樂新的一年線路繼續快',snow:false};
    if(m===2&&day===14)return{t:'情人節快樂',snow:false};
    if(m===10&&day===31)return{t:'萬聖節快樂',snow:false};
    if(m===12||m===1||m===2)return{t:'冬天到了注意保暖',snow:false};
    return null;
  }
  // sky: stars + meteors + snow
  function buildSky(){
    if(document.getElementById('koala-sky'))return;
    var sky=el('div');sky.id='koala-sky';
    for(var i=0;i<24;i++){
      var s=el('span','kstar');var sz=(Math.random()*2+1).toFixed(1);
      s.style.cssText='left:'+(Math.random()*100)+'%;top:'+(Math.random()*100)+
        '%;width:'+sz+'px;height:'+sz+'px;--d:'+(2+Math.random()*3).toFixed(1)+
        's;animation-delay:-'+(Math.random()*3).toFixed(1)+'s';
      sky.appendChild(s);
    }
    
    for(var p=0;p<16;p++){
      var pt=el('span','kfx-petal');
      pt.style.cssText='left:'+(Math.random()*100)+'%;--d:'+(7+Math.random()*7).toFixed(1)+
        's;--x:'+((Math.random()*120-60).toFixed(0))+'px;--s:'+(7+Math.random()*7).toFixed(0)+
        'px;animation-delay:-'+(Math.random()*12).toFixed(1)+'s';
      sky.appendChild(pt);
    }
    for(var m2=0;m2<3;m2++){
      var mt=el('span','kmeteor');
      mt.style.cssText='left:'+(45+Math.random()*55)+'%;top:'+(Math.random()*35)+
        '%;--d:'+(6+Math.random()*5).toFixed(1)+'s;animation-delay:-'+(Math.random()*8).toFixed(1)+'s';
      sky.appendChild(mt);
    }
    var fest=festival();
    if(fest&&fest.snow){
      for(var k=0;k<12;k++){
        var sn=el('span','ksnow',Math.random()<.3?'':'•');
        sn.style.cssText='left:'+(Math.random()*100)+'%;font-size:'+
          (9+Math.random()*13).toFixed(0)+'px;--d:'+(8+Math.random()*8).toFixed(1)+
          's;--x:'+((Math.random()*90-45).toFixed(0))+'px;animation-delay:-'+
          (Math.random()*10).toFixed(1)+'s';
        sky.appendChild(sn);
      }
    }
    document.body.appendChild(sky);
    applyFx();
  }
  function applyFx(){
    var on=store('koala-fx')!=='off';
    document.documentElement.classList.toggle('koala-fx-on',on);
    document.documentElement.classList.toggle('koala-fx-off',!on);
    var sky=document.getElementById('koala-sky');
    if(sky)sky.style.display=on?'':'none';
    return on;
  }
  // BGM: user's song, loop. Browsers block autoplay with sound, so
  // try on load, then start on first interaction unless user turned
  // it off (remembered in localStorage koala-bgm).
  var bgm=null,bgmBtn=null;
  function bgmLabel(){
    if(!bgmBtn)return;
    var playing=bgm&&!bgm.paused;
    bgmBtn.classList.toggle('kf-on',!!playing);
    bgmBtn.textContent=playing?'BGM 播放中':
      (store('koala-bgm')==='off'?'BGM 已關':'BGM');
  }
  function ensureBgm(){
    if(bgm)return bgm;
    bgm=new Audio(API+'/bgm.m4a?v=2');
    bgm.loop=true;bgm.volume=0.8;bgm.preload='auto';
    bgm.addEventListener('play',bgmLabel);
    bgm.addEventListener('pause',bgmLabel);
    try{
      if('mediaSession' in navigator){
        navigator.mediaSession.metadata=new MediaMetadata({
          title:'《不是我的》',artist:'小考拉VPS 探針',album:'小考拉 BGM',
          artwork:[{src:COVER,sizes:'512x512',type:'image/png'}]});
        navigator.mediaSession.setActionHandler('play',function(){store('koala-bgm','on');tryPlayBgm();});
        navigator.mediaSession.setActionHandler('pause',function(){if(bgm)bgm.pause();store('koala-bgm','off');bgmLabel();});
      }
    }catch(e){}
    return bgm;
  }
  function tryPlayBgm(){
    if(store('koala-bgm')==='off')return;
    var p=ensureBgm().play();
    if(p&&p.catch)p.catch(function(){});
  }
  function toggleMusic(btn){
    bgmBtn=btn;
    if(bgm&&!bgm.paused){
      bgm.pause();store('koala-bgm','off');bgmLabel();return;
    }
    store('koala-bgm','on');tryPlayBgm();bgmLabel();
  }
  ['pointerdown','touchstart','keydown'].forEach(function(ev){
    document.addEventListener(ev,function(){
      if(!bgm||bgm.paused)tryPlayBgm();
    },{passive:true});
  });
  // weather
  var WCODE={0:'晴',1:'晴時多雲',2:'多雲',3:'陰',45:'霧',48:'霧',
    51:'毛毛雨',53:'毛毛雨',55:'小雨',61:'小雨',63:'中雨',
    65:'大雨',71:'小雪',73:'中雪',75:'大雪',80:'陣雨',
    81:'陣雨',82:'暴雨',95:'雷雨',96:'雷雨',99:'雷雨'};
  function loadWeather(chip){
    fetch(API+'/weather').then(function(r){return r.json();}).then(function(d){
      if(!d||!d.ok||!d.places){chip.style.display='none';return;}
      chip.textContent=d.places.map(function(p){
        return p.name+' '+(WCODE[p.code]||'')+' '+
          (p.temp!=null?Math.round(p.temp)+'°C':'—')+
          (p.humidity!=null?' · 濕度'+Math.round(p.humidity)+'%':'');
      }).join('　');
    }).catch(function(){chip.style.display='none';});
  }
  // funbar + story placement: after arena, else after overview/globe
  var THEMES=[['sakura','櫻花'],['ocean','海洋'],['mint','薄荷'],['gold','金橙'],['lavender','薰衣草']];
  function applyTheme(name){
    if(name==='sakura')document.documentElement.removeAttribute('data-koala-theme');
    else document.documentElement.setAttribute('data-koala-theme',name);
    store('koala-theme',name);
    var bar=document.getElementById('koala-funbar');
    if(bar)bar.querySelectorAll('[data-theme]').forEach(function(b){
      b.classList.toggle('kf-on',b.getAttribute('data-theme')===name);});
  }
  function buildFunbar(){
    var bar=document.getElementById('koala-funbar');
    if(bar)return bar;
    bar=el('div');bar.id='koala-funbar';
    var row=el('div','kf-row');
    row.appendChild(el('span','kf-title','玩一玩'));
    THEMES.forEach(function(t){
      var b=el('button',null,t[1]);b.setAttribute('data-theme',t[0]);
      b.addEventListener('click',function(){applyTheme(t[0]);});
      row.appendChild(b);
    });
    var musicBtn=el('button',null,'BGM');bgmBtn=musicBtn;bgmLabel();
    musicBtn.addEventListener('click',function(){toggleMusic(musicBtn);});
    row.appendChild(musicBtn);
    var fxBtn=el('button',null,'特效');
    fxBtn.setAttribute('aria-label','切換星空花瓣特效');
    function fxLabel(){
      var on=store('koala-fx')!=='off';
      fxBtn.classList.toggle('kf-on',on);
      fxBtn.setAttribute('aria-pressed',on?'true':'false');
      fxBtn.textContent=on?'特效 · 開':'特效 · 關';
    }
    fxBtn.addEventListener('click',function(){
      var off=store('koala-fx')==='off';
      store('koala-fx',off?'on':'off');
      if(!document.getElementById('koala-sky'))buildSky();else applyFx();
      fxLabel();
      fxBtn.classList.remove('kf-pop');void fxBtn.offsetWidth;fxBtn.classList.add('kf-pop');
    });
    fxLabel();row.appendChild(fxBtn);
    var fontBtn=el('button',null,'圓體');
    function fontLabel(){
      fontBtn.classList.toggle('kf-on',
        !document.documentElement.classList.contains('koala-font-off'));}
    fontBtn.addEventListener('click',function(){
      var off=document.documentElement.classList.toggle('koala-font-off');
      store('koala-font',off?'off':'on');fontLabel();
    });
    fontLabel();row.appendChild(fontBtn);
    var chip=el('span','kf-weather','天氣載入中…');
    row.appendChild(chip);
    bar.appendChild(row);
    var fest=festival();
    if(fest)bar.appendChild(el('div','kf-fest',fest.t));
    loadWeather(chip);
    setInterval(function(){if(!document.hidden)loadWeather(chip);},600000);
    return bar;
  }
  function buildStory(){
    var box=document.getElementById('koala-story');
    if(box)return box;
    box=el('div');box.id='koala-story';
    box.appendChild(el('div','ks-title','今日數據故事'));
    var t=el('div','ks-text','正在讀三台機器的故事…');t.id='ks-text';
    box.appendChild(t);
    return box;
  }
  function place(){
    var bar=buildFunbar(),story=buildStory();
    var anchor=document.getElementById('koala-arena')||
               document.getElementById('koala-overview')||
               document.getElementById('koala-globe');
    if(anchor&&anchor.parentNode){
      if(bar.parentNode!==anchor.parentNode||bar.previousSibling!==anchor)
        anchor.parentNode.insertBefore(bar,anchor.nextSibling);
      if(story.parentNode!==bar.parentNode||story.previousSibling!==bar)
        bar.parentNode.insertBefore(story,bar.nextSibling);
    }
  }
  function fmtGB(b){return b>=1073741824?(b/1073741824).toFixed(1)+' GB':
    Math.round(b/1048576)+' MB';}
  function renderStory(servers){
    var t=document.getElementById('ks-text');if(!t||!servers.length)return;
    var online=servers.filter(function(s){return s.online!==false;});
    var best=null;
    servers.forEach(function(s){
      ['ping_ct','ping_cu','ping_cm'].forEach(function(k){
        if(typeof s[k]==='number'&&(!best||s[k]<best.ms))
          best={name:s.name,ms:s[k],
            carrier:{ping_ct:'湖南電信',ping_cu:'湖南聯通',ping_cm:'湖南移動'}[k]};
      });
    });
    var traffic=servers.reduce(function(a,s){
      return a+(s.net_rx_monthly||0)+(s.net_tx_monthly||0);},0);
    var upDays=servers.reduce(function(a,s){
      var bt=Number(s.boot_time||0);return a+(bt>0?Math.max(0,Math.floor((Date.now()-bt)/86400000)):0);},0);
    t.textContent='';
    function add(txt,bold){t.appendChild(bold?el('b',null,txt):
      document.createTextNode(txt));}
    add('三台小機器今天有 ');add(online.length+' 台在線',true);add('，');
    if(best){add('跑得最快的是 ');add(best.name,true);
      add('，到'+best.carrier+'只要 ');add(best.ms+'ms',true);add('，眨個眼就到了。');}
    add('本月一共搬運了 ');add(fmtGB(traffic),true);
    add(' 流量，三台累計已運行 ');add(upDays+' 天',true);
    add('。線路穩穩的，小考拉放心 ');
  }
  // Replace useless 剩餘價值 ¥0.00 cell with real cumulative uptime
  // (sum of boot_time ages from /api/servers; never fabricated).
  var uptimeDays=null;
  function polishStats(){
    var card=document.querySelector('.mikus-global-stats');
    if(card&&!card.querySelector('#koala-stats-anim')){
      var vd=document.createElement('video');vd.id='koala-stats-anim';
      vd.src='https://cf-route-updater.john-box01.workers.dev/stats-anim.mp4';vd.preload='metadata';
      vd.autoplay=true;vd.muted=true;vd.loop=true;vd.playsInline=true;
      vd.preload='auto';vd.setAttribute('muted','');
      vd.setAttribute('playsinline','');vd.setAttribute('aria-hidden','true');
      card.insertBefore(vd,card.firstChild);
      if(window.IntersectionObserver){new IntersectionObserver(function(en){var v=document.getElementById('koala-stats-anim');if(!v)return;if(en[0].isIntersecting&&!document.hidden){var q=v.play();if(q&&q.catch)q.catch(function(){});}else v.pause();}).observe(card);}
      var pp=vd.play();if(pp&&pp.catch)pp.catch(function(){});
      if(!window.__koalaStatsVis){window.__koalaStatsVis=1;
        document.addEventListener('visibilitychange',function(){
          var v=document.getElementById('koala-stats-anim');if(!v)return;
          if(document.hidden)v.pause();
          else{var q=v.play();if(q&&q.catch)q.catch(function(){});}});}
    }
    var items=document.querySelectorAll('.mikus-global-stats .stat-item,.global-stats .stat-item');
    items.forEach(function(item){
      var txt=item.textContent||'';
      if(!/剩餘價值|剩余价值|残存価値|Remaining [Vv]alue|Residual [Vv]alue/.test(txt)&&
         !item.hasAttribute('data-koala-uptime'))return;
      item.setAttribute('data-koala-uptime','1');
      var label=item.querySelector('.stat-label');
      var _kl='zh';try{_kl=localStorage.getItem('koala-lang')||((localStorage.getItem('language_preference')||'').indexOf('ja')===0?'ja':((localStorage.getItem('language_preference')||'').indexOf('en')===0?'en':'zh'));}catch(e){}var _lab={zh:'累計運行',en:'Uptime',ja:'稼働累計'}[_kl]||'累計運行';item.setAttribute('data-koala-uptime-v25','1');if(label&&label.textContent!==_lab)label.textContent=_lab;item.querySelectorAll('span,small,div').forEach(function(x){if(x.children.length===0&&/CNY|¥/.test(x.textContent||''))x.style.display='none';});
      var val=item.querySelector('.stat-main-value,.stat-main-value-sm,.stat-value');
      var want=uptimeDays==null?'…':uptimeDays+({zh:' 天',en:' days',ja:'日'}[_kl]||' 天');
      if(val&&val.textContent!==want)val.textContent=want;
    });
  }

  // Footer credit: upstream "Powered by CF-Server-Monitor" (link to
  // GitHub) -> "Powered by 小考拉領域", link neutralized. Guarded:
  // only mutates while the old text/href is present, so the
  // MutationObserver cannot loop; Vue re-renders get re-fixed.
  function polishFooter(){
    var nodes=document.querySelectorAll('a,span,div,footer,p');
    nodes.forEach(function(n){
      var txt=n.textContent||'';
      if(txt.indexOf('CF-Server-Monitor')===-1)return;
      if(txt.length>80)return;
      // neutralize any upstream link inside/at this node
      var links=n.tagName==='A'?[n]:n.querySelectorAll('a');
      links.forEach(function(a){
        if(a.hasAttribute('href'))a.removeAttribute('href');
        a.removeAttribute('target');a.removeAttribute('rel');
        a.style.cursor='default';a.style.textDecoration='none';
      });
      // replace in text nodes only, preserving markup/styling
      var walker=document.createTreeWalker(n,NodeFilter.SHOW_TEXT);
      var t;
      while((t=walker.nextNode())){
        if(t.nodeValue.indexOf('CF-Server-Monitor')!==-1)
          t.nodeValue=t.nodeValue.replace(/CF-Server-Monitor/g,'小考拉領域');
      }
      n.setAttribute('data-koala-footer','1');
    });
  }
  var loading=false;
  function loadStory(){
    if(loading)return;loading=true;
    fetch('/api/servers',{headers:{'Accept':'application/json'}})
      .then(function(r){return r.json();})
      .then(function(d){if(d&&d.servers){renderStory(d.servers);
        uptimeDays=d.servers.reduce(function(a,s){var bt=Number(s.boot_time||0);
          return a+(bt>0?Math.max(0,Math.floor((Date.now()-bt)/86400000)):0);},0);
        polishStats();}})
      .catch(function(){}).then(function(){loading=false;});
  }
  // mascot dialogue: large varied pool, shuffle-bag (no repeat until pool exhausted)
  var LINES=['嗨！我是小考拉，點我幹嘛呀 🐨',
    '哦吼吼吼，你來啦',
    '又見面啦，今天也要開開心心哦',
    '戳我一下，心情加一',
    '我在這裡守著三台小機器呢',
    '你點我，我就陪你聊天',
    '哈囉哈囉，探針巡邏中',
    '被你發現啦，我躲在右下角',
    '今天的你看起來很有精神哦',
    '來都來了，再點一下嘛',
    '今天線路也穩穩的',
    '台灣那台到湖南最快哦',
    '美國、韓國、台灣三台都在跑',
    '丟包 0% 的日子最安心了',
    '延遲低到眨個眼就到了',
    '三台小機器今天都很乖',
    'CPU 沒偷懶，記憶體也沒鬧脾氣',
    '線路擂台的冠軍今天是誰呢',
    'ping 一下，世界就回應一下',
    '伺服器不睡覺，我陪它值夜班',
    '頻寬膠囊亮亮的，看著就舒服',
    '串流解鎖一排綠色，療癒',
    '巴哈姆特動畫瘋，台灣限定哦',
    'Netflix 說台灣可以看',
    '節點們排排站，等你選妃',
    '流量搬運工上線啦',
    '磁碟還有好多空間，不慌',
    '連接數不多不少，剛剛好',
    '負載低低的，小機器在哼歌',
    '丟包要是敢來，我第一個通報',
    '桃園到長沙，心比線路還近',
    '湖南電信今天跑得好快',
    '長沙那邊天氣怎麼樣呀',
    '想吃湖南米粉了，辣辣的那種',
    '台灣的夜市和湖南的夜宵都想吃',
    '中華電信穩穩的，家寬也穩穩的',
    '從台灣出發，訊號一路向西',
    '張家界的山，桃園的風',
    '一條線路，連著兩個家',
    '湖南聯通和移動也在比賽呢',
    '衡陽、岳陽、常德，都在地圖上閃',
    '台灣是寶島，湖南是魚米之鄉',
    '想去長沙喝茶顏悅色',
    '臭豆腐要吃長沙的才對味',
    '桃園的雨，長沙的雪，都是想念',
    '跨年夜倒數迎接新的一年',
    '新的一年，線路也要順順利利',
    '新年快樂，丟包退散',
    '願新的一年延遲低、快樂高',
    '煙火再美，也比不上你來看我',
    '今年也要一起守著小機器',
    '新年新氣象，探針也換新裝',
    '把煩惱留在舊年，快樂帶走',
    '倒數三、二、一，新年好',
    '花瓣飄飄，是新年的祝福哦',
    '你已經很努力啦，休息一下',
    '慢慢來，事情一件一件做',
    '累了就泡個澡，香香的',
    '喝口水，眼睛休息二十秒',
    '今天的你也辛苦了',
    '再難的事，拆小了就不難',
    '你比昨天又厲害一點了',
    '不用跟別人比，跟自己比就好',
    '深呼吸，好運正在路上',
    '笑一個，哦吼吼吼',
    '堅持住，曙光就在前面',
    '做不完的明天再做，天不會塌',
    '你是最棒的，我說的',
    '心情不好就點我，我陪你',
    '一步一步來，穩穩地走',
    'BGM 是《不是我的》哦',
    '主題可以換五種顏色',
    '下面有今日數據故事',
    '✦ 謝謝你來看我的探針',
    '考拉一天要睡十八個小時，我只睡一點點',
    '考拉的指紋跟人類很像哦',
    '尤加利葉是考拉的便當',
    '光一秒能繞地球七圈半',
    '海獺睡覺會牽著手，怕漂走',
    '章魚有三顆心臟',
    '蜂蜜放很久也不會壞',
    '月亮每年悄悄離地球遠一點',
    '香蕉是莓果，草莓不是哦',
    '企鵝會用小石頭求婚',
    '樹懶游泳比走路快',
    '北極熊的皮膚其實是黑色的',
    '蝴蝶用腳嚐味道',
    '雲朵看起來輕，其實很重',
    '貓頭鷹轉頭可以轉二百七十度',
    '海馬是爸爸生寶寶哦',
    '特效按鈕可以開關花瓣星空',
    '串流區可以往下滑，美國那排最長',
    '競技場排名有算丟包哦',
    '地球圖上有三台機器的位置',
    '訪客卡片會顯示你的時區',
    '圓體字切換在玩一玩那排',
    '備份探針也在默默值班',
    '歷史圖的線條今天很平穩',
    '市級膠囊的彩點是三家運營商',
    '點我十下也不會壞，放心點'];
  function timeLine(){
    var h=new Date().getHours();
    if(h>=5&&h<9)return '早安呀，新的一天開始啦';
    if(h>=9&&h<12)return '上午好，記得喝水哦';
    if(h>=12&&h<14)return '午餐時間到，吃點好吃的';
    if(h>=14&&h<18)return '下午好，來杯茶提提神';
    if(h>=18&&h<22)return '晚上好，今天辛苦啦';
    if(h>=22||h<1)return '夜深了也要注意休息哦';
    return '都凌晨啦，我陪你，但也要睡覺哦';
  }
  function buildMascot(){
    if(document.getElementById('koala-mascot'))return;
    var m=el('div',null,'🐨');m.id='koala-mascot';m.title='點我';m.setAttribute('role','button');m.setAttribute('aria-label','小考拉，點我聊天');
    var bubble=el('div');bubble.id='koala-bubble';
    var bag=[],last='',clicks=0,timer=null;
    function nextLine(){
      clicks++;
      if(clicks%12===1)return timeLine();
      if(!bag.length){
        bag=LINES.slice();
        for(var i=bag.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1));var t=bag[i];bag[i]=bag[j];bag[j]=t;}
        if(bag[bag.length-1]===last&&bag.length>1){var u=bag[0];bag[0]=bag[bag.length-1];bag[bag.length-1]=u;}
      }
      last=bag.pop();return last;
    }
    m.addEventListener('click',function(ev){
      bubble.textContent=nextLine();
      bubble.classList.add('kb-show');
      clearTimeout(timer);
      timer=setTimeout(function(){bubble.classList.remove('kb-show');},3200);
      for(var i=0;i<6;i++){
        var h=el('span','ks-heart',['✦','','','✦'][i%4]);
        h.style.left=(ev.clientX-8)+'px';h.style.top=(ev.clientY-8)+'px';
        h.style.setProperty('--x',((Math.random()*90-45).toFixed(0))+'px');
        document.body.appendChild(h);
        (function(node){setTimeout(function(){node.remove();},1450);})(h);
      }
    });
    document.body.appendChild(m);document.body.appendChild(bubble);
  }
  function start(){
    try{if(document.fonts&&document.fonts.load){document.fonts.load('400 16px "jfOpenHuninn"');document.fonts.load('700 16px "jfOpenHuninn"');document.fonts.load('400 16px "FakePearl"');}}catch(e){}
    if(store('koala-font')==='off')
      document.documentElement.classList.add('koala-font-off');
    showSplash();buildSky();place();buildMascot();polishStats();polishFooter();tryPlayBgm();
    applyTheme(store('koala-theme')||'sakura');
    loadStory();
    setInterval(function(){if(!document.hidden)loadStory();},20000);
    new MutationObserver(function(){
      if(!document.getElementById('koala-funbar')||
         !document.getElementById('koala-story')){place();loadStory();}
      else place();
      if(!document.getElementById('koala-mascot'))buildMascot();
      if(!document.getElementById('koala-sky'))buildSky();
      polishStats();polishFooter();
    }).observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')
    document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-fun-end





































// koala-globe-v20: 3D dotted-earth, flow arcs, live legend
(function(){
  var NODES=[
    {name:'🇹🇼 台灣',key:'台灣',lat:25.03,lon:121.56,color:'#34d399',dx:34,dy:14},
    {name:'🇰🇷 韓國春川',key:'韓國春川',lat:37.88,lon:127.73,color:'#818cf8',dx:26,dy:-36},
    {name:'🇺🇸 美國',key:'美國',lat:39.5,lon:-98.4,color:'#f472b6',dx:0,dy:-34},
    {name:'湖南長沙',key:null,lat:28.23,lon:112.94,color:'#fbbf24',home:true,dx:-38,dy:-30}
  ];
  var LAND=[
    [[-168,66],[-140,70],[-125,71],[-110,68],[-95,69],[-85,66],[-80,62],[-78,58],[-65,50],[-55,47],[-65,44],[-70,42],[-74,39],[-76,35],[-80,32],[-81,26],[-84,30],[-89,30],[-94,29],[-97,26],[-97,22],[-94,18],[-90,21],[-87,21],[-88,16],[-83,9],[-79,9],[-83,15],[-90,14],[-95,16],[-102,18],[-105,20],[-110,24],[-114,29],[-117,33],[-122,37],[-124,42],[-124,47],[-130,54],[-140,60],[-152,60],[-162,61],[-168,66]],
    [[-79,9],[-72,12],[-64,10],[-55,6],[-50,0],[-44,-3],[-35,-8],[-39,-13],[-40,-21],[-48,-26],[-52,-33],[-58,-39],[-65,-41],[-65,-45],[-67,-50],[-68,-54],[-71,-54],[-74,-50],[-73,-44],[-73,-37],[-71,-30],[-70,-20],[-70,-18],[-75,-15],[-77,-12],[-80,-5],[-80,1],[-77,4],[-79,9]],
    [[-17,15],[-10,31],[0,36],[10,37],[11,34],[20,32],[30,31],[32,31],[34,28],[35,24],[38,21],[40,15],[43,12],[48,11],[51,12],[48,5],[42,-2],[40,-8],[40,-15],[36,-20],[33,-26],[28,-33],[20,-35],[17,-32],[15,-27],[13,-18],[13,-10],[9,-1],[9,4],[4,6],[-3,5],[-8,5],[-13,8],[-17,15]],
    [[-9,43],[-2,44],[0,46],[-5,48],[0,50],[5,53],[8,55],[8,57],[12,56],[18,56],[21,60],[25,60],[28,60],[30,62],[28,66],[32,70],[40,68],[50,69],[60,70],[70,72],[80,73],[90,75],[100,77],[110,74],[120,73],[130,72],[140,72],[150,70],[160,70],[170,67],[178,65],[170,60],[162,58],[156,51],[142,50],[141,45],[135,44],[130,42],[127,40],[122,38],[120,35],[122,31],[120,27],[115,23],[108,18],[109,12],[104,8],[100,6],[98,10],[94,17],[92,21],[89,22],[86,20],[80,15],[77,8],[72,20],[66,25],[61,25],[57,27],[52,29],[50,25],[55,24],[59,22],[55,17],[48,14],[43,12],[40,20],[36,28],[34,31],[36,36],[30,36],[27,37],[23,36],[22,38],[19,40],[16,40],[16,38],[12,44],[8,44],[3,43],[-2,37],[-6,36],[-9,37],[-9,43]],
    [[113,-22],[114,-28],[115,-34],[118,-35],[124,-33],[130,-32],[132,-32],[135,-35],[138,-36],[140,-38],[145,-38],[147,-38],[150,-37],[153,-32],[153,-27],[151,-24],[149,-20],[146,-19],[143,-15],[142,-11],[142,-14],[141,-17],[136,-15],[135,-12],[132,-11],[130,-13],[126,-14],[122,-17],[118,-20],[113,-22]],
    [[129,33],[130,31],[131,33],[133,34],[135,34],[137,35],[139,36],[140,36],[141,39],[141,42],[140,44],[142,44],[143,42],[141,40],[139,38],[136,35],[133,34],[131,34],[129,33]],
    [[95,5],[98,3],[100,0],[103,-3],[106,-6],[110,-7],[114,-8],[119,-9],[124,-10],[131,-3],[136,-2],[141,-3],[146,-6],[150,-9],[147,-9],[142,-8],[137,-7],[132,-4],[126,-1],[120,1],[114,4],[109,1],[104,2],[100,6],[97,5],[95,5]],
    [[-45,60],[-42,65],[-50,70],[-55,72],[-58,76],[-50,80],[-35,82],[-25,83],[-20,80],[-22,76],[-30,68],[-40,61],[-45,60]],
    [[167,-45],[172,-41],[174,-39],[176,-38],[178,-37],[175,-37],[173,-39],[170,-43],[167,-46],[166,-46],[167,-45]]
  ];
  var DOTS=[];
  function inPoly(x,y,p){var c=false;for(var i=0,j=p.length-1;i<p.length;j=i++){
    var xi=p[i][0],yi=p[i][1],xj=p[j][0],yj=p[j][1];
    if(((yi>y)!==(yj>y))&&(x<(xj-xi)*(y-yi)/(yj-yi)+xi))c=!c;}return c;}
  for(var lat=-58;lat<=82;lat+=2.1){
    var step=2.1/Math.max(0.28,Math.cos(lat*Math.PI/180));
    for(var lon=-180;lon<180;lon+=step){
      for(var k=0;k<LAND.length;k++){if(inPoly(lon,lat,LAND[k])){DOTS.push([lat,lon]);break;}}
    }
  }
  DOTS=DOTS.map(function(d){return vec0(d[0],d[1]);});
  function vec0(lat,lon){var la=lat*Math.PI/180,lo=lon*Math.PI/180;return[Math.cos(la)*Math.sin(lo),Math.sin(la),Math.cos(la)*Math.cos(lo)];}
  var STARS=[];
  for(var si=0;si<48;si++)STARS.push([Math.random(),Math.random(),Math.random()*1.4+0.4,Math.random()*6.28]);
  var rot=112,tilt=0.32,dragging=false,lastX=0,lastY=0,velX=0,velY=0,resumeAt=0,visible=true;
  var reduced=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;
  function vec(lat,lon){
    var la=lat*Math.PI/180,lo=lon*Math.PI/180;
    return[Math.cos(la)*Math.sin(lo),Math.sin(la),Math.cos(la)*Math.cos(lo)];
  }
  function project(v,cx,cy,R){
    var lo=rot*Math.PI/180;
    var x=v[0]*Math.cos(lo)-v[2]*Math.sin(lo);
    var z=v[0]*Math.sin(lo)+v[2]*Math.cos(lo);
    var y=v[1]*Math.cos(tilt)-z*Math.sin(tilt);
    var z2=v[1]*Math.sin(tilt)+z*Math.cos(tilt);
    return[cx+x*R,cy-y*R,z2];
  }
  function draw(cv,t){
    var dpr=Math.min(1.25,window.devicePixelRatio||1);
    var w=cv.clientWidth,h=cv.clientHeight;
    if(!w||!h)return;
    if(cv.width!==Math.round(w*dpr)||cv.height!==Math.round(h*dpr)){
      cv.width=Math.round(w*dpr);cv.height=Math.round(h*dpr);
    }
    var ctx=cv.getContext('2d');
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,w,h);var KL=document.documentElement.getAttribute('data-koala-theme')==='kaoruhana';/*koala-globe-contrast-v33*/
    var cx=w/2,cy=h/2,R=Math.min(w,h)*0.44;
    // starfield with parallax depth
    for(var s=0;s<STARS.length;s++){
      var st=STARS[s];
      var sx=((st[0]*w + rot*st[2]*0.55)%w+w)%w;
      var tw=0.35+0.65*Math.abs(Math.sin(t/1400+st[3]));
      ctx.fillStyle=(KL?'rgba(201,79,134,':'rgba(255,255,255,')+(0.5*tw*st[2]/1.8).toFixed(2)+')';
      ctx.beginPath();ctx.arc(sx,st[1]*h,st[2]*0.8,0,7);ctx.fill();
    }
    // atmosphere glow + rim
    var atm=ctx.createRadialGradient(cx,cy,R*0.92,cx,cy,R*1.34);
    atm.addColorStop(0,KL?'rgba(236,127,174,0.50)':'rgba(129,140,248,0.26)');
    atm.addColorStop(0.7,KL?'rgba(166,120,201,0.34)':'rgba(167,139,250,0.14)');
    atm.addColorStop(1,'rgba(244,114,182,0)');
    ctx.fillStyle=atm;ctx.beginPath();ctx.arc(cx,cy,R*1.34,0,7);ctx.fill();
    var sph=ctx.createRadialGradient(cx-R*0.45,cy-R*0.5,R*0.1,cx,cy,R*1.05);
    if(KL){sph.addColorStop(0,'#fff3f6');sph.addColorStop(0.45,'#f7cfdd');sph.addColorStop(0.8,'#e2b3d2');sph.addColorStop(1,'#bd97d4');}/*koala-v36-pastel*/else{sph.addColorStop(0,'#1a5a8a');sph.addColorStop(0.55,'#0d3560');sph.addColorStop(1,'#071f3d');}
    if(KL){ctx.save();ctx.fillStyle='rgba(150,70,120,0.28)';ctx.beginPath();ctx.ellipse(cx,cy+R*0.96,R*0.82,R*0.13,0,0,7);ctx.fill();ctx.restore();}ctx.fillStyle=sph;ctx.beginPath();ctx.arc(cx,cy,R,0,7);ctx.fill();
    ctx.save();ctx.beginPath();ctx.arc(cx,cy,R,0,7);ctx.clip();
    ctx.strokeStyle=KL?'rgba(255,240,248,0.42)':'rgba(56,189,248,0.50)';ctx.lineWidth=1;
    for(var gl=-60;gl<=60;gl+=30){
      ctx.beginPath();var started=false;
      for(var a=-180;a<=180;a+=4){var p=project(vec(gl,a),cx,cy,R);
        if(p[2]>0){if(!started){ctx.moveTo(p[0],p[1]);started=true;}else ctx.lineTo(p[0],p[1]);}
        else started=false;}
      ctx.stroke();
    }
    for(var gm=0;gm<360;gm+=30){
      ctx.beginPath();started=false;
      for(var b=-84;b<=84;b+=4){var q=project(vec(b,gm-180),cx,cy,R);
        if(q[2]>0){if(!started){ctx.moveTo(q[0],q[1]);started=true;}else ctx.lineTo(q[0],q[1]);}
        else started=false;}
      ctx.stroke();
    }
    for(var i=0;i<DOTS.length;i++){if(KL&&(((i*2654435761)>>>0)%100)>=62)continue;/*koala-globe-softdots-v35*/
      var d=project(DOTS[i],cx,cy,R);
      if(d[2]<=0.02)continue;
      ctx.fillStyle=(KL?'rgba(146,74,116,':'rgba(103,232,249,')+(KL?(0.34+0.34*d[2]):Math.min(1,0.80+0.20*d[2])).toFixed(2)+')';
      var r=KL?(0.95+0.5*d[2]):(1.7+1.1*d[2]);
      ctx.beginPath();ctx.arc(d[0],d[1],r,0,7);ctx.fill();
    }
    // terminator shading for depth
    var shade=ctx.createRadialGradient(cx-R*0.55,cy-R*0.55,R*0.2,cx+R*0.35,cy+R*0.4,R*1.35);
    shade.addColorStop(0,'rgba(255,255,255,0.10)');
    shade.addColorStop(0.55,'rgba(0,0,0,0)');
    shade.addColorStop(1,KL?'rgba(90,35,90,0.34)':'rgba(5,2,14,0.16)');
    ctx.fillStyle=shade;ctx.fillRect(cx-R,cy-R,R*2,R*2);
    ctx.restore();
    // glowing rim
    ctx.strokeStyle=KL?'rgba(176,102,150,0.65)':'rgba(103,232,249,0.9)';ctx.lineWidth=KL?1.6:1.6;
    ctx.shadowColor=KL?'rgba(201,79,134,0.75)':'rgba(167,139,250,0.9)';ctx.shadowBlur=0;
    ctx.beginPath();ctx.arc(cx,cy,R,0,7);ctx.stroke();ctx.shadowBlur=0;
    ctx.save();ctx.translate(cx,cy);ctx.rotate(-0.32);ctx.strokeStyle='rgba(103,232,249,0.35)';ctx.lineWidth=1;ctx.beginPath();ctx.ellipse(0,0,R*1.18,R*0.34,0,0,7);ctx.stroke();ctx.restore();
    // arcs home -> nodes, animated flow
    var home=vec(NODES[3].lat,NODES[3].lon);
    for(var n=0;n<3;n++){
      var target=vec(NODES[n].lat,NODES[n].lon);
      var dot=home[0]*target[0]+home[1]*target[1]+home[2]*target[2];
      var ang=Math.acos(Math.max(-1,Math.min(1,dot)));
      var pts=[];
      for(var s2=0;s2<=40;s2++){
        var f=s2/40,sa=Math.sin(ang)||1e-6;
        var A=Math.sin((1-f)*ang)/sa,B=Math.sin(f*ang)/sa;
        var lift=1+0.20*Math.sin(Math.PI*f);
        var v=[(home[0]*A+target[0]*B)*lift,(home[1]*A+target[1]*B)*lift,(home[2]*A+target[2]*B)*lift];
        pts.push(project(v,cx,cy,R));
      }
      function trace(){
        ctx.beginPath();var pen=false;
        pts.forEach(function(p){
          if(p[2]>-0.12){if(!pen){ctx.moveTo(p[0],p[1]);pen=true;}else ctx.lineTo(p[0],p[1]);}
          else pen=false;
        });
      }
      // base arc
      trace();ctx.strokeStyle=NODES[n].color;ctx.globalAlpha=KL?0.55:0.34;ctx.lineWidth=KL?4.2:3.4;
      ctx.shadowColor=NODES[n].color;ctx.shadowBlur=0;ctx.stroke();ctx.shadowBlur=0;
      // flowing dashes home -> node
      trace();ctx.globalAlpha=0.98;ctx.lineWidth=KL?2.6:1.9;
      ctx.setLineDash([7,11]);ctx.lineDashOffset=reduced?0:-(t/26+n*6);
      ctx.stroke();ctx.setLineDash([]);ctx.globalAlpha=1;
      // two pulses with trail
      for(var pu=0;pu<2;pu++){
        var pf=reduced?0.5:((t/3000)+(n*0.33)+(pu*0.5))%1;
        for(var tr=0;tr<2;tr++){
          var idx=Math.floor(Math.max(0,pf-tr*0.02)*40);
          var pp=pts[idx];
          if(!pp||pp[2]<=0)continue;
          ctx.fillStyle='#ffffff';ctx.globalAlpha=0.95-tr*0.19;
          ctx.shadowColor=NODES[n].color;ctx.shadowBlur=0;
          ctx.beginPath();ctx.arc(pp[0],pp[1],3.2-tr*0.45,0,7);ctx.fill();
        }
        ctx.shadowBlur=0;ctx.globalAlpha=1;
      }
    }
    // node markers + labels (collision-avoided, leader lines)
    ctx.font='700 12.5px "PingFang TC","Microsoft JhengHei",sans-serif';
    var labels=[];
    NODES.forEach(function(node){
      var p=project(vec(node.lat,node.lon),cx,cy,R);
      if(p[2]<=0.10)return;
      var alpha=Math.min(1,(p[2]-0.10)/0.35+0.25);
      // expanding pulse rings
      for(var ring=0;ring<1;ring++){
        var rp=reduced?0.4:((t/1800)+ring*0.5)%1;
        ctx.strokeStyle=node.color;ctx.globalAlpha=alpha*(1-rp)*0.65;ctx.lineWidth=1.5;
        ctx.beginPath();ctx.arc(p[0],p[1],6+rp*16,0,7);ctx.stroke();
      }
      ctx.globalAlpha=alpha;
      ctx.fillStyle=node.color;ctx.shadowColor=node.color;ctx.shadowBlur=0;
      ctx.beginPath();ctx.arc(p[0],p[1],4.6,0,7);ctx.fill();ctx.shadowBlur=0;
      ctx.fillStyle='#ffffff';ctx.beginPath();ctx.arc(p[0],p[1],2,0,7);ctx.fill();
      ctx.globalAlpha=1;
      var tw=ctx.measureText(node.name).width+16;
      var lx=p[0]+node.dx-tw/2, ly=p[1]+node.dy-11;
      lx=Math.max(4,Math.min(w-tw-4,lx));
      ly=Math.max(4,Math.min(h-26,ly));
      labels.push({node:node,p:p,x:lx,y:ly,w:tw,h:22,alpha:alpha});
    });
    // resolve overlaps by nudging apart vertically
    for(var iter=0;iter<8;iter++){
      var moved=false;
      for(var i2=0;i2<labels.length;i2++)for(var j2=i2+1;j2<labels.length;j2++){
        var A2=labels[i2],B2=labels[j2];
        var ox=Math.min(A2.x+A2.w,B2.x+B2.w)-Math.max(A2.x,B2.x);
        var oy=Math.min(A2.y+A2.h,B2.y+B2.h)-Math.max(A2.y,B2.y);
        if(ox>2&&oy>2){
          var push=(oy/2+2)*(A2.y<=B2.y?1:-1);
          A2.y-=push;B2.y+=push;moved=true;
        }
      }
      if(!moved)break;
    }
    labels.forEach(function(L){
      L.y=Math.max(4,Math.min(h-26,L.y));
      ctx.globalAlpha=L.alpha;
      // leader line node -> label edge
      var ex=Math.max(L.x,Math.min(L.x+L.w,L.p[0]));
      var ey=Math.max(L.y,Math.min(L.y+L.h,L.p[1]));
      ctx.strokeStyle=L.node.color;ctx.lineWidth=1;
      ctx.beginPath();ctx.moveTo(L.p[0],L.p[1]);ctx.lineTo(ex,ey);ctx.stroke();
      ctx.fillStyle=KL?'rgba(255,248,243,0.97)':'rgba(20,14,32,0.86)';ctx.lineWidth=KL?1.6:1;
      ctx.beginPath();
      if(ctx.roundRect)ctx.roundRect(L.x,L.y,L.w,L.h,11);else ctx.rect(L.x,L.y,L.w,L.h);
      ctx.fill();ctx.stroke();
      ctx.fillStyle=KL?'#4a1f42':'#faf2fa';ctx.textBaseline='middle';ctx.textAlign='center';
      ctx.fillText(L.node.name,L.x+L.w/2,L.y+L.h/2+0.5);
      ctx.textAlign='left';ctx.globalAlpha=1;
    });
  }
  var chipEls={};
  function build(){
    var el=document.getElementById('koala-globe');
    if(el)return el;
    el=document.createElement('div');el.id='koala-globe';
    el.innerHTML='<div class="kg-head"><div class="kg-eyebrow">GLOBAL ROUTES</div>'+
      '<div class="kg-title">三維地球 · 線路一覽</div>'+
      '<div class="kg-sub">弧線從湖南出發流向三台 VPS · 圖例是即時湖南電信延遲 · 可以拖動旋轉地球</div></div>'+
      '<canvas aria-label="三維地球地圖"></canvas><div class="kg-legend"></div>';
    var legend=el.querySelector('.kg-legend');
    NODES.forEach(function(n){
      var chip=document.createElement('span');chip.className='kg-chip';
      var dot=document.createElement('span');dot.className='kg-dot';
      dot.style.background=n.color;dot.style.color=n.color;
      chip.appendChild(dot);
      if(n.home){var hi=document.createElement('i');hi.className='ko-btn-ico amber';hi.setAttribute('aria-hidden','true');
        hi.innerHTML='<svg viewBox="0 0 24 24"><path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5"/><path d="M10 20v-5h4v5"/></svg>';chip.appendChild(hi);}
      chip.appendChild(document.createTextNode(n.name));
      if(n.key){
        var b=document.createElement('b');b.textContent=' · 電信 —';
        chip.appendChild(b);chipEls[n.key]=b;
      }
      legend.appendChild(chip);
    });
    var cv=el.querySelector('canvas');
    cv.addEventListener('pointerdown',function(e){
      dragging=true;lastX=e.clientX;lastY=e.clientY;velX=0;velY=0;
      try{cv.setPointerCapture(e.pointerId);}catch(err){}
    });
    cv.addEventListener('pointermove',function(e){
      if(!dragging)return;
      var dx=e.clientX-lastX,dy=e.clientY-lastY;
      rot+=dx*0.35;
      tilt=Math.max(-0.9,Math.min(0.9,tilt+dy*0.005));
      velX=dx*0.35;velY=dy*0.005;
      lastX=e.clientX;lastY=e.clientY;
    });
    function end(){
      if(dragging){dragging=false;resumeAt=Date.now()+3000;}
    }
    cv.addEventListener('pointerup',end);
    cv.addEventListener('pointercancel',end);
    if(window.IntersectionObserver){
      new IntersectionObserver(function(en){visible=en[0].isIntersecting;}).observe(el);
    }
    var lastDraw=0;
    (function loop(t){
      requestAnimationFrame(loop);
      if(document.hidden)return;
      var _r=el.getBoundingClientRect();
      if(_r.bottom<-80||_r.top>innerHeight+80)return;
      if(t&&t-lastDraw<33)return;lastDraw=t||0;
      if(!document.body.contains(el))return;/*koala-globe-guard-v44*/
      if(!dragging&&!reduced){
        if(Math.abs(velX)>0.01||Math.abs(velY)>0.0004){
          rot+=velX;tilt=Math.max(-0.9,Math.min(0.9,tilt+velY));
          velX*=0.94;velY*=0.94;
        }else if(Date.now()>resumeAt)rot+=0.055;
      }
      try{draw(cv,t||0);}catch(e){try{draw(cv,0);}catch(_e){}}
    })(0);
    return el;
  }
  function loadLatency(){
    fetch('/api/servers',{headers:{'Accept':'application/json'}})
      .then(function(r){return r.json();})
      .then(function(d){
        if(!d||!d.servers)return;
        d.servers.forEach(function(s){
          var b=chipEls[s.name];
          var on=s.last_updated&&(Date.now()-s.last_updated<180000);if(b)b.textContent=' · 電信 '+(on&&typeof s.ping_ct==='number'?s.ping_ct+'ms':'—');
        });
      }).catch(function(){});
  }
  function place(){
    var el=build();
    if(el.parentNode)return;
    var visitor=document.getElementById('koala-visitor');
    if(visitor&&visitor.parentNode){
      visitor.parentNode.insertBefore(el,visitor.nextSibling);return;
    }
    var anchor=document.querySelector('.main-panel')||
      document.querySelector('.terminal-header');
    if(anchor&&anchor.parentNode){
      anchor.parentNode.insertBefore(el,anchor);return;
    }
    var app=document.getElementById('app')||document.body;
    if(app)app.insertBefore(el,app.firstChild);
  }
  function start(){
    place();loadLatency();
    setInterval(function(){if(!document.hidden)loadLatency();},20000);
    new MutationObserver(function(){
      if(!document.getElementById('koala-globe'))place();
    }).observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-globe-end

// koala-arena-v20: carrier x server heatmap, badges, conclusion
(function(){
  var ACCENT={'美國':'#f472b6','韓國春川':'#818cf8','台灣':'#34d399'};
  var FLAG={'US':'🇺🇸 ','KR':'🇰🇷 ','TW':'🇹🇼 '};
  var ORDER={'台灣':0,'韓國春川':1,'美國':2};
  var CARRIERS=[
    {key:'ping_ct',loss:'loss_ct',label:'湖南電信',short:'湖南電信'},
    {key:'ping_cu',loss:'loss_cu',label:'湖南聯通',short:'湖南聯通'},
    {key:'ping_cm',loss:'loss_cm',label:'湖南移動',short:'湖南移動'},
    {key:'ping_node_1',loss:'loss_node_1',label:'中華電信',short:'中華電信'}
  ];
  function el(tag,cls,text){
    var e=document.createElement(tag);
    if(cls)e.className=cls;
    if(text!=null)e.textContent=text;
    return e;
  }
  function fmtBytes(b){
    if(b==null||isNaN(b))return '—';
    if(b<1073741824)return (b/1048576).toFixed(0)+' MB';
    return (b/1073741824).toFixed(2)+' GB';
  }
  // continuous heat color: log scale 15ms(green) -> 260ms(red)
  function heat(ms){/*koala-v37-premium*/
    var f=Math.max(0,Math.min(1,(Math.log(ms)-Math.log(15))/(Math.log(260)-Math.log(15))));
    var stops=[[52,211,153],[34,211,238],[167,139,250],[244,114,182]];
    var seg=Math.min(2,Math.floor(f*3)),lt=f*3-seg;
    var mix=function(a,b){return Math.round(a+(b-a)*lt);};
    var c1=stops[seg],c2=stops[seg+1];
    var r=mix(c1[0],c2[0]),g=mix(c1[1],c2[1]),b=mix(c1[2],c2[2]);
    return 'radial-gradient(120% 140% at 18% 0%,rgba('+r+','+g+','+b+',.20),rgba('+r+','+g+','+b+',.06) 52%,rgba(16,18,38,.94) 100%),linear-gradient(160deg,rgba(30,27,58,.92),rgba(13,16,34,.96))';
  }
  function routeBadges(s){
    return (s.tags||'').split(',').map(function(t){return t.trim();})
      .filter(function(t){return /^(電信|聯通|移動)/.test(t);});
  }
  function build(){
    var box=document.getElementById('koala-arena');
    if(box)return box;
    box=el('div');box.id='koala-arena';
    box.appendChild(el('div','ka-title','線路擂台 · 湖南用哪台最快'));
    box.appendChild(el('div','ka-sub','綜合分 = 近8次中位延遲 + 丟包%×10ms · 分低者勝 · 丟包為TCP探測樣本率(0%=樣本內無丟失) · 每 20 秒更新'));
    var scale=el('div','ka-scale');
    scale.appendChild(el('span',null,'15ms · 快'));
    scale.appendChild(el('span','ka-grad'));
    scale.appendChild(el('span',null,'慢 · 260ms+'));
    box.appendChild(scale);
    var wrap=el('div','ka-scroll');wrap.id='ka-table-wrap';
    box.appendChild(wrap);
    var verdict=el('div','ka-verdict');verdict.id='ka-verdict';
    box.appendChild(verdict);
    var concl=el('div','ka-conclusion');concl.id='ka-conclusion';
    concl.textContent='正在算結論…';
    box.appendChild(concl);
    var strip=el('div','ka-strip');strip.id='ka-strip';
    box.appendChild(strip);
    return box;
  }
  function place(){
    var box=build();
    var ov=document.getElementById('koala-overview');
    if(ov&&ov.parentNode){
      if(box.parentNode!==ov.parentNode||box.previousSibling!==ov)
        ov.parentNode.insertBefore(box,ov.nextSibling);
      return;
    }
    if(box.parentNode)return;
    var globe=document.getElementById('koala-globe');
    if(globe&&globe.parentNode)globe.parentNode.insertBefore(box,globe.nextSibling);
  }
  function render(servers){
    servers=servers.slice().sort(function(a,b){
      return (ORDER[a.name]!=null?ORDER[a.name]:9)-(ORDER[b.name]!=null?ORDER[b.name]:9);
    });
    var wrap=document.getElementById('ka-table-wrap');
    var verdict=document.getElementById('ka-verdict');
    var concl=document.getElementById('ka-conclusion');
    var strip=document.getElementById('ka-strip');
    if(!wrap||!verdict||!strip)return;
    var table=document.createElement('table');
    var thead=document.createElement('thead');
    var hr=document.createElement('tr');
    hr.appendChild(el('th',null,'線路 \\ 機器'));
    servers.forEach(function(s){
      var th=el('th');
      th.style.setProperty('--ka',ACCENT[s.name]||'#f472b6');
      var dot=el('span','ka-dot');th.appendChild(dot);
      th.appendChild(document.createTextNode((FLAG[s.region]||'')+s.name));
      var badges=el('div','ka-badges');
      routeBadges(s).forEach(function(t){badges.appendChild(el('span','ka-badge',t));});
      if(badges.childNodes.length)th.appendChild(badges);
      hr.appendChild(th);
    });
    thead.appendChild(hr);table.appendChild(thead);
    var tbody=document.createElement('tbody');
    verdict.textContent='';
    var wins={},bestOverall=null;
    CARRIERS.forEach(function(c){
      // v67: ranking includes packet loss, score = ms + loss%*10
      var vals=servers.map(function(s){
        var on=s.last_updated&&(Date.now()-s.last_updated<180000);
        if(!on||typeof s[c.key]!=='number')return null;
        var loss=typeof s[c.loss]==='number'?s[c.loss]:0;
        // v79 audit#10: rank by median of last 8 ping samples, not single noisy sample
        var fk=c.key.replace('ping_','');var series=(s.ping||[]).map(function(r){return r[fk];}).filter(function(x){return typeof x==='number'&&x>0;}).slice(-8).sort(function(a,b){return a-b;}); s.__n=s.__n||{};s.__n[c.key]=series.length;
        var med=series.length?series[Math.floor(series.length/2)]:s[c.key];
        s.__med=s.__med||{};s.__med[c.key]=med;
        return med+loss*10;
      });
      var present=vals.filter(function(v){return v!=null;}).sort(function(a,b){return a-b;});
      var best=present.length?present[0]:null;
      var second=present.length>1?present[1]:null;
      var tr=document.createElement('tr');
      tr.appendChild(el('td','ka-carrier',c.label));
      servers.forEach(function(s,i){
        var v=(s.__med&&typeof s.__med[c.key]==='number')?s.__med[c.key]:(typeof s[c.key]==='number'?s[c.key]:null); var winV=vals[i];
        var cls='ka-cell'+((winV!=null&&winV===best)?' ka-win':'');
        var td=el('td',cls);
        if(v!=null)td.style.background=heat(v);
        else td.style.background='rgba(16,11,26,.62)';
        if(winV!=null&&winV===best)td.appendChild(document.createTextNode('✦ '));
        td.appendChild(el('span','ka-ms',v!=null?String(v):'—'));
        td.appendChild(el('small',null,' ms'));
        var loss=s[c.loss];
        // v69: packet loss ALWAYS shown in every arena cell, incl. 0%
        var lossEl=el('span','ka-loss '+(typeof loss==='number'&&loss>0?'bad':'ok'),
          '丟包 '+(typeof loss==='number'?loss+'%':'—'));
        td.appendChild(lossEl); td.appendChild(el('span','ka-n',(s.__n&&s.__n[c.key])?('中位 n='+s.__n[c.key]):'單點'));
        var bar=el('div','ka-bar');var fill=document.createElement('i');
        fill.style.width=(v!=null?Math.max(4,Math.min(100,v/2.6)):0)+'%';
        bar.appendChild(fill);td.appendChild(bar);
        tr.appendChild(td);
        if(winV!=null&&winV===best&&c.key!=='ping_node_1'){
          wins[s.name]=(wins[s.name]||0)+1;
          if(!bestOverall||winV<bestOverall.score)bestOverall={name:s.name,ms:v,score:winV,carrier:c.short};
          var chip=el('span','ka-chip');
          chip.appendChild(document.createTextNode(c.short+'選 '));
          chip.appendChild(el('b',null,s.name));
          var winLoss=typeof s[c.loss]==='number'?s[c.loss]:0;
          chip.appendChild(document.createTextNode('（'+v+'ms · 丟包 '+winLoss+'%'+
            (second!=null&&second>winV?'，綜合分領先第二 '+(Math.round((second-winV)*10)/10)+' 分':'')+'）'));
          verdict.appendChild(chip);
        }
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.textContent='';wrap.appendChild(table);
    // conclusion from real numbers
    if(concl){
      var ranked=servers.map(function(s){return{name:s.name,w:wins[s.name]||0};})
        .sort(function(a,b){return b.w-a.w;});
      concl.textContent='';
      function add(txt,bold){
        concl.appendChild(bold?el('b',null,txt):document.createTextNode(txt));
      }
      add('結論：');
      if(ranked.length&&ranked[0].w>0){
        add(ranked[0].name,true);
        add(' 拿下 '+ranked[0].w+'/3 條湖南線路冠軍（中華電信不計入）');
        if(bestOverall){
          add('，全場最快是'+bestOverall.name+'到'+bestOverall.carrier+'的 ');
          add(bestOverall.ms+'ms',true);
        }
        add('。');
        var others=ranked.slice(1).filter(function(r){return r.w>0;});
        if(others.length)
          add(others.map(function(r){return r.name+' '+r.w+' 冠';}).join('、')+'。');
        else add('其餘機器這輪沒拿到冠軍。');
        add('在湖南日常用，優先選冠軍最多的那台就對了 ');
      }else add('數據還在路上，等下一輪上報再算 ');
    }
    strip.textContent='';
    servers.forEach(function(s){
      var card=el('div','ka-mini');
      card.style.setProperty('--ka',ACCENT[s.name]||'#f472b6');
      card.appendChild(el('div','ka-mname',(FLAG[s.region]||'')+s.name));
      var month=(s.net_rx_monthly||0)+(s.net_tx_monthly||0);
      var r1=el('div','ka-row');
      r1.appendChild(el('span',null,'本月流量'));
      r1.appendChild(el('span',null,fmtBytes(month)+'（↓'+fmtBytes(s.net_rx_monthly)+' ↑'+fmtBytes(s.net_tx_monthly)+'）'));
      card.appendChild(r1);
      var diskPct=s.disk_total?Math.round(100*s.disk_used/s.disk_total):0;
      var r2=el('div','ka-row');
      r2.appendChild(el('span',null,'磁碟'));
      r2.appendChild(el('span',null,(s.disk_used/1024).toFixed(1)+' / '+(s.disk_total/1024).toFixed(0)+' GB · '+diskPct+'%'));
      card.appendChild(r2);
      var track=el('div','ka-track');var fill=el('div','ka-fill');
      fill.style.width=diskPct+'%';track.appendChild(fill);
      card.appendChild(track);
      var r3=el('div','ka-row');
      r3.appendChild(el('span',null,'負載 / 連接'));
      r3.appendChild(el('span',null,(s.load_avg||'—')+' · TCP '+(s.tcp_conn||0)+' · UDP '+(s.udp_conn||0)));
      card.appendChild(r3);
      strip.appendChild(card);
    });
  }
  var loading=false;
  function load(){
    if(loading)return;loading=true;
    fetch('/api/servers',{headers:{'Accept':'application/json'}})
      .then(function(r){return r.json();})
      .then(function(d){if(d&&d.servers)render(d.servers);})
      .catch(function(){})
      .then(function(){loading=false;});
  }
  function start(){
    place();load();
    setInterval(function(){if(!document.hidden)load();},20000);
    new MutationObserver(function(){
      if(!document.getElementById('koala-arena')){place();load();}
      else place();
    }).observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-arena-end

// koala-bw-v22: bandwidth chips (port specs, measured in tips)
(function(){
  var BW={
    '台灣':{t:'帶寬 1Gbps',tip:'端口規格 1Gbps；實測 ↓1.38G ↑490M（Cloudflare 節點多流 2026-12-25）'},
    '韓國春川':{t:'帶寬 50M',tip:'端口規格 50M；實測 ↓48M ↑47M（Cloudflare 節點多流 2026-12-25）'},
    '美國':{t:'帶寬 10Gbps',tip:'端口規格 10Gbps；實測 ↓1.8G ↑2.3G（Ookla 2026-12-24：下行 1843 Mbps、上行 2333 Mbps）'}
  };
  function chip(name){
    var b=BW[name];if(!b)return null;
    var e=document.createElement('span');e.className='ko-bw';e.textContent=b.t;e.title=b.tip;
    return e;
  }
  function nameOf(card){
    return Object.keys(BW).find(function(n){return card.textContent.indexOf(n)!==-1;});
  }
  function render(){
    document.querySelectorAll('#koala-overview .ko-card').forEach(function(card){
      if(card.querySelector('.ko-bw'))return;
      var n=nameOf(card);if(!n)return;
      var c=chip(n),sub=card.querySelector('.ko-sub');
      if(sub&&sub.parentNode)sub.parentNode.insertBefore(c,sub.nextSibling);
      else card.appendChild(c);
    });
    document.querySelectorAll('.server-card').forEach(function(card){
      if(card.querySelector('.ko-bw'))return;
      var n=nameOf(card);if(!n)return;
      var badges=card.querySelector('.card-badges');
      if(badges)badges.insertBefore(chip(n),badges.firstChild);
      else{var head=card.querySelector('.server-card-header');if(head)head.appendChild(chip(n));}
    });
  }
  function start(){
    render();
    new MutationObserver(function(){if(render._q)return;render._q=1;requestAnimationFrame(function(){render._q=0;render();});}).observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-bw-end
// koala-i18n-v37: EN/JA for custom sections + upstream language sync
(function(){
  // [zh, en, ja] longest-first applied
  var D=[
  ['現在','Now','現在'],
  ['今天是 ','Today is ','今日は '],
  ['線路 \\\\ 機器','Route \\ Server','回線 \\ サーバー'],
  ['線路','Route','回線'],
  ['機器','Server','サーバー'],
  ['丟包','loss','ロス'],
  ['比第二快','faster than 2nd','2位より速い'],
  ['小考拉 BGM','Koala BGM','小考拉 BGM'],
  ['小考拉','Koala','小考拉'],
  ['領域','Domain','領域'],
  ['小考拉的 VPS 探針 · 湖南三網延遲每 20 秒自動更新 · 線路標籤由 VPS 每 6 小時自動實測','Koala VPS Monitor · Hunan carrier latency updates every 20s · route labels measured by each VPS every 6h','小考拉 VPS 監視 · 湖南3キャリア遅延は20秒ごとに更新 · 回線ラベルは各VPSが6時間ごとに実測'],
  ['平安夜快樂！雪花飄飄，三台機器陪你過節 ','Merry Christmas Eve! Snow is falling, three servers keep you company ','クリスマスイブおめでとう！雪が舞い、3台のサーバーが一緒にお祝い '],
  ['綜合分 = 近8次中位延遲 + 丟包%×10ms · 分低者勝 · 丟包為TCP探測樣本率(0%=樣本內無丟失) · 每 20 秒更新','Score = median latency (last 8) + loss%×10ms · lowest wins · loss = TCP probe sample rate','スコア = 直近8回中央値 + ロス%×10ms · 低いほど勝ち'],
  ['串流解鎖','Streaming unlock','配信解錠'],['檢測於','Checked','確認'],['每 3 小時更新','updates every 3h','3時間ごとに更新'],['數據偏舊','stale','古いデータ'],['線路擂台 · 湖南用哪台最快','Route arena · fastest to Hunan','回線アリーナ'],['本月流量','Monthly traffic','今月の通信量'],['磁碟','Disk','ディスク'],['負載 / 連接','Load / conn','負荷 / 接続'],
  ['弧線從湖南出發流向三台 VPS · 圖例是即時湖南電信延遲 · 可以拖動旋轉地球','Arcs flow from Hunan to the three VPS · legend shows live Hunan Telecom latency · drag to spin','弧は湖南から3台のVPSへ · 凡例は湖南電信のリアルタイム遅延 · ドラッグで回転'],
  ['🎆 跨年夜！倒數迎接新的一年','🎆 New Year Eve! Counting down to a new year','🎆 大晦日！新年へのカウントダウン'],
  ['🎉 新年快樂！新的一年線路繼續快','🎉 Happy New Year! May routes stay fast','🎉 あけましておめでとう！今年も回線が速くありますように'],
  ['🎅 聖誕快樂！Merry Christmas 🎁','🎅 Merry Christmas! 🎁','🎅 メリークリスマス！🎁'],
  ['線路擂台 · 湖南用哪台最快','Route Arena · Fastest to Hunan','回線アリーナ · 湖南へ最速はどれ'],
  ['即時總覽 · 誰最快','Live Overview · Who is fastest','リアルタイム概要 · 最速はどれ'],
  ['三維地球 · 線路一覽','3D Globe · Routes','3D地球 · 回線一覧'],
  ['Powered by 小考拉領域','Powered by Koala Domain ','Powered by 小考拉領域'],
  ['小考拉VPS 探針','Koala VPS Monitor','小考拉VPS 監視'],
  ['小考拉 VPS 探針載入中…','Loading Koala VPS Monitor…','小考拉 VPS 監視 読み込み中…'],
  ['，歡迎來到小考拉的 VPS 探針',', welcome to Koala VPS Monitor','、小考拉 VPS 監視へようこそ'],
  ['，很高興見到你',', nice to meet you','、お会いできて嬉しいです'],
  ['嗨！我是小考拉，點我幹嘛呀','Hi! I am Koala, why poke me','やあ！小考拉だよ、なんでつつくの'],
  ['✦ 謝謝你來看我的探針','✦ Thanks for visiting my monitor','✦ 監視を見に来てくれてありがとう'],
  ['台灣那台到湖南最快哦','Taiwan is fastest to Hunan','台湾が湖南へ最速だよ'],
  ['美國、韓國、台灣三台都在跑','USA, Korea and Taiwan all running','アメリカ・韓国・台湾、3台とも稼働中'],
  ['主題可以換五種顏色','Five theme colors to play with','テーマは5色から選べるよ'],
  ['下面有今日數據故事','Today data story below','下に今日のデータストーリー'],
  ['BGM 是《不是我的》哦','BGM is “Not Mine”','BGMは《不是我的》だよ'],
  ['今天線路也穩穩的','Routes are stable today','今日も回線は安定'],
  ['夜深了也要注意休息哦','It is late, get some rest','夜更かし注意、休んでね'],
  ['冬天到了，注意保暖','Winter is here, stay warm','冬だよ、暖かくしてね'],
  ['今天也要開開心心哦','Have a happy day!','今日も楽しく過ごしてね！'],
  ['🎃 萬聖節快樂','🎃 Happy Halloween','🎃 ハッピーハロウィン'],
  ['✦ 情人節快樂','✦ Happy Valentine Day','✦ ハッピーバレンタイン'],
  ['正在讀三台機器的故事…','Reading the story of three servers…','3台のサーバーの物語を読み込み中…'],
  ['三台小機器今天有 ','The three little servers: ','3台の小さなサーバー、今日は '],
  [' 台在線',' online',' 台オンライン'],
  ['跑得最快的是 ','Fastest is ','最速は '],
  ['，眨個眼就到了。',', there in a blink.','、瞬きの間に到着。'],
  ['本月一共搬運了 ','Moved this month: ','今月運んだ量：'],
  [' 流量，三台累計已運行 ',' total, three servers up for ','、3台合計稼働 '],
  ['。線路穩穩的，小考拉放心 ','. Routes stable, Koala is relieved ','。回線安定、小考拉も安心 '],
  ['只要 ','Just ','あと '],
  ['數據還在路上，等下一輪上報再算 ','Data on its way, calculating next round ','データ到着待ち、次回計算します '],
  ['其餘機器這輪沒拿到冠軍。','Others won no route this round.','他のサーバーは今回優勝なし。'],
  ['在湖南日常用，優先選冠軍最多的那台就對了 ','For daily use in Hunan, pick the one with most wins ','湖南での日常利用は優勝最多の1台がおすすめ '],
  ['，全場最快是',', fastest overall is ',', 全体最速は '],
  [' 條線路冠軍',' carrier routes',' 回線で優勝'],
  [' 拿下 ',' wins ',' が '],
  [' 冠',' wins',' 勝'],
  ['結論：','Conclusion: ','結論：'],
  ['正在算結論…','Calculating conclusion…','結論を計算中…'],
  ['湖南市級 · TCP443','Hunan cities · TCP443','湖南市級 · TCP443'],
  ['湖南最快線路','fastest route to Hunan','湖南への最速回線'],
  ['湖南最快','Fastest to Hunan','湖南最速'],
  ['湖南最快 ✦','👑 Fastest to Hunan','👑 湖南最速'],
  ['湖南電信延遲走勢','Hunan Telecom latency trend','湖南電信 遅延推移'],
  ['湖南電信','Hunan Telecom','湖南電信'],
  ['湖南聯通','Hunan Unicom','湖南聯通'],
  ['湖南移動','Hunan Mobile','湖南移動'],
  ['湖南長沙','Changsha, Hunan','湖南・長沙'],
  ['中華電信·HiNet','Chunghwa · HiNet','中華電信·HiNet'],
  ['中華電信','Chunghwa Telecom','中華電信'],
  ['🔴 湖南電信','🔴 Hunan Telecom','🔴 湖南電信'],
  ['🟣 湖南聯通','🟣 Hunan Unicom','🟣 湖南聯通'],
  ['🟢 湖南移動','🟢 Hunan Mobile','🟢 湖南移動'],
  ['🔵 中華電信','🔵 Chunghwa','🔵 中華電信'],
  ['韓國春川','Chuncheon, Korea','韓国・春川'],
  ['台灣','Taiwan','台湾'],
  ['美國','USA','アメリカ'],
  ['韓國','Korea','韓国'],
  ['電信','Telecom','電信'],
  ['聯通','Unicom','聯通'],
  ['移動','Mobile','移動'],
  ['中華','Chunghwa','中華'],
  ['長沙','Changsha','長沙'],
  ['株洲','Zhuzhou','株洲'],
  ['郴州','Chenzhou','郴州'],
  ['懷化','Huaihua','懐化'],
  ['永州','Yongzhou','永州'],
  ['湘潭','Xiangtan','湘潭'],
  ['衡陽','Hengyang','衡陽'],
  ['婁底','Loudi','婁底'],
  ['邵陽','Shaoyang','邵陽'],
  ['湘西','Xiangxi','湘西'],
  ['張家界','Zhangjiajie','張家界'],
  ['桃園','Taoyuan','桃園'],
  ['湖南','Hunan','湖南'],
  ['帶寬','Bandwidth','帯域幅'],
  ['節點','Nodes','ノード'],
  ['串流解鎖','Streaming Unlock','ストリーミング解除'],
  ['巴哈姆特動畫瘋','Bahamut Anime','巴哈姆特動畫瘋'],
  ['地區限制','Region locked','地域制限'],
  ['端口規格','Port spec','ポート仕様'],
  ['實測','measured','実測'],
  ['下行','down','下り'],
  ['上行','up','上り'],
  ['節點多流','multi-stream','マルチストリーム'],
  ['累計運行','Uptime','稼働累計'],
  ['剩餘價值','Remaining value','残存価値'],
  ['残存価値','Remaining value','残存価値'],
  ['剩余价值','Remaining value','残存価値'],
  ['📊 本月流量','📊 Monthly traffic','📊 今月の通信量'],
  ['💾 磁碟','💾 Disk','💾 ディスク'],
  ['⚙️ 負載 / 連接','⚙️ Load / Conn','⚙️ 負荷 / 接続'],
  ['已運行 ','⏱ Up ','⏱ 稼働 '],
  ['已運行 ','Up ','稼働 '],
  ['更新於 ','Updated ','更新 '],
  ['更新失敗，稍後自動重試','Update failed, retrying soon','更新失敗、まもなく再試行'],
  ['分享面板','Share panel','パネルを共有'],
  ['已複製連結','Link copied','リンクをコピーしました'],
  ['↻ 刷新','↻ Refresh','↻ 更新'],
  ['極佳','Excellent','最高'],
  ['良好','Good','良好'],
  ['注意','Warning','注意'],
  ['離線','Offline','オフライン'],
  ['BGM 播放中','BGM playing','BGM再生中'],
  ['BGM 已關','🔇 BGM off','🔇 BGMオフ'],
  ['玩一玩','Play','遊ぶ'],
  ['特效','Effects','エフェクト'],
  ['圓體','🔤 Round font','🔤 丸文字'],
  ['櫻花','Sakura','桜'],
  ['💜 薰衣草','💜 Lavender','💜 ラベンダー'],
  ['🌊 海洋','🌊 Ocean','🌊 オーシャン'],
  ['🍃 薄荷','🍃 Mint','🍃 ミント'],
  ['🌅 金橙','🌅 Golden','🌅 ゴールデン'],
  ['今日數據故事','Today data story','今日のデータストーリー'],
  ['回到頂部','Back to top','トップへ戻る'],
  ['點我','Tap me','タップして'],
  ['載入中…','Loading…','読み込み中…'],
  ['三維地球地圖','3D globe map','3D地球マップ'],
  ['📍 來自','📍 From','📍 所在地'],['來自','From','所在地'],['綜合分領先第二','score ahead of 2nd by','総合スコアで2位に'],['台北時間','Taipei time','台北時間'],['中華電信（參考）','Chunghwa Telecom (ref)','中華電信（参考）'],['不計入湖南冠軍','not counted in Hunan wins','湖南の勝ち数に含まない'],
  ['💻 系統','💻 System','💻 システム'],
  ['🧭 瀏覽器','🧭 Browser','🧭 ブラウザ'],
  ['🕐 時區','🕐 Timezone','🕐 タイムゾーン'],
  ['📡 網絡','📡 Network','📡 ネットワーク'],
  ['天氣載入中…','🌡️ Weather loading…','🌡️ 天気読み込み中…'],
  ['濕度','Humidity','湿度'],
  ['早上好','Good morning','おはよう'],
  ['午安','Good noon','こんにちは'],
  ['下午好','Good afternoon','こんにちは'],
  ['晚上好','Good evening','こんばんは'],
  ['夜深了','Late night','夜更け'],
  ['未知系統','Unknown system','不明なシステム'],
  ['Android 手機','Android phone','Androidスマホ'],
  ['Android 平板','Android tablet','Androidタブレット'],
  ['電腦','Computer','パソコン'],
  ['瀏覽器','Browser','ブラウザ'],
  ['中國大陸','Mainland China','中国本土'],
  ['香港','Hong Kong','香港'],
  ['澳門','Macau','マカオ'],
  ['日本','Japan','日本'],
  ['新加坡','Singapore','シンガポール'],
  ['馬來西亞','Malaysia','マレーシア'],
  ['泰國','Thailand','タイ'],
  ['越南','Vietnam','ベトナム'],
  ['菲律賓','Philippines','フィリピン'],
  ['印尼','Indonesia','インドネシア'],
  ['印度','India','インド'],
  ['英國','United Kingdom','イギリス'],
  ['德國','Germany','ドイツ'],
  ['法國','France','フランス'],
  ['荷蘭','Netherlands','オランダ'],
  ['西班牙','Spain','スペイン'],
  ['義大利','Italy','イタリア'],
  ['瑞士','Switzerland','スイス'],
  ['瑞典','Sweden','スウェーデン'],
  ['俄羅斯','Russia','ロシア'],
  ['加拿大','Canada','カナダ'],
  ['巴西','Brazil','ブラジル'],
  ['澳洲','Australia','オーストラリア'],
  ['紐西蘭','New Zealand','ニュージーランド'],
  ['晴','Sunny','晴れ'],
  ['晴時多雲','Partly cloudy','晴れ時々曇り'],
  ['多雲','Cloudy','曇り'],
  ['陰','Overcast','曇天'],
  ['霧','Fog','霧'],
  ['毛毛雨','Drizzle','霧雨'],
  ['陣雨','Showers','にわか雨'],
  ['小雨','Light rain','小雨'],
  ['中雨','Rain','雨'],
  ['大雨','Heavy rain','大雨'],
  ['陣雨','Showers','にわか雨'],
  ['雷雨','Thunderstorm','雷雨'],
  ['暴雨','Storm','暴風雨'],
  ['小雪','Light snow','小雪'],
  ['中雪','Snow','雪'],
  ['大雪','Heavy snow','大雪'],
  ['選 ','pick ','選択：'],
  ['，到',', to',', '],
  ['的 ',' at ',' の '],
  [' 天',' days','日'],
  ['。','. ','。']
  ];
  D.sort(function(a,b){return b[0].length-a[0].length;});
  var WEEK={en:['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'],
            ja:['日曜日','月曜日','火曜日','水曜日','木曜日','金曜日','土曜日']};
  var WMAP={'日':0,'一':1,'二':2,'三':3,'四':4,'五':5,'六':6};
  function translate(s,lang){
    if(lang==='zh')return s;
    var i=lang==='en'?1:2;
    s=s.replace(/今天是 (\d+) 月 (\d+) 日 · 星期(.)/,function(m,mo,d,w){
      return lang==='en'?('Today is '+mo+'/'+d+' · '+WEEK.en[WMAP[w]]):('今日は'+mo+'月'+d+'日 · '+WEEK.ja[WMAP[w]]);
    });
    s=s.replace(/丟包 ([\d.]+%)/g,lang==='en'?'loss $1':'ロス $1');
    s=s.replace(/，比第二快 ([\d.]+ms)/g,lang==='en'?', $1 faster than 2nd':', 2位より$1速い');
    for(var k=0;k<D.length;k++){
      if(s.indexOf(D[k][0])!==-1)s=s.split(D[k][0]).join(D[k][i]);
    }
    return s;
  }
  function detect(){
    try{
      var p=new URLSearchParams(location.search).get('lang');
      if(p){p=p.toLowerCase();if(p==='en')return 'en';if(p==='ja')return 'ja';if(p.indexOf('zh')===0)return 'zh';}
      var k=localStorage.getItem('koala-lang');
      if(k==='en'||k==='ja'||k==='zh')return k;
      var u=localStorage.getItem('language_preference');
      if(u==='en')return 'en';if(u==='ja')return 'ja';
      if(u&&u.indexOf('zh')!==0&&u!=='auto')return 'en';
    }catch(e){}
    return 'zh';
  }
  var lang=detect();
  var orig=new WeakMap(),last=new WeakMap(),applying=false;
  function applyNode(n){
    if(n.parentElement&&n.parentElement.closest('#koala-lang-toggle'))return;
    var cur=n.nodeValue;
    if(cur==null)return;
    if(last.get(n)!==cur){orig.set(n,cur);}
    var o=orig.get(n);
    if(o==null||!/[㐀-鿿]/.test(o))return;
    var t=translate(o,lang);
    if(t!==cur){last.set(n,t);n.nodeValue=t;}
    else last.set(n,cur);
  }
  function applyAttrs(el){
    ['title','aria-label','placeholder'].forEach(function(a){
      var v=el.getAttribute&&el.getAttribute(a);
      if(v&&/[㐀-鿿]/.test(v)){
        var key='data-ko-orig-'+a;
        if(!el.hasAttribute(key))el.setAttribute(key,v);
        el.setAttribute(a,translate(el.getAttribute(key),lang));
      }
    });
  }
  function walk(root){
    if(!root)return;
    var w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    var nodes=[];while(w.nextNode())nodes.push(w.currentNode);
    nodes.forEach(applyNode);
    if(root.querySelectorAll)root.querySelectorAll('[title],[aria-label],[placeholder]').forEach(applyAttrs);
    if(document.title&&/[㐀-鿿]/.test(document.title)){
      if(!window.__koTitleOrig)window.__koTitleOrig=document.title;
      document.title=translate(window.__koTitleOrig,lang);
    }
  }
  function apply(){if(applying)return;applying=true;try{walk(document.body);}catch(e){}applying=false;markToggle();}
  var LANGS=[['zh','繁體中文','🇹🇼'],['en','English','🇺🇸'],['ja','日本語','🇯🇵']];
  function langName(l){for(var i=0;i<LANGS.length;i++)if(LANGS[i][0]===l)return LANGS[i][1];return LANGS[0][1];}
  function markToggle(){
    var cur=document.getElementById('koala-lang-cur');
    if(cur)cur.textContent=langName(lang);
    document.querySelectorAll('#koala-lang-menu button').forEach(function(b){
      var on=b.dataset.lang===lang;
      b.classList.toggle('on',on);
      b.setAttribute('aria-checked',on?'true':'false');
    });
  }
  function setLang(l){
    try{
      localStorage.setItem('koala-lang',l);
      localStorage.setItem('language_preference',l==='zh'?'zh-TW':l);
    }catch(e){}
    var u=new URL(location.href);u.searchParams.set('lang',l==='zh'?'zh-TW':l);
    location.href=u.toString();
  }
  function toggle(){
    if(document.getElementById('koala-lang-toggle'))return;
    var box=document.createElement('div');box.id='koala-lang-toggle';
    var menu=document.createElement('div');menu.id='koala-lang-menu';
    menu.setAttribute('role','menu');menu.setAttribute('aria-label','Language / 語言 / 言語');
    var head=document.createElement('div');head.className='head';
    head.innerHTML='<i class="ko-btn-ico cyan" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/></svg></i><span>Language</span>';menu.appendChild(head);
    LANGS.forEach(function(x){
      var b=document.createElement('button');b.dataset.lang=x[0];
      b.setAttribute('role','menuitemradio');
      b.setAttribute('aria-label',x[1]);
      var f=document.createElement('span');f.className='flag';f.textContent=x[2];
      var t=document.createElement('span');t.textContent=x[1];
      var tick=document.createElement('span');tick.className='tick';tick.textContent='✓';
      b.appendChild(f);b.appendChild(t);b.appendChild(tick);
      b.onclick=function(){box.classList.remove('open');setLang(x[0]);};
      menu.appendChild(b);
    });
    var pill=document.createElement('button');pill.id='koala-lang-pill';
    pill.setAttribute('aria-haspopup','menu');pill.setAttribute('aria-expanded','false');
    pill.setAttribute('aria-label','Language / 語言 / 言語');
    pill.title='Language / 語言 / 言語';
    var g=document.createElement('span');g.className='globe ko-btn-ico cyan';g.setAttribute('aria-hidden','true');g.innerHTML='<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/></svg>';
    var cur=document.createElement('span');cur.id='koala-lang-cur';cur.textContent=langName(lang);
    var chev=document.createElement('span');chev.className='chev';chev.textContent='▾';
    pill.appendChild(g);pill.appendChild(cur);pill.appendChild(chev);
    var idleT=null;
    function armIdle(){clearTimeout(idleT);
      idleT=setTimeout(function(){if(!box.classList.contains('open'))box.classList.add('idle');},4000);}
    function wake(){box.classList.remove('idle');armIdle();}
    box.addEventListener('pointerenter',wake);
    box.addEventListener('focusin',wake);
    armIdle();
    pill.onclick=function(e){
      e.stopPropagation();
      wake();
      var open=box.classList.toggle('open');
      pill.setAttribute('aria-expanded',open?'true':'false');
    };
    document.addEventListener('click',function(e){
      if(!box.contains(e.target)){box.classList.remove('open');
        pill.setAttribute('aria-expanded','false');}
    });
    document.addEventListener('keydown',function(e){
      if(e.key==='Escape'){box.classList.remove('open');
        pill.setAttribute('aria-expanded','false');}
    });
    box.appendChild(menu);box.appendChild(pill);
    document.body.appendChild(box);markToggle();
  }
  function start(){
    toggle();apply();
    var t=null;
    new MutationObserver(function(){
      if(applying)return;
      clearTimeout(t);t=setTimeout(function(){toggle();apply();},60);
    }).observe(document.documentElement,{childList:true,subtree:true,characterData:true});
    window.addEventListener('languageChanged',function(e){
      var l=e.detail&&e.detail.lang;
      lang=(l==='en')?'en':(l==='ja'?'ja':(l&&l.indexOf('zh')===0?'zh':'en'));
      try{localStorage.setItem('koala-lang',lang);}catch(err){}
      apply();
    });
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();
// koala-splash-v37: full-screen flashy video intro; tap starts BGM
// via the existing first-interaction listener (respects koala-bgm=off)
(function(){
  if(document.getElementById('koala-intro-v37'))return;
  var lang='zh';
  try{
    var p=new URLSearchParams(location.search).get('lang');
    if(p){p=p.toLowerCase();lang=p==='en'?'en':(p==='ja'?'ja':'zh');}
    else{var k=localStorage.getItem('koala-lang');
      if(k==='en'||k==='ja')lang=k;}
  }catch(e){}
  var T={
    zh:{title:'小考拉 VPS 探針',sub:'台灣 · 韓國春川 · 美國',tag:'小考拉領域 · 全天候守望',tap:'輕觸進入'},
    en:{title:'KOALA VPS MONITOR',sub:'Taiwan · Chuncheon · USA',tag:'Koala Domain · Always Watching',tap:'Tap to enter'},
    ja:{title:'小考拉 VPS 監視',sub:'台湾 · 韓国・春川 · アメリカ',tag:'小考拉領域 · いつも見守る',tap:'タップして入る'}
  }[lang];
  var NAME_I18N={
    '台灣':{en:'Taiwan',ja:'台湾'},'臺灣':{en:'Taiwan',ja:'台湾'},
    '韓國春川':{en:'Chuncheon',ja:'韓国・春川'},'韓國':{en:'Korea',ja:'韓国'},
    '美國':{en:'USA',ja:'アメリカ'},'日本':{en:'Japan',ja:'日本'},
    '香港':{en:'Hong Kong',ja:'香港'},'新加坡':{en:'Singapore',ja:'シンガポール'},
    '德國':{en:'Germany',ja:'ドイツ'},'英國':{en:'UK',ja:'イギリス'},
    '荷蘭':{en:'Netherlands',ja:'オランダ'},'法國':{en:'France',ja:'フランス'}
  };
  function localName(n){
    n=String(n||'').trim();
    if(lang!=='zh'&&NAME_I18N[n]&&NAME_I18N[n][lang])return NAME_I18N[n][lang];
    return n;
  }
  var reduced=false;
  try{reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;}catch(e){}
  var API='https://cf-route-updater.john-box01.workers.dev';
  function build(){
    if(!document.body||document.getElementById('koala-intro-v37'))return;
    var box=document.createElement('div');box.id='koala-intro-v37';
    box.setAttribute('role','button');
    box.setAttribute('aria-label',T.tap);
    function mkVideo(cls){
      var el=document.createElement('video');el.className=cls;
      el.src='/koala/splash-1080p60.mp4?v=80';
      el.muted=true;el.loop=true;el.playsInline=true;
      el.setAttribute('muted','');el.setAttribute('playsinline','');
      el.setAttribute('webkit-playsinline','');el.setAttribute('aria-hidden','true');
      if(reduced){el.preload='none';}
      else{el.autoplay=true;el.setAttribute('autoplay','');el.preload='auto';}
      return el;
    }
    var bgv=null;
    var frame=document.createElement('div');frame.className='kiv-frame';
    var poster=document.createElement('img');poster.src='https://cf-route-updater.john-box01.workers.dev/stats-poster.jpg';poster.onerror=function(){poster.remove()};poster.alt='';poster.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:cover';
    frame.appendChild(poster);
    var v=mkVideo('kiv-main');v.style.opacity='0';v.style.transition='opacity .35s ease';
    v.addEventListener('canplay',function(){v.style.opacity='1';},{once:true});
    v.addEventListener('playing',function(){v.style.opacity='1';},{once:true});
    frame.appendChild(v);
    var veil=document.createElement('div');veil.className='kiv-veil';box.appendChild(veil);
    var flash=document.createElement('div');flash.className='kiv-flash';box.appendChild(flash);
    if(!reduced){
      for(var i=0;i<4;i++){
        var pt=document.createElement('span');pt.className='kiv-petal';
        var sz=8+Math.random()*10;
        pt.style.cssText='left:'+(Math.random()*100)+'%;width:'+sz+'px;height:'+(sz*.72)+'px;'+
          '--kx:'+((Math.random()*140-70).toFixed(0))+'px;'+
          'animation-duration:'+(5.5+Math.random()*5).toFixed(1)+'s;'+
          'animation-delay:-'+(Math.random()*8).toFixed(1)+'s;opacity:'+(.18+Math.random()*.3).toFixed(2);
        box.appendChild(pt);
      }
    }
    var core=document.createElement('div');core.className='kiv-core';
    var ti=document.createElement('div');ti.className='kiv-title';ti.textContent=T.title;
    var rule=document.createElement('div');rule.className='kiv-rule';
    var su=document.createElement('div');su.className='kiv-sub';su.textContent=T.sub;
    var tg=document.createElement('div');tg.className='kiv-tag';tg.textContent=T.tag;
    var tap=document.createElement('div');tap.className='kiv-tap';tap.textContent=T.tap;
    core.appendChild(ti);core.appendChild(rule);core.appendChild(su);
    core.appendChild(tg);core.appendChild(tap);
    function fitSub(){
      try{
        su.style.fontSize='';su.style.letterSpacing='';
        var avail=Math.min(window.innerWidth*0.92,880);
        var size=parseFloat(getComputedStyle(su).fontSize)||13;
        var guard=0;
        while(su.scrollWidth>avail&&size>8.5&&guard++<24){
          size-=0.5;su.style.fontSize=size+'px';
          if(size<11)su.style.letterSpacing='.18em';
        }
      }catch(e){}
    }
    fitSub();
    // Dynamic subtitle: follow live server list (panel order), fallback stays
    try{
      fetch('/api/servers',{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
        var list=(d&&d.servers)||[];
        list=list.filter(function(x){return x&&x.name&&String(x.is_hidden)!=='1';});
        list.sort(function(a,b){
          var ao=(a.sort_order==null?999:a.sort_order),bo=(b.sort_order==null?999:b.sort_order);
          return ao-bo;
        });
        var names=list.map(function(x){return localName(x.name);}).filter(Boolean);
        if(!names.length)return;
        var text=names.join(' · ');
        if(text===su.textContent){fitSub();return;}
        su.style.opacity='0';
        setTimeout(function(){su.textContent=text;fitSub();su.style.opacity='1';},220);
      }).catch(function(){});
    }catch(e){}
    box.appendChild(frame);
    box.appendChild(core);
    document.querySelectorAll('#koala-prepaint').forEach(function(n){n.remove();});
    document.body.appendChild(box);
    document.body.classList.add('kiv-lock');
    if(!reduced){[v].forEach(function(el){var pr=el.play();if(pr&&pr.catch)pr.catch(function(){});});}
    var done=false;
    function dismiss(){
      if(done)return;done=true;
      document.removeEventListener('keydown',onKey,true);
      box.classList.add('kiv-hide');
      document.body.classList.remove('kiv-lock');
      setTimeout(function(){try{v.pause();}catch(e){}box.remove();},700);
    }
    function onKey(){dismiss();}
    // click: the preceding pointerdown already triggered the existing
    // BGM first-interaction handler (skipped if user set koala-bgm=off)
    box.addEventListener('click',dismiss);box.addEventListener('pointerdown',dismiss);
    document.addEventListener('keydown',onKey,true);
    // v59: no auto-enter timer; splash video loops until user taps
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',build);
  else build();
})();


// koala-premium-v37: SVG icons, hide $ finance, block stats finance modal, theme fallback
(function(){
  try{
    if(localStorage.getItem('koala-theme')==='kaoruhana')localStorage.removeItem('koala-theme');
    if(document.documentElement.getAttribute('data-koala-theme')==='kaoruhana')
      document.documentElement.removeAttribute('data-koala-theme');
  }catch(e){}
  var ICONS={
    trophy:'<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M7 6H4a2 2 0 0 0 2 4h1M17 6h3a2 2 0 0 1-2 4h-1"/>',
    gauge:'<path d="M4 14a8 8 0 1 1 16 0"/><path d="M12 14l4-4"/><circle cx="12" cy="14" r="1.4"/>',
    globe:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/>',
    palette:'<circle cx="12" cy="12" r="9"/><circle cx="8.5" cy="10" r="1" fill="currentColor"/><circle cx="12" cy="7.5" r="1" fill="currentColor"/><circle cx="15.5" cy="10" r="1" fill="currentColor"/><path d="M12 21c4 0 5-2 3.5-3.5C14 16 16 14 18 14"/>',
    book:'<path d="M5 4h13a1 1 0 0 1 1 1v15H6a2 2 0 0 1-2-2V5a1 1 0 0 1 1-1z"/><path d="M4 18a2 2 0 0 1 2-2h13"/>',
    compass:'<circle cx="12" cy="12" r="9"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
    spark:'<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
    wave:'<path d="M3 12c2.5-4 5-4 7.5 0S15.5 16 18 12s2.5-3 3-2"/>'
  };
  function icon(name){
    var sp=document.createElement('span');sp.className='ko-ico';sp.setAttribute('aria-hidden','true');
    sp.innerHTML='<svg viewBox="0 0 24 24">'+ICONS[name]+'</svg>';return sp;
  }
  var TITLES=[
    ['#koala-arena .ka-title','trophy'],['#koala-overview .ko-title','gauge'],
    ['#koala-globe .kg-title','globe'],['#koala-funbar .kf-title','palette'],
    ['#koala-story .ks-title','book'],['#koala-visitor .kv-title','spark']
  ];
  function stripEmojiText(el){
    if(!el)return;
    var n=el.firstChild;
    if(n&&n.nodeType===3){
      n.nodeValue=n.nodeValue.replace(/^[\s\p{Extended_Pictographic}\uFE0F\u200D]+/u,'');
    }
  }
  function polish(){
    TITLES.forEach(function(x){
      var el=document.querySelector(x[0]);
      if(el&&!el.querySelector('.ko-ico')){stripEmojiText(el);el.insertBefore(icon(x[1]),el.firstChild);}
    });
    var concl=document.getElementById('ka-conclusion');
    if(concl&&concl.firstChild&&concl.firstChild.nodeType===3&&/🧭/.test(concl.firstChild.nodeValue)){
      concl.firstChild.nodeValue=concl.firstChild.nodeValue.replace(/🧭\s*/,'');
      concl.insertBefore(icon('compass'),concl.firstChild);
    }
    // hide upstream $ terminal/finance markers in titles
    document.querySelectorAll('.terminal-title,.panel-title,.site-title').forEach(function(el){
      el.childNodes.forEach(function(n){
        if(n.nodeType===3)n.nodeValue=n.nodeValue.replace(/^\s*\$\s*/,'');
      });
    });
    // remove any standalone $ finance trigger buttons
    document.querySelectorAll('button,a,[role="button"]').forEach(function(el){
      var t=(el.textContent||'').trim();
      if((t.length===1&&t.charCodeAt(0)===36)||/^FINANCE/i.test(t))el.style.display='none';
    });
  }
  // stats card must not open finance modal
  document.addEventListener('click',function(e){
    var t=e.target;
    if(t&&t.closest&&t.closest('.mikus-global-stats,.global-stats,[data-koala-uptime-v25]')){
      e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();
    }
  },true);
  function start(){
    polish();
    var t=null;
    new MutationObserver(function(){clearTimeout(t);t=setTimeout(polish,80);})
      .observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start);
  else start();
})();

// koala-i18n-end
