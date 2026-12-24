// Koala native head boot v39

(function(){try{
  function paint(){
    if(!document.body||document.getElementById('koala-intro-v37'))return;
    var existing=document.getElementById('koala-prepaint');
    if(existing){var iv0=setInterval(function(){if(document.getElementById('koala-intro-v37')){clearInterval(iv0);existing.remove();}},50);setTimeout(function(){clearInterval(iv0);existing.remove();},3000);return;}
    /* v57 single splash: never create a second prepaint; HTML prepaint is the only one */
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
