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

  // Inside the Windows app there is no server to connect to: the app hands each hook event to this page,
  // the page keeps the sessions, and a tap on Allow or Deny goes back to the app.
  function inApp(onState, onLink) {
    const T = window.__TAURI__;
    const newId = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
    const state = new window.RelayCore.RelayState({ newId });
    const held = new Map(); // the app's id for a held request -> the approval shown for it
    let closed = false;
    let unlisten = null;

    state.on('change', () => !closed && onState(state.snapshot()));
    const pruning = setInterval(() => state.prune(), 15000);

    function onMessage(m) {
      if (closed || !m) return;
      if (m.type === 'voice') return void (window.RelayVoice && window.RelayVoice.onEvent(m));
      if (m.type === 'update') return void (window.RelayApp && window.RelayApp.onUpdate(m));
      if (m.type === 'agent' || m.type === 'agent_exit') return void (window.RelayChat && window.RelayChat.onAgent(m));
      if (m.type === 'release') {
        const id = held.get(m.hold);
        if (id) state.decide(id, 'terminal');
        return;
      }
      if (m.type !== 'hook' || !m.evt) return;
      const pending = state.apply(m.evt, { hold: !!m.hold });
      if (!m.hold) return;
      if (!pending) return void T.core.invoke('decide', { hold: m.hold, decision: 'terminal' });
      held.set(m.hold, pending.approvalId);
      pending.then((decision) => {
        held.delete(m.hold);
        T.core.invoke('decide', { hold: m.hold, decision: String(decision || 'terminal') }).catch(() => {});
      });
    }

    T.event
      .listen('relay', (e) => onMessage(e.payload))
      .then((off) => {
        unlisten = off;
        if (closed) return off();
        return T.core.invoke('ready');
      })
      .then(() => !closed && onLink('live', 'Live'))
      .catch(() => !closed && onLink('offline', 'Offline'));

    return {
      decide: (id, decision) => state.decide(id, decision),
      dismiss: (id) => state.dismiss(id),
      stop: () => {
        closed = true;
        clearInterval(pruning);
        state.releaseAll();
        if (unlisten) unlisten();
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
      const app = !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.event);
      const next = demo ? 'demo' : app ? 'app' : served ? 'served' : 'token:' + token;
      if (next === key) return;
      key = next;
      if (transport) transport.stop();
      transport = null;
      opts.onState({ serverTime: Date.now(), sessions: [] });

      if (demo) {
        opts.onLink('demo', 'Demo');
        transport = window.RelayDemo.start(opts.onState);
      } else if (app) {
        opts.onLink('connecting', 'Connecting');
        transport = inApp(opts.onState, opts.onLink);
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
      demo: (on) => {
        forceDemo = on !== false;
        choose();
      },
    };
  }

  window.RelayLink = { start, prop };
})();
