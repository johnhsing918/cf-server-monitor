// Koala native head boot v39

(function(){try{
  function paint(){
    if(!document.body||document.getElementById('koala-intro-v37'))return;
    var existing=document.getElementById('koala-prepaint');
    if(existing){var iv0=setInterval(function(){if(document.getElementById('koala-intro-v37')){clearInterval(iv0);existing.remove();}},50);setTimeout(function(){clearInterval(iv0);existing.remove();},3000);return;}
    var d=document.createElement('div');d.id='koala-prepaint';d.setAttribute('aria-hidden','true');
    var t=document.createElement('span');t.textContent='小考拉 VPS 探針';d.appendChild(t);
    document.body.appendChild(d);
    var iv=setInterval(function(){
      if(document.getElementById('koala-intro-v37')){clearInterval(iv);d.remove();}
    },50);
    setTimeout(function(){clearInterval(iv);d.remove();},3000);
  }
  if(document.body)paint();
  else new MutationObserver(function(m,o){if(document.body){o.disconnect();paint();}})
    .observe(document.documentElement,{childList:true});
}catch(e){}})();

;

(function(){try{
  var p=new URLSearchParams(location.search).get('lang');
  var map={en:'en',ja:'ja',zh:'zh-TW','zh-tw':'zh-TW','zh-cn':'zh'};
  if(p&&map[p.toLowerCase()]){
    var v=map[p.toLowerCase()];
    localStorage.setItem('language_preference',v);
    localStorage.setItem('koala-lang',v==='en'?'en':(v==='ja'?'ja':'zh'));
  }
}catch(e){}})();

// v56 splash watchdog: never stuck on refresh
(function(){function kill(){var a=document.getElementById('koala-intro-v37');if(a)a.remove();var b=document.getElementById('koala-prepaint');if(b)b.remove();if(document.body)document.body.classList.remove('kiv-lock');}setTimeout(kill,5000);addEventListener('pointerdown',function(){setTimeout(kill,50);},{once:true});})();
