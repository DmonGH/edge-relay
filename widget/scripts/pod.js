// Shows one Harness Pro screen (compiled to WebAssembly) per session, side by side across the strip.
// Each screen is its own copy of the module, fed one session, so it stays in that session's room.
// Allow / Deny sit on the face of the session that asks.
(function () {
  'use strict';

  const SIZE = 720;
  const ACTIVITY_MS = 2500; // the shortest time one line of activity stays on a face
  const SEND_MS = 2700; // the sending scene plays once: 40 poses of 66 ms
  const BLEND_MS = 50; // cross-fade between the screen's own drawn frames, so motion lands on every display frame
  const $ = (id) => document.getElementById(id);
  const root = $('pod');
  const track = $('track');
  const dots = $('dots');
  const enc = new TextEncoder();
  const now = () => Math.floor(performance.now()) >>> 0;

  let module = null;
  let link = null;
  let latest = { serverTime: Date.now(), sessions: [] };
  let linkState = 'connecting';
  let smooth = false;
  const tiles = new Map(); // session id -> tile
  let order = []; // session ids, left to right
  // In the Windows app the first face is home: a resting character with "Tap to talk to Claude".
  const HOME = '~home';
  const HOME_SESSION = { id: HOME, title: 'Claude', project: 'Claude', machine: '', status: 'idle', startedAt: 0 };
  const homeOn = () => !!window.RelayChat;
  let openId = null; // the session whose conversation is open beside its face

  // ------------------------------------------------------------------ wasm
  function bytesFromBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function setArg(wasm, i, text) {
    const cap = wasm.pw_arg_bytes() - 1;
    let bytes = enc.encode(String(text == null ? '' : text));
    if (bytes.length > cap) {
      let end = cap;
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; // never cut inside a character
      bytes = bytes.subarray(0, end);
    }
    const mem = new Uint8Array(wasm.memory.buffer);
    const at = wasm.pw_arg(i);
    mem.set(bytes, at);
    mem[at + bytes.length] = 0;
  }

  function args(wasm) {
    for (let i = 1; i < arguments.length; i++) setArg(wasm, i - 1, arguments[i]);
  }

  // Every screen holds a single agent, so one short id serves them all.
  const POD_ID = 'session';

  // ----------------------------------------------------------------- tiles
  function makeCanvas() {
    const c = document.createElement('canvas');
    c.width = c.height = SIZE;
    return c;
  }

  function addTile(s) {
    const el = document.createElement('section');
    el.className = 'tile is-out';
    el.innerHTML =
      '<div class="tile-face"><canvas width="720" height="720"></canvas>' +
      '<div class="ask" hidden>' +
      '<button type="button" class="ask-btn ask-allow" data-act="allow">Allow</button>' +
      '<button type="button" class="ask-btn ask-deny" data-act="deny">Deny</button>' +
      '<button type="button" class="ask-btn ask-later" data-act="terminal">Ask in terminal</button>' +
      '</div>' +
      '<div class="next" hidden></div>' +
      '<div class="card"><canvas class="card-face" width="320" height="320"></canvas><div class="card-body">' +
      '<div class="card-top"><b class="card-name"></b><span class="card-state"></span></div>' +
      '<div class="card-asked"></div><div class="card-line"></div>' +
      '<div class="card-ask"><button type="button" class="ask-btn ask-allow" data-act="allow">Allow</button>' +
      '<button type="button" class="ask-btn ask-deny" data-act="deny">Deny</button></div></div></div>' +
      '<div class="reader" hidden><div class="reader-head"><div><div class="reader-name"></div><div class="reader-state"></div></div>' +
      '<button type="button" class="reader-close" aria-label="Close">Close</button></div><div class="reader-body"></div></div></div>';
    const canvas = el.querySelector('canvas');
    const tile = {
      id: s.id,
      el,
      canvas,
      ctx: canvas.getContext('2d'),
      ask: el.querySelector('.ask'),
      reader: el.querySelector('.reader'),
      readerKey: '',
      wasm: null,
      image: null,
      cur: null,
      prev: null,
      blendAt: -1,
      lastAt: 0,
      drawn: false,
      bg: '',
      name: null,
      approval: '',
      pointer: null,
      seen: { status: 'new', prompt: '', activity: '', question: '', recap: '' },
      leaving: false,
    };
    canvas.setAttribute('aria-label', s.title || s.project || 'Session');
    if (s.id === HOME) {
      el.classList.add('is-home');
      // Home sleeps on a canvas of its own, drawn on every display frame (see sleep.js).
      tile.sleepCanvas = document.createElement('canvas');
      tile.sleepCanvas.className = 'sleep';
      tile.sleepCanvas.width = tile.sleepCanvas.height = SIZE * 2;
      canvas.after(tile.sleepCanvas);
      window.RelayChat.decorateHome(el.querySelector('.tile-face'));
    }
    tile.next = el.querySelector('.next');
    tile.next.addEventListener('click', (e) => {
      const b = e.target.closest('.next-chip');
      if (!b || b.classList.contains('is-sent')) return;
      tile.next.querySelectorAll('.next-chip').forEach((x) => x.classList.add(x === b ? 'is-sent' : 'is-gone'));
      window.RelayChat.send(b.textContent);
    });
    tile.ask.addEventListener('click', (e) => onDecide(tile, e));
    tile.card = el.querySelector('.card');
    if (s.id === HOME) tile.card.remove(); // home is never a card
    else el.appendChild(tile.card); // beside the face, not on it: the card is shown when the face is not
    tile.mini = tile.card.querySelector('.card-face').getContext('2d');
    tile.card.querySelector('.card-ask').addEventListener('click', (e) => onDecide(tile, e));
    tile.reader.querySelector('.reader-close').addEventListener('click', () => closeReader(tile));
    dragScroll(tile.reader.querySelector('.reader-body'));
    bindTouch(tile);
    tiles.set(s.id, tile);
    track.appendChild(el);
    void el.offsetWidth;
    el.classList.remove('is-out');

    WebAssembly.instantiate(module, {}).then((instance) => {
      if (tile.leaving) return;
      const wasm = instance.exports;
      wasm.pw_init((Math.random() * 0xffffffff) >>> 0 || 1);
      wasm.pw_link(1);
      tile.image = tile.ctx.createImageData(SIZE, SIZE);
      tile.cur = makeCanvas();
      tile.prev = makeCanvas();
      tile.wasm = wasm;
      if (tile.sleepCanvas) rig(tile);
      feed();
    });
    return tile;
  }

  /** The hand-moved character for a face (see sleep.js). Home always has one; a session gets one the first time it is talked to. */
  function rig(tile) {
    if (tile.sleeper || !tile.wasm || !window.RelaySleep) return;
    if (!tile.sleepCanvas) {
      tile.sleepCanvas = document.createElement('canvas');
      tile.sleepCanvas.className = 'sleep';
      tile.sleepCanvas.width = tile.sleepCanvas.height = SIZE * 2;
      tile.canvas.after(tile.sleepCanvas);
    }
    tile.sleeper = window.RelaySleep.make(tile.wasm);
    if (!tile.sleeper) return;
    const g = tile.sleepCanvas.getContext('2d');
    g.scale(2, 2);
    tile.sleepCtx = g;
  }

  function removeTile(tile) {
    tile.leaving = true;
    tile.wasm = null; // the copy is released with the tile
    tiles.delete(tile.id);
    tile.el.classList.add('is-out');
    setTimeout(() => tile.el.remove(), 650);
  }

  function pop(tile) {
    tile.el.classList.remove('is-pop');
    void tile.el.offsetWidth;
    tile.el.classList.add('is-pop');
  }

  // ---------------------------------------------------------------- layout
  let fit = 1;
  let compact = false; // more sessions than faces fit: they become small cards beside home
  function layout() {
    const w = root.clientWidth;
    const h = root.clientHeight;
    const face = Math.min(w, h) || 1;
    fit = Math.max(1, Math.floor(w / face));
    const home = tiles.has(HOME) ? 1 : 0;
    const n = order.length - home;
    compact = fit >= 2 && order.length > fit;
    root.classList.toggle('is-compact', compact);
    if (compact) {
      // Up to three cards in one column, then two columns, then three: as many as are easy to read at once.
      const room = w - home * face;
      const cols = Math.max(1, Math.min(n <= 3 ? 1 : n <= 8 ? 2 : 3, Math.floor(room / 420)));
      const rows = Math.ceil(n / cols);
      track.style.setProperty('--cols', cols);
      track.style.setProperty('--rows', rows);
      track.style.setProperty('--vis', Math.min(4, Math.max(rows, 3))); // rows on screen at once; more scroll
      track.scrollLeft = 0;
    }
    const shown = Math.max(1, Math.min(order.length, fit));
    track.style.setProperty('--col', w / shown + 'px');
    showDots();
  }

  function showDots() {
    const pages = order.length > fit && !compact;
    dots.hidden = !pages;
    if (!pages) return;
    if (dots.children.length !== order.length) {
      dots.textContent = '';
      for (let i = 0; i < order.length; i++) {
        const d = document.createElement('i');
        d.className = 'dot';
        dots.appendChild(d);
      }
    }
    const col = track.clientWidth / fit;
    const first = Math.round(track.scrollLeft / col);
    order.forEach((id, i) => {
      const t = tiles.get(id);
      dots.children[i].className = 'dot' + (i >= first && i < first + fit ? ' is-on' : '') + (t && t.approval ? ' is-ask' : '');
    });
  }

  function reveal(tile) {
    if (compact) return void tile.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const col = track.clientWidth / fit;
    const i = order.indexOf(tile.id);
    const first = Math.round(track.scrollLeft / col);
    if (i < 0 || (i >= first && i < first + fit)) return;
    const to = i < first ? i : i - fit + 1;
    track.scrollTo({ left: to * col, behavior: 'smooth' });
  }

  /** Open mode: one face stays, the others fold away, and the conversation takes the rest of the strip. */
  function applyOpen() {
    const target = openId === null ? null : tiles.has(openId) ? openId : HOME;
    root.classList.toggle('is-open', target !== null);
    roomBg = '';
    for (const tile of tiles.values()) tile.el.classList.toggle('is-open', tile.id === target);
    if (target !== null) track.scrollLeft = 0;
  }

  function setOpen(id) {
    if (id === openId) return;
    openId = id;
    applyOpen();
    feed();
  }

  track.addEventListener('scroll', showDots, { passive: true });
  window.addEventListener('resize', layout);

  // --------------------------------------------------------------- feeding
  function activityText(s) {
    if (!s.currentTool) return '';
    const t = s.currentTool;
    const verbs = { Bash: 'Running', PowerShell: 'Running', Edit: 'Editing', Write: 'Writing', Read: 'Reading', Search: 'Searching for', Fetch: 'Fetching', 'Web search': 'Searching the web for', Subagent: 'Subagent:' };
    const verb = verbs[t.label] || 'Using ' + t.label;
    return t.detail ? `${verb} ${t.detail}` : verb;
  }

  function questionText(s) {
    if (s.approval) {
      const a = s.approval;
      if (a.verb && a.detail) return `${a.verb.replace(/^Wants to /, 'Can I ')} ${a.detail}?`;
      return a.detail || 'Can I go ahead?';
    }
    return 'Waiting for your next message';
  }

  // The face draws plain text, so take the Markdown marks out of what Claude wrote.
  function plain(text, keepLines) {
    let t = String(text || '')
      .replace(/```[^\n]*\n?/g, '')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*]\s+/gm, '• ')
      .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1');
    if (!keepLines) t = t.replace(/\s*\n+\s*/g, ' ');
    return t.trim();
  }

  const isBusy = (status) => status === 'working' || status === 'waiting' || status === 'attention';

  function feedTile(tile, s) {
    const wasm = tile.wasm;
    const t = now();
    const prev = tile.seen;

    const name = labelOf(s) + '\u0001' + (s.machine || '');
    if (name !== tile.name) {
      tile.name = name;
      wasm.pw_roster_begin();
      args(wasm, POD_ID, labelOf(s), s.machine || 'This computer', 'Claude Code');
      wasm.pw_roster_row();
      args(wasm, '', '', '', 'Claude Code');
      wasm.pw_roster_end();
      args(wasm, POD_ID);
      wasm.pw_follow(t);
    }

    const first = prev.status === 'new';
    const turn = isBusy(s.status) && (!isBusy(prev.status) || s.lastPrompt !== prev.prompt);
    // A new message on its way: the character posts it (its sending scene) before it gets to work.
    if (turn && !first && !tile.approval && !s.approval && prev.sent !== s.lastPrompt) {
      prev.sent = s.lastPrompt;
      args(wasm, POD_ID);
      wasm.pw_follow(t);
      wasm.pw_talk(2, t);
      tile.sendUntil = t + SEND_MS;
    }
    if (tile.sendUntil) return;
    // A new turn: a new prompt, or work starting from rest.
    if (turn) {
      args(wasm, POD_ID, 'started', '');
      wasm.pw_turn(0, t);
      prev.activity = '';
    }

    const asking = !!s.approval || s.status === 'attention';
    const q = asking ? questionText(s) : '';
    if (q !== prev.question) {
      if (prev.question) {
        args(wasm, POD_ID);
        wasm.pw_question_close();
      }
      if (q) {
        args(wasm, POD_ID, q);
        wasm.pw_question();
        args(wasm, POD_ID);
        wasm.pw_follow(t);
      }
    }

    if (s.status === 'working') {
      // Beside its own open conversation the face does not repeat what was asked: it says what is being done.
      const side = besideOf(tile);
      const idle = side ? side.doing || 'Thinking it through' : s.lastPrompt ? 'Thinking about: ' + s.lastPrompt : '';
      const text = activityText(s) || (prev.activity ? '' : idle);
      // The line over the character changes at a reading pace, however fast the tools go by.
      if (text && text !== prev.activity && t - (prev.activityAt || 0) >= ACTIVITY_MS) {
        prev.activityAt = t;
        const elapsed = Math.max(0, Math.round((latest.serverTime - s.statusSince) / 1000));
        args(wasm, POD_ID, 'activity', text);
        wasm.pw_turn(elapsed, t);
        prev.activity = text;
      }
    }

    if (s.status === 'done') {
      const recap = plain(s.lastMessage) || 'Finished.';
      if (recap !== prev.recap || prev.status !== 'done') {
        if (prev.status !== 'done') {
          args(wasm, POD_ID, 'done', '');
          wasm.pw_turn(0, t);
        }
        args(wasm, POD_ID, recap);
        wasm.pw_recap(first ? 1 : 0);
        prev.recap = recap;
      }
    }

    if (!first && prev.status !== s.status && (s.status === 'done' || asking)) pop(tile);
    prev.status = s.status;
    prev.prompt = s.lastPrompt;
    prev.question = q;
  }

  // Two sessions in one project would carry the same name: the later ones get a number.
  const labels = new Map();
  const labelOf = (s) => labels.get(s.id) || s.title || s.project || 'Session';
  function nameAll(list) {
    labels.clear();
    const seen = new Map();
    const byAge = list.filter((s) => s.id !== HOME).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    const count = new Map();
    for (const s of byAge) {
      const base = s.title || s.project || 'Session';
      count.set(base, (count.get(base) || 0) + 1);
    }
    for (const s of byAge) {
      const base = s.title || s.project || 'Session';
      const k = (seen.get(base) || 0) + 1;
      seen.set(base, k);
      labels.set(s.id, count.get(base) > 1 ? base + ' ' + k : base);
    }
  }

  function ago(ms) {
    const m = Math.floor(Math.max(0, ms) / 60000);
    return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.floor(m / 60) + 'h' : Math.floor(m / 1440) + 'd';
  }

  /** The small card a session becomes when there are more of them than faces fit. */
  function showCard(tile, s) {
    if (tile.id === HOME) return;
    const asking = !!(s.approval && !s.approval.inTerminal);
    const state = asking ? 'Asking' : STATUS[s.status] || '';
    const line = s.approval ? questionText(s) : s.status === 'working' ? activityText(s) || 'Thinking it through' : plain(s.lastMessage) || (s.status === 'done' ? 'Finished.' : 'Nothing yet');
    const key = [labelOf(s), s.status, asking, s.lastPrompt, line, ago(latest.serverTime - (s.statusSince || latest.serverTime))].join('\u0001');
    tile.mood = asking ? 'ask' : s.status === 'working' ? 'work' : s.status === 'idle' ? 'rest' : 'still';
    if (key === tile.cardKey) return;
    tile.cardKey = key;
    const c = tile.card;
    c.dataset.state = asking ? 'asking' : s.status;
    c.querySelector('.card-name').textContent = labelOf(s);
    c.querySelector('.card-state').textContent = state + (s.statusSince ? ' \u00b7 ' + ago(latest.serverTime - s.statusSince) : '');
    c.querySelector('.card-asked').textContent = s.lastPrompt ? plain(s.lastPrompt) : '';
    c.querySelector('.card-line').textContent = line.length > 260 ? line.slice(0, 258) + '\u2026' : line;
    c.querySelectorAll('.is-sent').forEach((b) => b.classList.remove('is-sent'));
  }

  const besideOf = (tile) => (window.RelayChat && tile.id === openId ? window.RelayChat.beside(tile.id) : null);

  /** A finished turn beside its open conversation: the answer is already there to read, so the face offers what to say next. */
  function showNext(tile, s) {
    const side = s.status === 'done' && !s.approval ? besideOf(tile) : null;
    tile.resting = !!side; // the character alone, at ease, with room above it
    tile.el.classList.toggle('is-resting', tile.resting);
    const list = side ? side.next : [];
    const key = list.join('\u0001');
    if (key === tile.nextKey) return;
    tile.nextKey = key;
    tile.next.hidden = !list.length;
    tile.next.textContent = '';
    if (!list.length) return;
    const head = document.createElement('div');
    head.className = 'next-head';
    head.textContent = 'Say next';
    tile.next.append(head);
    list.forEach((text, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'next-chip';
      b.style.animationDelay = i * 70 + 'ms';
      b.textContent = text;
      tile.next.append(b);
    });
  }

  function showAsk(tile, s) {
    const id = s.approval && !s.approval.inTerminal ? s.approval.id : '';
    if (id === tile.approval) return;
    const had = tile.approval;
    tile.approval = id;
    tile.ask.querySelectorAll('.is-sent').forEach((b) => b.classList.remove('is-sent'));
    tile.ask.hidden = true;
    if (!id) return;
    closeReader(tile);
    void tile.ask.offsetWidth; // restart the entrance
    tile.ask.hidden = false;
    if (!had) reveal(tile);
  }

  function onDecide(tile, e) {
    const b = e.target.closest('[data-act]');
    if (!b || !tile.approval || !link) return;
    b.classList.add('is-sent');
    link.decide(tile.approval, b.dataset.act);
  }

  function feed() {
    if (!module) return;
    const list = latest.sessions.filter((s) => s.status !== 'ended');
    if (homeOn()) list.unshift(HOME_SESSION);
    const ids = new Set(list.map((s) => s.id));
    nameAll(list);

    for (const tile of [...tiles.values()]) if (!ids.has(tile.id)) removeTile(tile);
    // Keep the order steady: a session takes the next place on the right and stays there.
    order = order.filter((id) => ids.has(id));
    const fresh = list.filter((s) => !tiles.has(s.id)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
    for (const s of fresh) {
      addTile(s);
      order.push(s.id);
    }
    layout();
    root.classList.toggle('is-solo', order.length === 1);
    root.classList.toggle('has-home', tiles.has(HOME));

    for (const s of list) {
      const tile = tiles.get(s.id);
      if (!tile) continue;
      if (tile.wasm) feedTile(tile, s);
      showAsk(tile, s);
      showNext(tile, s);
      showCard(tile, s);
      if (!tile.reader.hidden) fillReader(tile);
      tile.el.classList.toggle('is-own', !!(window.RelayChat && window.RelayChat.isOwn(s.id)));
    }
    applyOpen();
    if (window.RelayChat) window.RelayChat.refresh();
    showDots();
    showNote();
  }

  // ------------------------------------------------------------------ link
  // With no session there is nothing to draw, so say what is going on and what to do.
  const NOTES = {
    connecting: ['Connecting', 'Looking for the bridge on this computer.', false],
    setup: ['Pair this screen', 'Start the bridge with <code>npm start</code>, then type the pairing code it prints into this widget’s settings in iCUE. Dashes and capitals do not matter.', true],
    offline: ['Bridge offline', 'Start it with <code>npm start</code> in the edge-relay folder. If this is the iCUE widget, also check the pairing code in its settings. This screen reconnects on its own.', true],
    live: ['Connected. No sessions yet', 'Start Claude Code in any project and send it a message. It appears here with its first message. If nothing shows up, run <code>npm run hooks:install</code> once, then start a new Claude Code session.', true],
  };

  // In the Windows app the bridge is built in, so the notes talk about the app instead.
  function appNote() {
    const st = window.RelayApp && window.RelayApp.status;
    if (!st) return null;
    if (st.bridgeError) return ['Edge Relay cannot listen', st.bridgeError, 'Quit', 'quit'];
    if (linkState !== 'live') return null;
    if (!st.claudeFound) return ['Claude Code was not found', 'Edge Relay runs Claude Code for you, so it has to be installed on this computer. Install it, run claude once in a terminal to sign in, then open Edge Relay again.', 'Quit', 'quit'];
    if (!st.hooksInstalled) {
      const why = st.notice ? st.notice : 'One tap adds Edge Relay to Claude Code\u2019s settings, so every session reports here. A copy of the settings file is kept first.';
      return ['Connect Claude Code', why, 'Connect Claude Code', 'connect'];
    }
    return null; // the home face is the screen
  }

  function showNote() {
    const count = latest.sessions.filter((s) => s.status !== 'ended').length;
    const fromApp = appNote();
    const web = homeOn() ? (linkState === 'live' || linkState === 'demo' ? null : NOTES[linkState]) : NOTES[linkState];
    const note = count ? null : fromApp || (web && [web[0], web[1], web[2] ? 'Preview with demo data' : '', 'demo', true]);
    root.classList.toggle('is-empty', !!note);
    $('hint').hidden = !note;
    $('pill').hidden = !(count && linkState === 'offline');
    const key = note ? note.join('\u0001') : '';
    if (!note || showNote.last === key) return;
    showNote.last = key;
    $('hintTitle').textContent = note[0];
    if (note[4]) $('hintText').innerHTML = note[1]; // our own fixed text, with <code> in it
    else $('hintText').textContent = note[1];
    $('demoBtn').hidden = !note[2];
    $('demoBtn').textContent = note[2];
    $('demoBtn').dataset.act = note[3];
  }

  function onLink(state) {
    linkState = state;
    root.dataset.link = state;
    showNote.last = '';
    feed();
  }

  function onState(snapshot) {
    latest = snapshot;
    feed();
  }

  function onProps() {
    const v = window.RelayLink.prop('smoothMotion');
    // Off unless asked for: fading one pose into the next shows both at once, which reads as a blur of
    // doubled eyes and props on drawings this bold. The poses are shown as they were drawn.
    smooth = v === true && !new URLSearchParams(location.search).has('crisp');
  }

  // ----------------------------------------------------------------- touch
  // A tap on a session opens its last reply in full. A drag sideways moves between sessions: a finger does
  // that through the browser's own panning, a mouse through the handler below. The face itself takes no
  // touches: on the device a tap talks to the agent by voice, and there is no microphone behind this screen.
  const SLOP = 12;

  function settle() {
    const col = track.clientWidth / fit;
    track.scrollTo({ left: Math.round(track.scrollLeft / col) * col, behavior: 'smooth' });
  }

  function bindTouch(tile) {
    const c = tile.el; // the whole column, so the space beside the face drags too
    const end = () => {
      tile.pointer = null;
      track.classList.remove('is-dragging');
    };
    c.addEventListener('pointerdown', (e) => {
      if (e.button || tile.pointer || e.target.closest('.ask, .card-ask, .next, .reader, .home-ui')) return;
      tile.pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, mode: 'tap', scroll: track.scrollLeft, mouse: e.pointerType === 'mouse' };
      if (tile.pointer.mouse) {
        try {
          c.setPointerCapture(e.pointerId);
        } catch (_) {}
      }
    });
    c.addEventListener('pointermove', (e) => {
      const p = tile.pointer;
      if (!p || e.pointerId !== p.id) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      if (p.mode === 'tap' && (Math.abs(dx) > SLOP || Math.abs(dy) > SLOP)) {
        p.mode = p.mouse && order.length > fit && Math.abs(dx) > Math.abs(dy) ? 'row' : 'none';
        if (p.mode === 'row') track.classList.add('is-dragging');
      }
      if (p.mode === 'row') track.scrollLeft = p.scroll - dx;
    });
    // Home: a swipe to the left opens the conversation. A finger's swipe is reported as a touch even when
    // the browser takes the gesture for panning, so both kinds of event are watched.
    const swiped = (dx, dy) => tile.id === HOME && window.RelayChat && openId === null && order.length <= fit && dx < -70 && Math.abs(dx) > Math.abs(dy) * 1.5;
    let finger = null;
    c.addEventListener('touchstart', (e) => {
      const f = e.changedTouches[0];
      finger = e.target.closest('.ask, .card-ask, .next, .reader, .home-ui') ? null : { id: f.identifier, x: f.clientX, y: f.clientY };
    }, { passive: true });
    c.addEventListener('touchend', (e) => {
      const f = [...e.changedTouches].find((x) => finger && x.identifier === finger.id);
      if (f && swiped(f.clientX - finger.x, f.clientY - finger.y)) window.RelayChat.openChat();
      finger = null;
    }, { passive: true });
    c.addEventListener('pointerup', (e) => {
      const p = tile.pointer;
      if (!p || e.pointerId !== p.id) return;
      end();
      if (p.mode !== 'tap' && swiped(e.clientX - p.x, e.clientY - p.y)) return void window.RelayChat.openChat();
      if (p.mode === 'row') settle();
      else if (p.mode === 'tap') openReader(tile);
    });
    c.addEventListener('pointercancel', (e) => {
      if (tile.pointer && e.pointerId === tile.pointer.id) end();
    });
  }

  // ---------------------------------------------------------------- reader
  const STATUS = { working: 'Working', waiting: 'Asking', attention: 'Waiting for you', done: 'Done', idle: 'Idle' };

  // A finger scrolls the reply by itself. A mouse (or a touch screen that reports as one) drags it.
  function dragScroll(el) {
    let from = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button) return;
      from = { y: e.clientY, top: el.scrollTop };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (from) el.scrollTop = from.top - (e.clientY - from.y);
    });
    const stop = () => (from = null);
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
  }

  function fillReader(tile) {
    const s = latest.sessions.find((x) => x.id === tile.id);
    if (!s) return closeReader(tile);
    const key = [s.status, s.lastPrompt, s.lastMessage, s.currentTool && s.currentTool.detail].join('\u0001');
    if (key === tile.readerKey) return;
    tile.readerKey = key;
    const r = tile.reader;
    r.querySelector('.reader-name').textContent = s.title || s.project || 'Session';
    r.querySelector('.reader-state').textContent = [STATUS[s.status] || '', s.machine || ''].filter(Boolean).join(' · ');
    const body = r.querySelector('.reader-body');
    body.textContent = '';
    const add = (label, text, cls) => {
      if (!text) return;
      const h = document.createElement('div');
      h.className = 'reader-label';
      h.textContent = label;
      const d = document.createElement('div');
      d.className = 'reader-text' + (cls ? ' ' + cls : '');
      d.textContent = text;
      body.append(h, d);
    };
    add('You asked', s.lastPrompt);
    if (s.status === 'working') add('Now', activityText(s));
    if (s.approval) add('Wants permission', questionText(s));
    add(s.status === 'done' ? 'Reply' : 'Last reply', plain(s.lastMessage, true));
    if (!body.children.length) add('Nothing yet', 'This session has not said anything yet.');
  }

  function openReader(tile) {
    if (window.RelayChat) {
      // In the app a tap opens the conversation; a tap on the face beside an open one goes back.
      // Beside an open conversation the face is the microphone: tap to talk, tap again to stop.
      if (openId) return window.RelayChat.tapFace();
      return tile.id === HOME ? window.RelayChat.talk() : window.RelayChat.open(tile.id);
    }
    if (tile.approval) return; // the buttons are what matters now
    tile.readerKey = '';
    fillReader(tile);
    tile.reader.hidden = false;
    tile.reader.querySelector('.reader-body').scrollTop = 0;
  }

  function closeReader(tile) {
    tile.reader.hidden = true;
  }

  // ----------------------------------------------------------------- voice
  /** The face that is being talked to: the one beside the open conversation, else home. */
  const heard = () => tiles.get(openId !== null && tiles.has(openId) ? openId : HOME);

  /** Voice, shown by the character itself: 1 listening, 2 reading what was said, 0 over. */
  function talk(mode) {
    const tile = mode ? heard() : null;
    for (const other of tiles.values()) {
      if (other === tile || !other.talkMode) continue;
      other.talkMode = 0;
      other.talking = false;
      other.voice = 0;
      other.el.classList.remove('is-hearing');
      if (other.id === HOME && other.wasm) other.wasm.pw_talk(0, now());
    }
    if (!tile || !tile.wasm) return;
    rig(tile);
    tile.talkMode = mode;
    tile.el.classList.add('is-hearing');
    if (tile.id !== HOME) return; // a session's own scene carries on underneath
    tile.talking = mode === 1;
    if (openId === null) track.scrollLeft = 0;
    args(tile.wasm, POD_ID);
    tile.wasm.pw_follow(now()); // its room first: the voice scenes open from there
    tile.wasm.pw_talk(mode, now());
  }

  const REST = 0; // pod_scene_t: the character standing at ease, gently bobbing
  const RELAX = 3; // juggling

  /** How loud the voice is, 0 to 1: the listening character answers it. */
  function level(v) {
    const tile = heard();
    if (!tile) return;
    tile.voice = Math.max(0, Math.min(1, v));
    if (tile.id === HOME && tile.wasm) tile.wasm.pw_level(Math.max(0, Math.min(4, Math.round(v * 5))));
  }

  // ------------------------------------------------------------------ draw
  function paintBand(tile) {
    // Run the face's own background colour out to the edges of its column.
    const p = tile.image.data;
    const c = `rgb(${p[8]}, ${p[9]}, ${p[10]})`;
    if (tile.bg !== c) {
      tile.bg = c;
      tile.el.style.setProperty('--bg', c);
    }
    // The conversation beside an open face takes the face's colour, so the screen is one surface.
    if (tile.el.classList.contains('is-open') && roomBg !== c) {
      roomBg = c;
      root.style.setProperty('--room', c);
    }
  }

  let roomBg = '';
  let frames = 0;
  function frame() {
    const t = now();
    frames++;
    for (const tile of tiles.values()) {
      const wasm = tile.wasm;
      if (!wasm) continue;
      // The face must stay in its session's room, whatever a stray swipe did.
      if (frames % 90 === 0 && !tile.pointer && wasm.pw_open_agent() < 0) {
        args(wasm, POD_ID);
        wasm.pw_follow(t);
      }
      {
        // Home keeps one idle, whatever happens: steady is calmer on a screen that is always on.
        const scene = tile.id === HOME ? REST : tile.resting ? RELAX : -1;
        if (scene !== tile.playing) {
          tile.playing = scene;
          wasm.pw_play(scene, t);
        }
      }
      // Home is drawn by hand on every frame (sleep.js): asleep until someone talks to it, then it springs
      // up, leans in and answers the voice, and thinks while the words are read. Left alone, it dozes off.
      if (tile.sleeper) {
        const S = window.RelaySleep;
        const home = tile.id === HOME;
        const resting = !(home && /^home:(?!note)/.test(root.dataset.voice || '')) && !tile.talkMode;
        if (resting !== tile.dozing) {
          if (tile.dozing === undefined) {
            tile.dozedAt = -S.DOZE_MS;
            tile.wokeAt = t; // a face first drawn while it is talked to starts by springing up
          } else if (resting) tile.dozedAt = t;
          else tile.wokeAt = t;
          tile.dozing = resting;
        }
        const dt = Math.min(50, t - (tile.poseAt || t));
        tile.poseAt = t;
        const up = !resting && t - tile.wokeAt > S.WAKE_MS * 0.55; // lean in from the top of the spring
        const toward = (now, goal, ms) => now + (goal - now) * (1 - Math.exp(-dt / ms));
        tile.listenK = toward(tile.listenK || 0, up && tile.talkMode !== 2 ? 1 : 0, 140);
        tile.thinkK = toward(tile.thinkK || 0, up && tile.talkMode === 2 ? 1 : 0, 140);
        // Home is this character all the time. A session's face is, only while it is talked to: it steps in
        // for the engine's scene, and steps back out once the words are on their way.
        const shown = home || !resting || t - tile.dozedAt < 260;
        if (shown) {
          tile.sleeper.draw(tile.sleepCtx, t, {
            awake: home ? (resting ? S.dozing(t - tile.dozedAt) : S.waking(t - tile.wokeAt)) : S.waking(t - tile.wokeAt),
            listen: tile.listenK,
            think: tile.thinkK,
            level: tile.voice || 0,
          });
        }
        const on = home || !resting;
        if (on !== !!tile.asleep) {
          tile.asleep = on;
          tile.el.classList.toggle('is-asleep', on); // the hand-drawn character is the one on show
        }
      }
      // A card's own small character: thinking while its session works, dozing when there is nothing to do.
      if (compact && openId === null && tile.id !== HOME) {
        if (!tile.sleeper) rig(tile);
        if (tile.sleeper) {
          const g = tile.mini;
          const dtm = Math.min(50, t - (tile.miniAt || t));
          tile.miniAt = t;
          const ease = (v, goal) => v + (goal - v) * (1 - Math.exp(-dtm / 220));
          tile.miniUp = ease(tile.miniUp === undefined ? 1 : tile.miniUp, tile.mood === 'rest' ? 0 : 1);
          tile.miniThink = ease(tile.miniThink || 0, tile.mood === 'work' ? 1 : 0);
          const k = 320 / SIZE;
          const z = 1.75; // closer in: the card shows the character, not its room
          g.setTransform(k * z, 0, 0, k * z, (SIZE / 2) * k * (1 - z), 400 * k * (1 - z) + 20);
          tile.sleeper.draw(g, t + (tile.phase || (tile.phase = Math.random() * 4000)), { awake: tile.miniUp, listen: 0, think: tile.miniThink, level: 0 });
        }
      }
      // A send scene on a session's face ends by itself.
      if (tile.sendUntil && t >= tile.sendUntil) {
        tile.sendUntil = 0;
        wasm.pw_talk(0, t);
        feed();
      }
      // A face that is not on show is not drawn: its card is. It picks up where its session is when it is opened.
      if (compact && openId === null && tile.id !== HOME) continue;
      // While the character listens its sound waves are drawn from the clock: redraw on every display frame.
      // A scene played alone has no clock of the screen's behind it: redraw it on the character's own beat.
      const always = tile.talking || ((tile.playing >= 0 || tile.sendUntil) && t - tile.lastAt >= 60);
      if (wasm.pw_frame(t, always ? 1 : 0)) {
        tile.image.data.set(new Uint8ClampedArray(wasm.memory.buffer, wasm.pw_pixels(), SIZE * SIZE * 4));
        paintBand(tile);
        // A face that already redraws on every display frame needs no help; fade only between slower steps.
        const slow = t - tile.lastAt >= 40;
        tile.lastAt = t;
        if (smooth && tile.drawn && slow) {
          const pc = tile.prev.getContext('2d');
          pc.globalCompositeOperation = 'copy';
          pc.drawImage(tile.canvas, 0, 0); // what is on screen now, even mid-fade
          tile.cur.getContext('2d').putImageData(tile.image, 0, 0);
          tile.blendAt = t;
        } else {
          tile.ctx.putImageData(tile.image, 0, 0);
          tile.drawn = true;
          tile.blendAt = -1;
        }
      }
      if (tile.blendAt >= 0) {
        const k = Math.min(1, (t - tile.blendAt + 16) / BLEND_MS);
        tile.ctx.globalAlpha = 1;
        tile.ctx.drawImage(tile.prev, 0, 0);
        tile.ctx.globalAlpha = k;
        tile.ctx.drawImage(tile.cur, 0, 0);
        tile.ctx.globalAlpha = 1;
        if (k >= 1) tile.blendAt = -1;
      }
    }
    requestAnimationFrame(frame);
  }

  async function boot() {
    module = await WebAssembly.compile(bytesFromBase64(window.POD_WASM_BASE64));
    window.POD_WASM_BASE64 = '';
    link = window.RelayLink.start({ onState, onLink, onProps });
    onProps();
    $('demoBtn').addEventListener('click', () => {
      const act = $('demoBtn').dataset.act;
      if (act === 'demo' || !window.RelayApp) link.demo();
      else window.RelayApp.act(act);
    });
    // For the app's settings panel.
    window.RelayPod = {
      demo: (on) => link.demo(on),
      refresh: () => showNote(),
      state: () => linkState,
      session: (id) => latest.sessions.find((s) => s.id === id && s.status !== 'ended') || null,
      decide: (id, decision) => link.decide(id, decision),
      setOpen,
      feed,
      talk,
      level,
    };
    if (window.RelayApp) window.RelayApp.attach();
    if (window.RelayChat) window.RelayChat.attach();
    feed();
    layout();
    requestAnimationFrame(frame);
    window.__pod = { tiles, now }; // for tests
  }

  boot().catch((err) => {
    $('hint').hidden = false;
    $('hintTitle').textContent = 'Could not start the screen';
    $('hintText').textContent = String(err && err.message ? err.message : err);
  });
})();
