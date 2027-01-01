/** Embeddable browser helper for verified-human retention. Served at GET /shows.js. */
export function renderShowsEmbedJs(): string {
  return `/*! Passki verified-human retention — https://passki.xyz/shows
 *  <script src="https://passki.xyz/shows.js"><\\/script>
 *  PasskiShows.leaderboard().then(...)
 *  PasskiShows.attest({ seriesId, episodeId, watchPercent })  // signs in with a passkey
 */
(function () {
  'use strict';
  var script = document.currentScript;
  var BASE = (script && script.getAttribute('data-passki-base')) || (typeof location !== 'undefined' ? location.origin : 'https://passki.xyz');

  function api(path, init) {
    return fetch(BASE + path, init).then(function (r) { return r.json().then(function (j) { j._status = r.status; return j; }); });
  }

  function nonce() {
    return api('/api/shows/nonce').then(function (j) {
      if (!j || !j.nonce) throw new Error('Could not get a sign-in nonce');
      return j.nonce;
    });
  }

  function signIn() {
    if (!window.Passki || typeof window.Passki.signIn !== 'function') {
      return Promise.reject(new Error('Load https://passki.xyz/login.js first'));
    }
    return nonce().then(function (n) {
      return window.Passki.signIn({ nonce: n }).then(function (login) {
        login.nonce = n;
        login.domain = location.host;
        return login;
      });
    });
  }

  function leaderboard() { return api('/api/shows/leaderboard'); }
  function series(id) { return api('/api/shows/' + encodeURIComponent(id)); }
  function stats(id) { return api('/api/shows/' + encodeURIComponent(id) + '/stats'); }

  function attest(opts) {
    opts = opts || {};
    return signIn().then(function (login) {
      return api('/api/shows/' + encodeURIComponent(opts.seriesId) + '/views', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ episodeId: opts.episodeId, watchPercent: opts.watchPercent, login: login }),
      });
    });
  }

  window.PasskiShows = {
    leaderboard: leaderboard,
    series: series,
    stats: stats,
    attest: attest,
    signIn: signIn,
    version: '1',
  };
})();
`;
}
