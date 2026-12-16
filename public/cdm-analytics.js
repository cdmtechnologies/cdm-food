(function () {
  'use strict';
  var ENDPOINT = 'https://uopvnuzjktebdsavwgbn.supabase.co/functions/v1/analytics-ingest';
  var APP_ID = document.currentScript && document.currentScript.getAttribute('data-app') || '';
  if (!APP_ID) return;

  var SID_KEY = 'cdm-analytics-sid';
  var sid = sessionStorage.getItem(SID_KEY);
  if (!sid) { sid = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem(SID_KEY, sid); }

  var start = Date.now();
  function send(data, useBeacon) {
    var body = JSON.stringify(Object.assign({ app_id: APP_ID, session_id: sid, path: location.pathname, ua: navigator.userAgent }, data));
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' }));
    } else {
      fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
    }
  }

  send({ referrer: document.referrer || null });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      send({ duration: Math.round((Date.now() - start) / 1000) }, true);
    }
  });
})();
