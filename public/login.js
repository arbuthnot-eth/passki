/*! Sign in with Passki — https://passki.xyz/developers
 *  <script src="https://passki.xyz/login.js"></script>
 *  const login = await Passki.signIn({ nonce });      // nonce: issued by YOUR server
 *  // send {message, signature} to your server → POST https://passki.xyz/api/auth/verify
 */
(function () {
  'use strict';
  var script = document.currentScript;
  var BASE = (script && script.getAttribute('data-passki-base')) || 'https://passki.xyz';
  var BASE_ORIGIN = new URL(BASE).origin;
  var RESULT_KEY = 'passki:login:result';

  function randomNonce() {
    var a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function signIn(opts) {
    opts = opts || {};
    var nonce = opts.nonce || randomNonce();
    return new Promise(function (resolve, reject) {
      var url = BASE + '/?passki_login=1&origin=' + encodeURIComponent(location.origin) + '&nonce=' + encodeURIComponent(nonce);
      var w = window.open(url, 'passki-login', 'width=420,height=640');
      if (!w) return reject(new Error('Popup blocked — call Passki.signIn() from a click'));
      var finished = false;
      function cleanup() { window.removeEventListener('message', onMessage); clearInterval(poll); }
      function onMessage(e) {
        if (e.origin !== BASE_ORIGIN || e.source !== w || !e.data || e.data.type !== 'passki:login') return;
        finished = true;
        cleanup();
        if (e.data.error) return reject(new Error(e.data.error));
        resolve({ message: e.data.message, signature: e.data.signature, name: e.data.name, address: e.data.address, nonce: nonce });
      }
      var poll = setInterval(function () { if (w.closed && !finished) { cleanup(); reject(new Error('closed')); } }, 500);
      window.addEventListener('message', onMessage);
    });
  }

  /** Same-tab sign-in for same-origin Passki pages (avoids nested popups on mobile). */
  function signInRedirect(opts) {
    opts = opts || {};
    var nonce = opts.nonce || randomNonce();
    var returnTo = opts.returnTo || location.href;
    var url = BASE + '/?passki_login=1&origin=' + encodeURIComponent(location.origin)
      + '&nonce=' + encodeURIComponent(nonce)
      + '&return_to=' + encodeURIComponent(returnTo);
    location.assign(url);
  }

  /** Read and clear a completed same-tab redirect login result, if any. */
  function consumeRedirectResult() {
    try {
      var raw = sessionStorage.getItem(RESULT_KEY);
      if (!raw) return null;
      sessionStorage.removeItem(RESULT_KEY);
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  /** Convenience check from the browser. Real apps verify on their server with the nonce they issued. */
  function verify(login) {
    return fetch(BASE + '/api/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: login.message, signature: login.signature, domain: location.host, nonce: login.nonce }),
    }).then(function (r) { return r.json(); });
  }

  // Declarative: <button data-passki-signin>Sign in with Passki</button>
  // listen for 'passki:signin' (detail = login) or 'passki:error' on the button.
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-passki-signin]') : null;
    if (!el) return;
    e.preventDefault();
    signIn({ nonce: el.getAttribute('data-nonce') || undefined }).then(
      function (login) { el.dispatchEvent(new CustomEvent('passki:signin', { bubbles: true, detail: login })); },
      function (err) { el.dispatchEvent(new CustomEvent('passki:error', { bubbles: true, detail: err.message })); }
    );
  });

  window.Passki = {
    signIn: signIn,
    signInRedirect: signInRedirect,
    consumeRedirectResult: consumeRedirectResult,
    verify: verify,
    version: '1',
  };
})();
