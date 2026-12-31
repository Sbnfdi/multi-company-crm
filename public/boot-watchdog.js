// Never-blank watchdog + preloader dismissal. External file (not inline)
// so the Content-Security-Policy can keep script-src 'self' with no
// unsafe-inline / hash to maintain. Loaded before the app bundle.
    // Never-blank watchdog: if the app bundle fails to load/run (stale cached
    // index pointing at a deleted chunk after a deploy, corrupt shell state),
    // the fallback above stays visible and offers recovery instead of a
    // blank cream page. One automatic cache-busting reload for asset errors.
    (function(){window.__fnPreStart=Date.now();var rb=document.getElementById('boot-reload');if(rb)rb.addEventListener('click',function(){location.reload()});var xb=document.getElementById('boot-reset');if(xb)xb.addEventListener('click',function(){try{Object.keys(localStorage).filter(function(k){return k.indexOf('fieldnote')===0&&k.indexOf('fieldnote-offline')!==0}).forEach(function(k){localStorage.removeItem(k)})}catch(e){}location.reload()});setTimeout(function(){var p=document.getElementById('fn-pre');if(p){p.classList.add('fn-done');setTimeout(function(){p.remove()},400)}},1200);var reloaded=false;try{reloaded=sessionStorage.getItem('fieldnote-boot-retry')==='1'}catch(e){}
    window.addEventListener('error',function(ev){var t=ev&&ev.target;if(t&&(t.tagName==='SCRIPT'||t.tagName==='LINK')&&!reloaded){try{sessionStorage.setItem('fieldnote-boot-retry','1')}catch(e){}location.replace(location.pathname+'?v='+Date.now())}},true);
    setTimeout(function(){var f=document.getElementById('boot-fallback');if(f){var m=document.getElementById('boot-msg'),a=document.getElementById('boot-actions');if(m)m.textContent='This is taking longer than usual. Your data is safe — reload to continue.';if(a)a.style.display='block'}},9000);})();
