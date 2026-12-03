// Connection to the bridge, shared by both screens. Picks demo data, the bridge that served the page,
// or a paired bridge on localhost, and reconnects on its own.
(function () {
  'use strict';
  const BRIDGE_PORT = 4517;

  // iCUE may inject widget properties as globals or as locals of a wrapper function.
  function prop(name) {
    try {
      if (Object.prototype.hasOwnProperty.call(window, name) && window[name] !== undefined) return window[name];
      return Function('return typeof ' + name + ' !== "undefined" ? ' + name + ' : undefined')();
    } catch (_) {
      return undefined;
    }
  }

  function live(base, token, onState, onLink) {
    let es = null;
    let retry = 0;
    let closed = false;
    const q = token ? '?token=' + encodeURIComponent(token) : '';

    function post(path, body) {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      return fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body || {}) }).catch(() => {});
    }

    function fail() {
      if (closed) return;
      if (es) es.close();
      es = null;
      onLink('offline', 'Offline');
      clearTimeout(retry);
      retry = setTimeout(connect, 3000);
    }

    function connect() {
      if (closed) return;
      try {
        es = new EventSource(base + '/events' + q);
      } catch (_) {
        return fail();
      }
      es.addEventListener('state', (e) => {
        onLink('live', 'Live');
        try {
          onState(JSON.parse(e.data));
        } catch (_) {}
      });
      es.addEventListener('error', fail);
    }

    connect();
    return {
      decide: (id, decision) => post('/api/approvals/' + id, { decision }),
      dismiss: (id) => post('/api/sessions/' + id + '/dismiss'),
      stop: () => {
        closed = true;
        clearTimeout(retry);
        if (es) es.close();
      },
    };
  }

  /**
   * start({ onState, onLink, onProps }) -> { decide, dismiss, demo() }
   * onLink(state, label): connecting | live | demo | offline | setup
   */
  function start(opts) {
    let transport = null;
    let key = '';
    let forceDemo = false;

    function choose() {
      const params = new URLSearchParams(location.search);
      const served = /^https?:$/.test(location.protocol) && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
      const token = String(prop('pairingCode') || params.get('code') || '').trim();
      const demo = forceDemo || prop('demoMode') === true || params.has('demo');
      const next = demo ? 'demo' : served ? 'served' : 'token:' + token;
      if (next === key) return;
      key = next;
      if (transport) transport.stop();
      transport = null;
      opts.onState({ serverTime: Date.now(), sessions: [] });

      if (demo) {
        opts.onLink('demo', 'Demo');
        transport = window.RelayDemo.start(opts.onState);
      } else if (served) {
        opts.onLink('connecting', 'Connecting');
        transport = live('', '', opts.onState, opts.onLink);
      } else if (token) {
        opts.onLink('connecting', 'Connecting');
        transport = live('http://localhost:' + BRIDGE_PORT, token, opts.onState, opts.onLink);
      } else {
        opts.onLink('setup', 'Not paired');
      }
    }

    function onIcue() {
      if (opts.onProps) opts.onProps();
      choose();
    }
    window.icueEvents = { onDataUpdated: onIcue, onICUEInitialized: onIcue };
    onIcue();

    return {
      decide: (id, decision) => transport && transport.decide(id, decision),
      dismiss: (id) => transport && transport.dismiss(id),
      demo: () => {
        forceDemo = true;
        choose();
      },
    };
  }

  window.RelayLink = { start, prop };
})();
