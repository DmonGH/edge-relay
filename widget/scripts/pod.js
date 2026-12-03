// Runs the Harness Pro screen (compiled to WebAssembly) on a centred canvas, feeds it the bridge's
// sessions, passes touches in, and shows Allow / Deny beside it when a session asks for permission.
(function () {
  'use strict';

  const SIZE = 720;
  const $ = (id) => document.getElementById(id);
  const root = $('pod');
  const canvas = $('face');
  const ctx = canvas.getContext('2d');
  const enc = new TextEncoder();

  let wasm = null;
  let image = null;
  let link = null;
  let latest = { serverTime: Date.now(), sessions: [] };
  let linkState = 'connecting';
  let rosterKey = '';
  const seen = new Map(); // session id -> what the screen was last told
  const now = () => Math.floor(performance.now()) >>> 0;

  // ------------------------------------------------------------------ wasm
  function bytesFromBase64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function setArg(i, text) {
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

  function args() {
    for (let i = 0; i < arguments.length; i++) setArg(i, arguments[i]);
  }

  // The screen keys agents by an id of at most 47 bytes.
  const podId = (id) => String(id).slice(0, 47);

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

  function feed() {
    if (!wasm) return;
    const t = now();
    const list = latest.sessions.filter((s) => s.status !== 'ended');
    const linked = linkState === 'live' || linkState === 'demo';
    wasm.pw_link(linked ? 1 : 0);

    const key = list.map((s) => s.id + '\u0001' + (s.title || s.project) + '\u0001' + (s.machine || '')).join('\u0002');
    if (key !== rosterKey) {
      rosterKey = key;
      wasm.pw_roster_begin();
      for (const s of list) {
        args(podId(s.id), s.title || s.project, s.machine || 'This computer', 'Claude Code');
        wasm.pw_roster_row();
      }
      args('', '', '', 'Claude Code');
      wasm.pw_roster_end();
      for (const id of [...seen.keys()]) if (!list.some((s) => s.id === id)) seen.delete(id);
    }

    let follow = null;
    for (const s of list) {
      const id = podId(s.id);
      const prev = seen.get(s.id) || { status: 'new', prompt: '', activity: '', question: '', recap: '' };
      const busy = s.status === 'working' || s.status === 'waiting' || s.status === 'attention';
      const first = prev.status === 'new';

      // A new turn: a new prompt, or work starting from rest.
      const wasBusy = prev.status === 'working' || prev.status === 'waiting' || prev.status === 'attention';
      if (busy && (!wasBusy || s.lastPrompt !== prev.prompt)) {
        args(id, 'started', '');
        wasm.pw_turn(0, t);
        prev.activity = '';
      }

      const asking = !!s.approval || s.status === 'attention';
      const q = asking ? questionText(s) : '';
      if (q !== prev.question) {
        if (prev.question) {
          args(id);
          wasm.pw_question_close();
        }
        if (q) {
          args(id, q);
          wasm.pw_question();
          args(id, q);
          wasm.pw_notify(0, 1, t);
          if (s.approval && !s.approval.inTerminal) follow = id;
        }
      }

      if (s.status === 'working') {
        const text = activityText(s) || (prev.activity ? '' : s.lastPrompt ? 'Thinking about: ' + s.lastPrompt : '');
        if (text && text !== prev.activity) {
          const elapsed = Math.max(0, Math.round((latest.serverTime - s.statusSince) / 1000));
          args(id, 'activity', text);
          wasm.pw_turn(elapsed, t);
          prev.activity = text;
        }
      }

      if (s.status === 'done') {
        const recap = s.lastMessage || 'Finished.';
        if (recap !== prev.recap || prev.status !== 'done') {
          if (prev.status !== 'done') {
            args(id, 'done', '');
            wasm.pw_turn(0, t);
          }
          args(id, recap);
          wasm.pw_recap(first ? 1 : 0);
          if (!first) {
            args(id, '');
            wasm.pw_notify(0, 0, t);
          }
          prev.recap = recap;
        }
      }

      prev.status = s.status;
      prev.prompt = s.lastPrompt;
      prev.question = q;
      seen.set(s.id, prev);
    }

    if (follow) {
      args(follow);
      wasm.pw_follow(t);
    }
    showAsk();
    showNote();
  }

  // ------------------------------------------------------- approval panel
  let shownApproval = '';
  function pendingApprovals() {
    return latest.sessions.filter((s) => s.approval && !s.approval.inTerminal).sort((a, b) => a.approval.askedAt - b.approval.askedAt);
  }

  function showAsk() {
    const pending = pendingApprovals();
    const panel = $('ask');
    if (!pending.length) {
      panel.hidden = true;
      shownApproval = '';
      return;
    }
    const s = pending[0];
    if (shownApproval !== s.approval.id) {
      shownApproval = s.approval.id;
      $('askWho').textContent = s.title || s.project;
      $('askVerb').textContent = s.approval.verb || 'Wants permission';
      $('askWhat').textContent = s.approval.detail || s.approval.tool;
      panel.querySelectorAll('.is-sent').forEach((b) => b.classList.remove('is-sent'));
      panel.hidden = true; // restart the entrance animation
      void panel.offsetWidth;
    }
    $('askMore').textContent = pending.length > 1 ? `${pending.length - 1} more waiting` : '';
    panel.hidden = false;
  }

  $('ask').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    const s = pendingApprovals()[0];
    if (!b || !s || !link) return;
    b.classList.add('is-sent');
    link.decide(s.approval.id, b.dataset.act);
  });

  // ------------------------------------------------------------------ link
  // Their screen shows a start-up splash until it has agents, which reads as "stuck". Until there is a
  // session to show, cover it with a plain message that says what is going on and what to do.
  const NOTES = {
    connecting: ['Connecting', 'Looking for the bridge on this computer.', false],
    setup: ['Pair this screen', 'Start the bridge with <code>npm start</code>, then type the pairing code it prints into this widget\u2019s settings in iCUE. Dashes and capitals do not matter.', true],
    offline: ['Bridge offline', 'Start it with <code>npm start</code> in the edge-relay folder. If this is the iCUE widget, also check the pairing code in its settings. This screen reconnects on its own.', true],
    live: ['Connected. No sessions yet', 'Start Claude Code in any project and it appears here. If nothing shows up, run <code>npm run hooks:install</code> once, then start a new Claude Code session.', true],
  };

  function showNote() {
    const count = latest.sessions.filter((s) => s.status !== 'ended').length;
    const note = count ? null : NOTES[linkState];
    root.classList.toggle('is-empty', !!note);
    $('hint').hidden = !note;
    if (!note || showNote.last === linkState) return;
    showNote.last = linkState;
    $('hintTitle').textContent = note[0];
    $('hintText').innerHTML = note[1];
    $('demoBtn').hidden = !note[2];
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

  // ----------------------------------------------------------------- touch
  function point(e) {
    const r = canvas.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * SIZE);
    const y = Math.round(((e.clientY - r.top) / r.height) * SIZE);
    return [Math.max(0, Math.min(SIZE - 1, x)), Math.max(0, Math.min(SIZE - 1, y))];
  }

  let active = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (!wasm || e.button || active !== null) return;
    active = e.pointerId;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (_) {}
    const [x, y] = point(e);
    wasm.pw_touch(1, x, y, now());
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!wasm || e.pointerId !== active) return;
    const [x, y] = point(e);
    wasm.pw_touch(1, x, y, now());
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!wasm || e.pointerId !== active) return;
    active = null;
    const [x, y] = point(e);
    wasm.pw_touch(0, x, y, now());
  });
  canvas.addEventListener('pointercancel', (e) => {
    if (!wasm || e.pointerId !== active) return;
    active = null;
    wasm.pw_touch_cancel();
  });

  // ------------------------------------------------------------------ draw
  function paintBands() {
    // Run the face's own background colour out to the edges of the strip.
    const p = image.data;
    const c = `rgb(${p[8]}, ${p[9]}, ${p[10]})`;
    if (paintBands.last !== c) {
      paintBands.last = c;
      root.style.setProperty('--bg', c);
      document.documentElement.style.background = c;
      document.body.style.background = c;
    }
  }

  function frame() {
    if (wasm.pw_frame(now())) {
      const view = new Uint8ClampedArray(wasm.memory.buffer, wasm.pw_pixels(), SIZE * SIZE * 4);
      image.data.set(view);
      ctx.putImageData(image, 0, 0);
      paintBands();
    }
    requestAnimationFrame(frame);
  }

  async function boot() {
    const { instance } = await WebAssembly.instantiate(bytesFromBase64(window.POD_WASM_BASE64), {});
    window.POD_WASM_BASE64 = '';
    wasm = instance.exports;
    wasm.pw_init((Math.random() * 0xffffffff) >>> 0 || 1);
    image = ctx.createImageData(SIZE, SIZE);
    link = window.RelayLink.start({ onState, onLink });
    $('demoBtn').addEventListener('click', () => link.demo());
    requestAnimationFrame(frame);
    window.__pod = { wasm, now }; // for tests
  }

  boot().catch((err) => {
    $('hint').hidden = false;
    $('hintTitle').textContent = 'Could not start the screen';
    $('hintText').textContent = String(err && err.message ? err.message : err);
  });
})();
