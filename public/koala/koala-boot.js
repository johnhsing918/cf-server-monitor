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

// v59: splash loops until user taps; no auto-dismiss watchdog
