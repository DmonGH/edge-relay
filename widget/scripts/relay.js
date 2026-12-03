// Edge Relay touch UI. No framework: a small keyed renderer, a spring carousel, and a transport.
(function () {
  'use strict';

  const BRIDGE_PORT = 4517;
  const $ = (id) => document.getElementById(id);
  const root = $('relay');
  const stage = $('stage');
  const track = $('track');
  const dotsEl = $('dots');
  const sheet = $('sheet');
  const sheetCard = $('sheetCard');

  const STATUS = {
    waiting: 'Needs approval',
    attention: 'Your turn',
    working: 'Working',
    done: 'Finished',
    idle: 'Ready',
    ended: 'Closed',
  };
  const FEED_MARK = { prompt: '›', tool: '·', done: '✓', error: '!', ask: '?', allow: '✓', deny: '×', info: '–' };

  let sessions = [];
  let clockSkew = 0;
  let transport = null;
  let openId = null;
  const cards = new Map(); // id -> { el, refs, data }

  // ---------------------------------------------------------------- helpers
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function needsYou(s) {
    return s.status === 'waiting' || s.status === 'attention';
  }

  function elapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function ago(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    return `${Math.floor(s / 3600)}h ago`;
  }

  function glyph() {
    const wrap = el('div', 'glyph');
    wrap.setAttribute('aria-hidden', 'true');
    wrap.innerHTML =
      '<svg viewBox="0 0 100 100">' +
      '<circle class="g-ripple" cx="50" cy="50" r="42"/>' +
      '<circle class="g-ripple g-ripple2" cx="50" cy="50" r="42"/>' +
      '<circle class="g-track" cx="50" cy="50" r="42"/>' +
      '<circle class="g-arc g-arc1" cx="50" cy="50" r="42"/>' +
      '<circle class="g-arc g-arc2" cx="50" cy="50" r="30"/>' +
      '<circle class="g-core" cx="50" cy="50" r="10"/>' +
      '<path class="g-check" d="M33 52 L45 64 L68 38"/>' +
      '</svg>';
    return wrap;
  }

  // ------------------------------------------------------------------ cards
  function buildCard(s) {
    const card = el('article', 'card is-entering');
    card.dataset.id = s.id;

    const head = el('div', 'card-head');
    const titles = el('div', 'card-titles');
    const name = el('h2', 'card-name');
    const meta = el('div', 'card-meta');
    titles.append(name, meta);
    const close = el('button', 'icon-btn card-dismiss');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.dataset.act = 'dismiss';
    close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6 L18 18 M18 6 L6 18"/></svg>';
    head.append(glyph(), titles, close);

    const statusRow = el('div', 'card-status');
    const statusWord = el('span', 'status-word');
    const timer = el('span', 'status-time');
    statusRow.append(statusWord, timer);

    const now = el('div', 'card-now');
    const nowLabel = el('div', 'now-label');
    const nowText = el('div', 'now-text');
    now.append(nowLabel, nowText);

    const feed = el('ul', 'card-feed');

    const actions = el('div', 'card-actions');
    const deny = el('button', 'btn btn-deny', 'Deny');
    const term = el('button', 'btn btn-ghost', 'Ask in terminal');
    const allow = el('button', 'btn btn-allow', 'Allow');
    deny.type = term.type = allow.type = 'button';
    deny.dataset.act = 'deny';
    term.dataset.act = 'terminal';
    allow.dataset.act = 'allow';
    actions.append(deny, term, allow);

    card.append(head, statusRow, now, feed, actions);
    requestAnimationFrame(() => requestAnimationFrame(() => card.classList.remove('is-entering')));
    return { el: card, refs: { name, meta, statusWord, timer, now, nowLabel, nowText, feed, actions }, data: s, feedKey: '' };
  }

  function nowContent(s) {
    if (s.approval) {
      if (s.approval.inTerminal) {
        return { label: 'Waiting in the terminal', text: s.approval.detail || 'Answer the question in your terminal.', mono: s.approval.mono };
      }
      return { label: s.approval.verb || 'Wants permission', text: s.approval.detail || s.approval.tool, mono: s.approval.mono };
    }
    if (s.status === 'attention') return { label: 'Waiting for you', text: s.lastMessage || 'Claude is waiting for your next message.' };
    if (s.status === 'working') {
      if (s.currentTool) return { label: s.currentTool.label, text: s.currentTool.detail || 'Running', mono: true };
      return { label: 'Thinking', text: s.lastPrompt || '' };
    }
    if (s.status === 'done') return { label: 'Reply', text: s.lastMessage || 'Finished.' };
    if (s.status === 'ended') return { label: 'Session closed', text: s.lastMessage || '' };
    return { label: 'Ready', text: s.lastPrompt || 'Waiting for a prompt.' };
  }

  function updateCard(c, s) {
    c.data = s;
    const r = c.refs;
    const held = !!(s.approval && !s.approval.inTerminal);
    c.el.className = c.el.className
      .split(' ')
      .filter((k) => !k.startsWith('st-') && k !== 'has-actions' && k !== 'is-busy')
      .concat('st-' + s.status, held ? 'has-actions' : [], s.status === 'working' && s.currentTool ? 'is-busy' : [])
      .join(' ');

    setText(r.name, s.title || s.project);
    const bits = [];
    if (s.title && s.project) bits.push(s.project);
    if (s.model) bits.push(s.model);
    if (s.subagents > 0) bits.push(`${s.subagents} subagent${s.subagents > 1 ? 's' : ''}`);
    if (s.toolCount) bits.push(`${s.toolCount} step${s.toolCount > 1 ? 's' : ''}`);
    setText(r.meta, bits.join('  ·  '));
    setText(r.statusWord, STATUS[s.status] || s.status);

    const n = nowContent(s);
    setText(r.nowLabel, n.label);
    setText(r.nowText, n.text);
    r.now.classList.toggle('is-mono', !!n.mono);

    const key = s.feed.length ? s.feed[s.feed.length - 1].t + ':' + s.feed.length : '';
    if (key !== c.feedKey) {
      c.feedKey = key;
      r.feed.textContent = '';
      s.feed
        .slice(-7)
        .reverse()
        .forEach((f, i) => {
          const li = el('li', 'feed-item k-' + f.kind + (i === 0 ? ' is-new' : ''));
          li.append(el('span', 'feed-mark', FEED_MARK[f.kind] || '·'), el('span', 'feed-text', f.text));
          r.feed.append(li);
        });
    }
  }

  function tickTimers() {
    const t = Date.now() + clockSkew;
    for (const c of cards.values()) {
      const s = c.data;
      let text = '';
      if (s.status === 'working' || s.status === 'waiting' || s.status === 'attention') text = elapsed(t - s.statusSince);
      else if (s.status === 'done') text = ago(t - s.statusSince);
      setText(c.refs.timer, text);
    }
    const d = new Date();
    setText($('clock'), d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  }

  // ----------------------------------------------------------------- render
  function order(list) {
    return list
      .slice()
      .sort((a, b) => (needsYou(b) ? 1 : 0) - (needsYou(a) ? 1 : 0) || a.startedAt - b.startedAt);
  }

  let lastUrgent = new Set();

  function render() {
    const list = order(sessions);
    const seen = new Set();

    list.forEach((s, i) => {
      let c = cards.get(s.id);
      if (!c) {
        c = buildCard(s);
        cards.set(s.id, c);
        track.append(c.el);
      }
      c.el.style.setProperty('--i', i);
      c.index = i;
      updateCard(c, s);
      seen.add(s.id);
    });

    for (const [id, c] of cards) {
      if (seen.has(id)) continue;
      cards.delete(id);
      c.el.classList.add('is-leaving');
      setTimeout(() => c.el.remove(), 450);
      if (openId === id) closeSheet();
    }

    // Rail summary
    const urgent = list.filter(needsYou);
    const working = list.filter((s) => s.status === 'working');
    const done = list.filter((s) => s.status === 'done');
    let num = list.length;
    let label = list.length === 1 ? 'agent' : 'agents';
    let mood = 'calm';
    if (urgent.length) {
      num = urgent.length;
      label = urgent.length === 1 ? 'needs you' : 'need you';
      mood = 'alert';
    } else if (working.length) {
      num = working.length;
      label = 'working';
      mood = 'active';
    }
    const numEl = $('tallyNum');
    if (numEl.textContent !== String(num)) {
      numEl.textContent = String(num);
      numEl.classList.remove('is-ticking');
      void numEl.offsetWidth;
      numEl.classList.add('is-ticking');
    }
    setText($('tallyLabel'), label);
    root.dataset.mood = mood;

    const chips = $('chips');
    [
      ['alert', urgent, urgent.length === 1 ? 'needs you' : 'need you'],
      ['active', working, 'working'],
      ['done', done, 'finished'],
    ].forEach(([kind, group, text]) => {
      let b = chips.querySelector('.chip-' + kind);
      if (!group.length) {
        if (b) b.remove();
        return;
      }
      if (!b) {
        b = el('button', 'chip chip-' + kind);
        b.type = 'button';
        b.style.order = { alert: 0, active: 1, done: 2 }[kind];
        b.append(el('b'), el('span'));
        chips.append(b);
      }
      b.dataset.jump = group[0].id;
      setText(b.firstChild, String(group.length));
      setText(b.lastChild, text);
    });

    const live = root.dataset.link === 'live' || root.dataset.link === 'demo';
    $('empty').hidden = !(live && list.length === 0);

    carousel.layout(list.length);

    // Bring a newly urgent session into view.
    const nowUrgent = new Set(urgent.map((s) => s.id));
    for (const id of nowUrgent) {
      if (!lastUrgent.has(id)) {
        carousel.goTo(cards.get(id).index);
        break;
      }
    }
    lastUrgent = nowUrgent;

    if (openId) renderSheet();
    tickTimers();
  }

  // --------------------------------------------------------------- carousel
  const carousel = (function () {
    let x = 0;
    let target = 0;
    let v = 0;
    let step = 1;
    let max = 0;
    let count = 0;
    let raf = 0;
    let last = 0;
    let drag = null;
    let moved = false;

    function layout(n) {
      if (n != null) count = n;
      const cs = getComputedStyle(stage);
      const pad = parseFloat(cs.getPropertyValue('--pad')) || 24;
      const gap = parseFloat(cs.getPropertyValue('--gap')) || 20;
      const rect = stage.getBoundingClientRect();
      const ideal = parseFloat(cs.getPropertyValue('--card-ideal')) || 600;
      const cardW = Math.max(240, Math.min(ideal, rect.width - pad * 2));
      step = cardW + gap;
      stage.style.setProperty('--card-w', cardW + 'px');
      stage.style.setProperty('--step', step + 'px');
      const content = count * step - gap + pad * 2;
      max = Math.max(0, content - rect.width);
      target = Math.min(Math.max(target, 0), max);
      if (!drag) kick();
      drawDots();
    }

    function snap(pos) {
      const i = Math.round(pos / step);
      return Math.min(Math.max(i * step, 0), max);
    }

    function goTo(index) {
      target = Math.min(Math.max(index * step, 0), max);
      kick();
    }

    function frame(ts) {
      const dt = Math.min(0.032, (ts - last) / 1000 || 0.016);
      last = ts;
      // Critically damped spring toward the target.
      const k = 150;
      const c = 2 * Math.sqrt(k);
      v += ((target - x) * k - v * c) * dt;
      x += v * dt;
      if (Math.abs(target - x) < 0.3 && Math.abs(v) < 4) {
        x = target;
        v = 0;
        raf = 0;
      } else {
        raf = requestAnimationFrame(frame);
      }
      apply();
    }

    function kick() {
      if (raf) return;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }

    function apply() {
      track.style.transform = `translate3d(${-x}px,0,0)`;
      drawDots();
    }

    let dotKey = '';
    function drawDots() {
      const pages = max > 0 ? count : 0;
      const active = pages ? Math.min(pages - 1, Math.round(x / step)) : 0;
      const key = pages + ':' + active;
      if (key === dotKey) return;
      dotKey = key;
      dotsEl.textContent = '';
      for (let i = 0; i < pages; i++) dotsEl.append(el('i', i === active ? 'on' : ''));
    }

    stage.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, origin: x, lastX: e.clientX, lastT: e.timeStamp, vel: 0, active: false };
      moved = false;
    });

    stage.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.active) {
        if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
        drag.active = true;
        moved = true;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        try {
          stage.setPointerCapture(e.pointerId);
        } catch (_) {}
        root.classList.add('is-dragging');
      }
      let next = drag.origin - dx;
      // Rubber band past the ends.
      if (next < 0) next = next * 0.35;
      else if (next > max) next = max + (next - max) * 0.35;
      const dtm = Math.max(1, e.timeStamp - drag.lastT);
      drag.vel = 0.7 * drag.vel + 0.3 * (((drag.lastX - e.clientX) / dtm) * 1000);
      drag.lastX = e.clientX;
      drag.lastT = e.timeStamp;
      x = next;
      apply();
    });

    function release(e) {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      root.classList.remove('is-dragging');
      if (!d.active) return;
      v = d.vel;
      target = snap(x + d.vel * 0.22);
      kick();
    }
    stage.addEventListener('pointerup', release);
    stage.addEventListener('pointercancel', release);

    // A drag must not also count as a tap on whatever was under the finger.
    stage.addEventListener(
      'click',
      (e) => {
        if (moved) {
          e.stopPropagation();
          e.preventDefault();
          moved = false;
        }
      },
      true
    );

    let wheelTimer = 0;
    stage.addEventListener(
      'wheel',
      (e) => {
        if (!max) return;
        e.preventDefault();
        target = Math.min(Math.max(target + (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY), 0), max);
        kick();
        clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => {
          target = snap(target);
          kick();
        }, 140);
      },
      { passive: false }
    );

    window.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') goTo(Math.round(target / step) + 1);
      if (e.key === 'ArrowLeft') goTo(Math.round(target / step) - 1);
      if (e.key === 'Escape') closeSheet();
    });

    return { layout, goTo };
  })();

  // ------------------------------------------------------------------ sheet
  function renderSheet() {
    const s = sessions.find((q) => q.id === openId);
    if (!s) return closeSheet();
    const held = !!(s.approval && !s.approval.inTerminal);
    sheetCard.className = 'sheet-card st-' + s.status;
    sheetCard.textContent = '';

    const top = el('div', 'sheet-top');
    const titles = el('div', 'card-titles');
    titles.append(el('h2', 'card-name', s.title || s.project), el('div', 'card-meta', s.cwd));
    const status = el('div', 'card-status');
    status.append(el('span', 'status-word', STATUS[s.status] || s.status));
    const close = el('button', 'btn btn-ghost sheet-close', 'Close');
    close.type = 'button';
    close.dataset.close = '1';
    top.append(glyph(), titles, status, close);

    const body = el('div', 'sheet-body');
    const left = el('div', 'sheet-col');
    if (s.approval) {
      const box = el('div', 'sheet-block is-ask' + (s.approval.mono ? ' is-mono' : ''));
      box.append(el('div', 'now-label', held ? s.approval.verb || 'Wants permission' : 'Waiting in the terminal'), el('div', 'sheet-text', s.approval.detail || s.approval.tool));
      left.append(box);
    }
    if (s.lastPrompt) {
      const box = el('div', 'sheet-block');
      box.append(el('div', 'now-label', 'You asked'), el('div', 'sheet-text', s.lastPrompt));
      left.append(box);
    }
    if (s.lastMessage) {
      const box = el('div', 'sheet-block');
      box.append(el('div', 'now-label', 'Latest reply'), el('div', 'sheet-text', s.lastMessage));
      left.append(box);
    }
    if (held) {
      const actions = el('div', 'card-actions is-shown');
      [
        ['deny', 'btn btn-deny', 'Deny'],
        ['terminal', 'btn btn-ghost', 'Ask in terminal'],
        ['allow', 'btn btn-allow', 'Allow'],
      ].forEach(([act, cls, text]) => {
        const b = el('button', cls, text);
        b.type = 'button';
        b.dataset.act = act;
        b.dataset.id = s.id;
        actions.append(b);
      });
      left.append(actions);
    }

    const right = el('div', 'sheet-col');
    right.append(el('div', 'now-label', 'Activity'));
    const feed = el('ul', 'card-feed is-full');
    s.feed
      .slice()
      .reverse()
      .forEach((f) => {
        const li = el('li', 'feed-item k-' + f.kind);
        li.append(el('span', 'feed-mark', FEED_MARK[f.kind] || '·'), el('span', 'feed-text', f.text));
        feed.append(li);
      });
    right.append(feed);
    body.append(left, right);
    sheetCard.append(top, body);
  }

  function openSheet(id) {
    const c = cards.get(id);
    if (!c) return;
    openId = id;
    renderSheet();
    sheet.hidden = false;
    // Grow out of the card that was tapped.
    const from = c.el.getBoundingClientRect();
    const to = sheetCard.getBoundingClientRect();
    const sx = from.width / to.width;
    const sy = from.height / to.height;
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    sheetCard.style.transition = 'none';
    sheetCard.style.transform = `translate(${dx}px,${dy}px) scale(${sx},${sy})`;
    sheetCard.style.opacity = '0.4';
    void sheetCard.offsetWidth;
    sheetCard.style.transition = '';
    sheetCard.style.transform = '';
    sheetCard.style.opacity = '';
    sheet.classList.add('is-open');
  }

  function closeSheet() {
    if (!openId) return;
    openId = null;
    sheet.classList.remove('is-open');
    setTimeout(() => {
      if (!openId) sheet.hidden = true;
    }, 320);
  }

  // ---------------------------------------------------------------- actions
  function act(sessionId, action, button) {
    const s = sessions.find((q) => q.id === sessionId);
    if (!s || !transport) return;
    if (action === 'dismiss') return transport.dismiss(s.id);
    if (!s.approval) return;
    if (button) button.classList.add('is-sent');
    transport.decide(s.approval.id, action);
  }

  root.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act],[data-jump],[data-close],.card');
    if (!t) return;
    if (t.dataset.act) {
      const card = t.closest('.card');
      return act(t.dataset.id || (card && card.dataset.id), t.dataset.act, t);
    }
    if (t.dataset.jump) {
      const c = cards.get(t.dataset.jump);
      if (c) carousel.goTo(c.index);
      return;
    }
    if (t.dataset.close) return closeSheet();
    if (t.classList.contains('card')) openSheet(t.dataset.id);
  });

  // -------------------------------------------------------------- transport
  function setLink(state, text) {
    root.dataset.link = state;
    setText($('linkText'), text);
    $('offline').hidden = !(state === 'offline' || state === 'setup');
    if (state === 'setup') {
      setText($('offlineTitle'), 'Pair this screen');
      $('offlineText').innerHTML = 'Start the bridge with <code>npx edge-relay</code>, then enter the pairing code it prints in this widget’s settings in iCUE.';
    } else if (state === 'offline') {
      setText($('offlineTitle'), 'Bridge offline');
      $('offlineText').innerHTML = 'Start the bridge on this computer with <code>npx edge-relay</code>. This screen reconnects on its own.';
    }
  }

  function receive(snapshot) {
    clockSkew = (snapshot.serverTime || Date.now()) - Date.now();
    sessions = snapshot.sessions || [];
    render();
  }

  function liveTransport(base, token) {
    let es = null;
    let retry = 0;
    let closed = false;
    const q = token ? '?token=' + encodeURIComponent(token) : '';

    function post(path, body) {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      return fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body || {}) }).catch(() => {});
    }

    function connect() {
      if (closed) return;
      try {
        es = new EventSource(base + '/events' + q);
      } catch (_) {
        return fail();
      }
      es.addEventListener('open', () => setLink('live', 'Live'));
      es.addEventListener('state', (e) => {
        setLink('live', 'Live');
        try {
          receive(JSON.parse(e.data));
        } catch (_) {}
      });
      es.addEventListener('error', fail);
    }

    function fail() {
      if (closed) return;
      if (es) es.close();
      es = null;
      // Keep the last known cards on screen, and say the link is down.
      setLink('offline', 'Offline');
      clearTimeout(retry);
      retry = setTimeout(connect, 3000);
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

  function prop(name) {
    // iCUE may inject properties as globals or as locals of a wrapper function.
    try {
      if (Object.prototype.hasOwnProperty.call(window, name) && window[name] !== undefined) return window[name];
      return Function('return typeof ' + name + ' !== "undefined" ? ' + name + ' : undefined')();
    } catch (_) {
      return undefined;
    }
  }

  let activeKey = '';
  function start() {
    const params = new URLSearchParams(location.search);
    const served = /^https?:$/.test(location.protocol) && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    const token = String(prop('pairingCode') || params.get('code') || '').trim();
    const demo = prop('demoMode') === true || params.has('demo') || start.forceDemo;

    const key = demo ? 'demo' : served ? 'served' : 'token:' + token;
    if (key === activeKey) return;
    activeKey = key;
    if (transport) transport.stop();
    transport = null;
    sessions = [];
    render();

    if (demo) {
      setLink('demo', 'Demo');
      transport = window.RelayDemo.start(receive);
    } else if (served) {
      setLink('connecting', 'Connecting');
      transport = liveTransport('', '');
    } else if (token) {
      setLink('connecting', 'Connecting');
      transport = liveTransport('http://localhost:' + BRIDGE_PORT, token);
    } else {
      setLink('setup', 'Not paired');
    }
  }

  $('demoBtn').addEventListener('click', () => {
    start.forceDemo = true;
    start();
  });

  function applyTheme() {
    const map = { textColor: '--text', accentColor: '--accent', backgroundColor: '--bg' };
    for (const name in map) {
      const v = prop(name);
      if (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v)) root.style.setProperty(map[name], v);
    }
    const t = Number(prop('transparency'));
    if (Number.isFinite(t)) root.style.setProperty('--bg-alpha', String(Math.max(0, Math.min(100, t)) / 100));
  }

  function onIcue() {
    applyTheme();
    start();
  }

  // iCUE looks for this global.
  window.icueEvents = { onDataUpdated: onIcue, onICUEInitialized: onIcue };

  new ResizeObserver(() => carousel.layout()).observe(stage);
  setInterval(tickTimers, 1000);
  onIcue();
})();
