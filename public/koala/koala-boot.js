// Koala head boot v81: admin guard + language param + single splash.
// On admin routes the prepaint splash is removed immediately and never
// shown; the public splash loops until the user taps (no auto-dismiss).
(function(){try{
  function isAdmin(){
    return /^\/admin(?:\/|$)/.test(location.pathname)||
      /^#\/?admin(?:[/?]|$)/.test(location.hash||'');
  }
  function paint(){
    document.documentElement.classList.toggle('koala-admin',isAdmin());
    if(!document.body)return;
    var existing=document.getElementById('koala-prepaint');
    if(isAdmin()){if(existing)existing.remove();return;}
    if(document.getElementById('koala-intro-v37'))return;
    if(existing){
      var iv0=setInterval(function(){
        if(isAdmin()||document.getElementById('koala-intro-v37')){
          clearInterval(iv0);existing.remove();
        }},50);
      setTimeout(function(){clearInterval(iv0);existing.remove();},3000);
    }
    /* single splash: never create a second prepaint; HTML prepaint is the only one */
  }
  document.documentElement.classList.toggle('koala-admin',isAdmin());
  if(document.body)paint();
  else new MutationObserver(function(m,o){
    if(document.body){o.disconnect();paint();}
  }).observe(document.documentElement,{childList:true});
  window.addEventListener('hashchange',paint);
}catch(e){}})();

(function(){try{
  var p=new URLSearchParams(location.search).get('lang');
  if(!p)return;
  var key=p.toLowerCase();
  // Vue-supported languages pass through; koala sections only have
  // zh/en/ja, others display in English without losing the preference.
  var vue={en:'en',ja:'ja',zh:'zh','zh-tw':'zh-TW','zh-cn':'zh',
           es:'es',fr:'fr',id:'id'};
  if(vue[key]){
    localStorage.setItem('language_preference',vue[key]);
    if(key==='en'||key==='ja'||key.indexOf('zh')===0){
      localStorage.setItem('koala-lang',
        key==='en'?'en':(key==='ja'?'ja':'zh'));
    }
  }
}catch(e){}})();
