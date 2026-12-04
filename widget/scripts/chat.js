// Conversations the Windows app runs itself: tap to talk or type, read the whole reply as it streams,
// see what Claude is doing, and answer its permission requests. Does nothing outside the app.
(function () {
  'use strict';
  const T = window.__TAURI__;
  if (!T || !T.core) return;
  const $ = (id) => document.getElementById(id);
  const call = (name, args) => T.core.invoke(name, args || {});
  const errorText = (e) => String(e && e.message ? e.message : e);

  const convos = new Map(); // agent id -> conversation
  let view = null; // null (the deck) | { kind: 'new' } | { kind: 'agent', convo } | { kind: 'session', id }
  let project = '';
  let recent = [];
  let homeChip = null;

  const baseName = (path) => String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(path || '');

  // ------------------------------------------------------------- markdown
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  function inline(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,!?]|$)/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1');
  }

  // A small, safe subset: everything is escaped first, and only these marks become tags.
  function markdown(text) {
    const out = [];
    const lines = String(text || '').split('\n');
    let para = [];
    let list = null;
    const flush = () => {
      if (para.length) out.push('<p>' + para.map(inline).join('<br />') + '</p>');
      para = [];
      if (list) out.push('<' + list.tag + '>' + list.items.map((i) => '<li>' + inline(i) + '</li>').join('') + '</' + list.tag + '>');
      list = null;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flush();
        const code = [];
        for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
        out.push('<pre>' + esc(code.join('\n')) + '</pre>');
        continue;
      }
      const head = line.match(/^(#{1,4})\s+(.*)$/);
      const item = line.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/);
      if (head) {
        flush();
        out.push('<h4>' + inline(head[2]) + '</h4>');
      } else if (item) {
        const tag = item[1] ? 'ol' : 'ul';
        if (para.length || (list && list.tag !== tag)) flush();
        list = list || { tag, items: [] };
        list.items.push(item[2]);
      } else if (!line.trim()) {
        flush();
      } else if (list && /^\s+/.test(line)) {
        list.items[list.items.length - 1] += ' ' + line.trim();
      } else {
        if (list) flush();
        para.push(line);
      }
    }
    flush();
    return out.join('');
  }

  // ---------------------------------------------------------------- model
  function newConvo(id, folder) {
    const c = { id, folder, sessionId: '', status: 'starting', items: [], live: null, stopping: false, el: null };
    convos.set(id, c);
    return c;
  }

  // How much Claude may do without asking. The names on the left are Claude Code's own.
  const MODES = [
    ['default', 'Ask first', 'Asks before it edits a file or runs a command'],
    ['acceptEdits', 'Accept edits', 'Edits files without asking, still asks before commands'],
    ['plan', 'Plan', 'Reads and plans, and changes nothing until you say so'],
    ['auto', 'Auto', 'Works without asking, and stops itself at anything risky'],
  ];
  const MODE_NAME = { default: 'Ask first', manual: 'Ask first', acceptEdits: 'Accept edits', plan: 'Plan', auto: 'Auto', bypassPermissions: 'No checks', dontAsk: 'Never ask' };
  /** The mode last picked here: what a new conversation starts in. Empty until one is picked: Claude Code's own setting then. */
  let pickedMode = '';
  try {
    pickedMode = localStorage.getItem('relay.mode') || '';
  } catch (e) {}
  if (!MODES.some((m) => m[0] === pickedMode)) pickedMode = '';

  const modeOf = () => (view && view.kind === 'agent' && view.convo.mode) || pickedMode || 'default';

  function setMode(mode) {
    pickedMode = mode;
    try {
      localStorage.setItem('relay.mode', mode);
    } catch (e) {}
    const c = view && view.kind === 'agent' ? view.convo : null;
    if (c && c.mode !== mode) {
      c.modeWas = c.mode;
      c.mode = mode;
      // An ended conversation takes the mode when it is picked up again.
      if (c.status !== 'ended') call('agent_mode', { id: c.id, mode }).catch((e) => modeFailed(c, errorText(e)));
    }
    draw();
  }

  function modeFailed(c, why) {
    note(c, 'The mode could not be changed' + (why ? ': ' + why : '.'), true);
    c.mode = c.modeWas || '';
    schedule();
  }

  function modeMenu() {
    const menu = $('modeMenu');
    if (!menu.hidden) return void (menu.hidden = true);
    menu.textContent = '';
    const now = modeOf();
    for (const [mode, name, what] of MODES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'menu-row' + (mode === now ? ' is-on' : '');
      const title = document.createElement('b');
      title.textContent = name;
      const detail = document.createElement('span');
      detail.textContent = what;
      b.append(title, detail);
      b.addEventListener('click', () => {
        menu.hidden = true;
        setMode(mode);
      });
      menu.append(b);
    }
    menu.hidden = false;
  }

  const convoBySession = (sessionId) => [...convos.values()].find((c) => c.sessionId && c.sessionId === sessionId);

  function toolLabel(name, input) {
    const d = window.RelayCore.describeTool(name, input || {});
    return { label: d.label, detail: d.detail || '' };
  }

  function resultText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'image' ? '[image]' : '')).join('\n');
    return '';
  }

  function note(c, text, bad) {
    c.items.push({ kind: 'note', text, bad: !!bad });
  }

  function onLine(c, m) {
    if (m.type === 'system' && m.subtype === 'init') {
      c.sessionId = m.session_id || c.sessionId;
      if (c.status === 'starting') c.status = 'working';
      if (typeof m.permissionMode === 'string' && !c.mode) c.mode = m.permissionMode;
      return;
    }
    if (m.type === 'system' && m.subtype === 'status') {
      // The mode changed: picked here, or by Claude Code itself when a plan is accepted.
      if (typeof m.permissionMode === 'string') c.mode = m.permissionMode === 'manual' ? 'default' : m.permissionMode;
      return;
    }
    if (m.type === 'control_response') {
      const r = m.response || {};
      if (r.subtype === 'error' && /^mode-/.test(r.request_id || '')) modeFailed(c, typeof r.error === 'string' ? r.error : '');
      return;
    }
    if (m.type === 'system' && m.subtype === 'task_summary') {
      c.doing = typeof m.detail === 'string' ? m.detail : '';
      return;
    }
    if (m.parent_tool_use_id) return; // a helper agent's own chatter; its tool row stands for it
    if (m.type === 'stream_event') {
      const e = m.event || {};
      if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'text') {
        c.live = { kind: 'text', text: e.content_block.text || '', live: true };
        c.items.push(c.live);
      } else if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta' && c.live) {
        c.live.text += e.delta.text || '';
        c.live.dirty = true;
      }
      return;
    }
    if (m.type === 'assistant') {
      c.status = 'working';
      for (const b of (m.message && m.message.content) || []) {
        if (b.type === 'text') {
          if (c.live) {
            c.live.text = b.text;
            c.live.live = false;
            c.live.dirty = true;
            c.live = null;
          } else if (b.text) c.items.push({ kind: 'text', text: b.text });
        } else if (b.type === 'tool_use') {
          const d = toolLabel(b.name, b.input);
          c.items.push({ kind: 'tool', toolId: b.id, label: d.label, detail: d.detail, input: b.input, state: 'running', result: '' });
        }
      }
      return;
    }
    if (m.type === 'user') {
      const content = m.message && m.message.content;
      for (const b of Array.isArray(content) ? content : []) {
        if (b.type !== 'tool_result') continue;
        const tool = c.items.find((i) => i.kind === 'tool' && i.toolId === b.tool_use_id);
        if (!tool) continue;
        tool.state = b.is_error ? 'failed' : 'done';
        tool.result = resultText(b.content).slice(0, 6000);
        tool.dirty = true;
      }
      return;
    }
    if (m.type === 'result') {
      if (c.live) {
        c.live.live = false;
        c.live.dirty = true;
        c.live = null;
      }
      for (const i of c.items) {
        if (i.kind === 'tool' && i.state === 'running') {
          i.state = 'stopped';
          i.dirty = true;
        }
      }
      c.status = 'idle';
      c.doing = '';
      const clean = !c.stopping && !m.is_error && (!m.subtype || m.subtype === 'success') && !/^aborted/.test(m.terminal_reason || '');
      if (clean) suggest(c);
      if (c.stopping || m.terminal_reason === 'aborted_streaming' || m.terminal_reason === 'aborted_tools') note(c, 'Stopped.');
      else if (m.is_error || (m.subtype && m.subtype !== 'success')) {
        const why = (Array.isArray(m.errors) && m.errors.join(' ')) || (typeof m.result === 'string' && m.result) || String(m.subtype || 'error').replace(/_/g, ' ');
        note(c, 'That did not finish: ' + why, true);
      }
      const denied = [...new Set((m.permission_denials || []).map((d) => d && d.tool_name).filter(Boolean))];
      if (denied.length) {
        const st = window.RelayApp && window.RelayApp.status;
        const why = st && !st.hooksInstalled ? ' Claude Code is not connected, so the question could not reach this screen. Connect it in the settings.' : ' Nobody answered in time, or it was denied.';
        note(c, 'Claude was not allowed to use ' + denied.join(', ') + '.' + why, true);
      }
      c.stopping = false;
    }
  }

  // What the person might say next, for the face beside the conversation. A small separate request,
  // so it arrives a few seconds after the answer; anything that goes wrong just leaves the face plain.
  function suggest(c) {
    const said = [...c.items].reverse().find((i) => i.kind === 'user');
    const answer = [...c.items].reverse().find((i) => i.kind === 'text' && i.text.trim());
    c.next = null;
    if (!said || !answer) return;
    const mine = (c.next = { list: [] });
    call('suggest', { prompt: said.text, reply: answer.text })
      .then((list) => {
        if (c.next !== mine || !Array.isArray(list)) return;
        mine.list = list.filter((t) => typeof t === 'string' && t.trim()).slice(0, 3);
        if (window.RelayPod) window.RelayPod.feed();
      })
      .catch(() => {});
  }

  /** For the face of one of the app's own conversations: what it should show while the conversation is open beside it. */
  function beside(sessionId) {
    const c = convoBySession(sessionId);
    if (!c || !view || view.kind !== 'agent' || view.convo !== c) return null;
    return { doing: c.doing || '', next: c.status === 'idle' && c.next ? c.next.list : [] };
  }

  function onAgent(m) {
    const c = convos.get(m.id);
    if (!c) return;
    if (m.type === 'agent') onLine(c, m.msg || {});
    else if (m.type === 'agent_exit') {
      const started = !!c.sessionId;
      c.status = 'ended';
      c.live = null;
      if (!started) note(c, 'Claude Code did not start.' + (m.detail ? ' It said: ' + String(m.detail).slice(0, 500) : ' Open a terminal, run claude once and sign in, then try again.'), true);
      else if (m.code && !c.ending) note(c, 'Claude Code stopped unexpectedly.' + (m.detail ? ' It said: ' + String(m.detail).slice(0, 500) : ''), true);
      c.ending = false;
    }
    if (view && view.kind === 'agent' && view.convo === c) schedule();
    syncOpen();
  }

  // ----------------------------------------------------------------- view
  const STATE = { starting: 'Starting Claude…', working: 'Working…', idle: 'Ready', ended: 'Ended. Send a message to pick it up again.' };
  const SESSION_STATE = { working: 'Working…', waiting: 'Asking for permission', attention: 'Waiting for you', done: 'Done', idle: 'Idle' };
  let drawn = null; // the conversation whose items are in the log
  let drawnCount = 0;
  let queued = false;
  let mapOn = false; // the project view is showing in place of the conversation

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      draw();
    });
  }

  function itemEl(item) {
    const el = document.createElement('div');
    el.className = 'msg msg-' + item.kind;
    item.el = el;
    paint(item);
    return el;
  }

  function paint(item) {
    const el = item.el;
    item.dirty = false;
    if (item.kind === 'user') el.textContent = item.text;
    else if (item.kind === 'text') {
      el.innerHTML = markdown(item.text);
      el.classList.toggle('is-live', !!item.live);
    } else if (item.kind === 'note') {
      el.textContent = item.text;
      el.classList.toggle('is-bad', !!item.bad);
    } else if (item.kind === 'tool') {
      el.dataset.state = item.state;
      el.textContent = '';
      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'tool-head';
      const dot = document.createElement('i');
      const label = document.createElement('b');
      label.textContent = item.label;
      const detail = document.createElement('span');
      detail.textContent = item.detail;
      head.append(dot, label, detail);
      const body = document.createElement('pre');
      body.className = 'tool-body';
      body.hidden = !item.openBody;
      body.textContent = item.result || (item.state === 'running' ? 'Running…' : item.state === 'stopped' ? 'Stopped before it finished.' : 'No output.');
      head.addEventListener('click', () => {
        item.openBody = !item.openBody;
        body.hidden = !item.openBody;
      });
      el.append(head, body);
    }
  }

  function sessionItems(s) {
    const items = [];
    if (s.lastPrompt) items.push({ kind: 'user', text: s.lastPrompt });
    if (s.status === 'working' && s.currentTool) items.push({ kind: 'tool', label: s.currentTool.label, detail: s.currentTool.detail || '', state: 'running', result: '' });
    if (s.lastMessage) items.push({ kind: 'text', text: s.lastMessage });
    items.push({ kind: 'note', text: 'This session was started in a terminal, so it is answered there. Sessions you start here can be talked to from this screen.' });
    return items;
  }

  function draw() {
    const panel = $('chat');
    if (!view) return;
    const log = $('chatLog');
    const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    let key;
    let items;
    let title;
    let state;
    let session = null;
    let canType = true;
    let working = false;
    let canEnd = false;

    if (view.kind === 'new') {
      key = 'new';
      items = [];
      title = project ? baseName(project) : 'Choose a project folder';
      state = project ? 'New conversation' : '';
    } else if (view.kind === 'agent') {
      const c = view.convo;
      key = c;
      items = c.items;
      title = baseName(c.folder);
      state = STATE[c.status] || '';
      working = c.status === 'working' || c.status === 'starting';
      canEnd = c.status !== 'ended';
      session = c.sessionId && window.RelayPod ? window.RelayPod.session(c.sessionId) : null;
    } else {
      session = window.RelayPod ? window.RelayPod.session(view.id) : null;
      if (!session) return close();
      const sig = [session.status, session.lastPrompt, session.lastMessage, session.currentTool && session.currentTool.detail].join('\u0001');
      if (view.sig !== sig) {
        view.sig = sig;
        view.items = sessionItems(session);
        drawn = null;
      }
      key = view;
      items = view.items;
      title = session.title || session.project || 'Session';
      state = [SESSION_STATE[session.status] || '', session.machine || ''].filter(Boolean).join(' · ');
      canType = false;
    }

    if (drawn !== key) {
      drawn = key;
      drawnCount = 0;
      log.textContent = '';
      if (view.kind === 'new') {
        const hello = document.createElement('div');
        hello.className = 'chat-empty';
        hello.textContent = project ? 'Say or type what you want Claude to do in ' + baseName(project) + '.' : 'Choose the folder Claude should work in, then say or type what you want.';
        log.append(hello);
      }
    }
    for (; drawnCount < items.length; drawnCount++) log.append(itemEl(items[drawnCount]));
    for (const item of items) if (item.dirty && item.el) paint(item);
    if (stick) log.scrollTop = log.scrollHeight;

    $('chatTitle').textContent = title;
    $('chatTitle').classList.toggle('is-chip', view.kind === 'new');
    $('chatState').textContent = state;
    panel.dataset.state = working ? 'working' : 'still';
    $('chatStop').hidden = !(view.kind === 'agent' && working);
    $('chatEnd').hidden = !canEnd;
    const folder = view.kind === 'new' ? project : view.kind === 'agent' ? view.convo.folder : '';
    $('chatMap').hidden = !folder;
    $('chatMap').classList.toggle('is-on', mapOn);
    $('chatMap').textContent = mapOn ? 'Conversation' : 'Project';
    $('insight').hidden = !mapOn;
    log.hidden = mapOn;
    if (mapOn && folder) window.RelayInsight.show(folder);
    $('chatForm').hidden = !canType;
    $('chatMode').textContent = MODE_NAME[modeOf()] || modeOf();
    $('chatMode').dataset.mode = modeOf();
    if (!canType) $('modeMenu').hidden = true;

    const a = session && session.approval && !session.approval.inTerminal ? session.approval : null;
    const ask = $('chatAsk');
    if ((a ? a.id : '') !== (ask.dataset.id || '')) {
      ask.dataset.id = a ? a.id : '';
      ask.querySelectorAll('.is-sent').forEach((b) => b.classList.remove('is-sent'));
      if (a) $('chatAskText').textContent = (a.verb || 'Wants permission') + (a.detail ? ': ' + a.detail : '');
    }
    ask.hidden = !a;
  }

  /** Tell the screen which face stays beside the panel. */
  function syncOpen() {
    $('pod').classList.toggle('can-talk', !!view && view.kind !== 'session');
    if (!window.RelayPod) return;
    if (!view) return window.RelayPod.setOpen(null);
    const id = view.kind === 'agent' ? view.convo.sessionId : view.kind === 'session' ? view.id : '';
    window.RelayPod.setOpen(id || 'home');
  }

  function show(next) {
    view = next;
    mapOn = false;
    $('chat').hidden = false;
    $('chatMenu').hidden = true;
    $('modeMenu').hidden = true;
    drawn = null;
    draw();
    syncOpen();
    const log = $('chatLog');
    log.scrollTop = log.scrollHeight;
  }

  function close() {
    view = null;
    $('chat').hidden = true;
    $('chatMenu').hidden = true;
    $('modeMenu').hidden = true;
    syncOpen();
  }

  // -------------------------------------------------------------- actions
  const V = () => window.RelayVoice;

  /** The microphone button in a conversation: what is said lands in the text box. */
  function listen() {
    if (V().active()) return V().stop();
    if (!view || view.kind === 'session') return;
    if (view.kind === 'new' && !project) return void chooseFolder(true);
    const box = $('chatText');
    const original = box.value;
    const before = original ? original.replace(/\s*$/, ' ') : '';
    const put = (text) => {
      box.value = text ? before + text : original;
      grow();
    };
    box.placeholder = 'Listening. It sends when you stop talking.';
    const rest = () => (box.placeholder = REST_HINT);
    V().start({
      mode: 'chat',
      onPartial: put,
      onText: (text) => {
        rest();
        put(text);
        // Said is sent: no second tap. What was already typed goes with it.
        if (text) submit();
      },
      onFail: (detail) => {
        rest();
        put('');
        box.focus();
        if (detail) $('chatState').textContent = detail;
      },
    });
    // "I did not catch that" and Cancel end the session without a callback.
    const watch = setInterval(() => {
      if (V().active()) return;
      clearInterval(watch);
      rest();
    }, 300);
  }

  const REST_HINT = 'Type, or tap the character and talk';
  let talkAt = 0;

  /** A tap on the character beside an open conversation: talk to it, or stop talking. */
  function tapFace() {
    if (!view) return;
    if (view.kind === 'session') return close(); // a terminal's session is answered there
    const now = performance.now();
    if (now - talkAt < 700) return; // one tap reported twice must not stop what it started
    talkAt = now;
    listen();
  }

  /** Home: a tap on the character. Listens, then sends what was said as a new conversation. */
  function talk() {
    const now = performance.now();
    // A touch screen can report one tap twice. The second report must not stop what the first started.
    if (now - talkAt < 700) return;
    talkAt = now;
    if (V().active()) return V().stop();
    if (!project) {
      // Claude needs a folder to work in. Stay here, ask for it, then listen.
      V().say('First choose the folder Claude should work in.', 8000);
      return call('pick_folder')
        .then((folder) => {
          if (!folder) return V().say('No folder chosen. Tap me to try again.', 3000);
          setProject(folder, [folder, ...recent.filter((p) => p !== folder)].slice(0, 8));
          talkAt = 0;
          talk();
        })
        .catch((e) => V().say(String((e && e.message) || e), 8000));
    }
    V().start({
      mode: 'home',
      onText: (text) => {
        show({ kind: 'new' });
        $('chatText').value = text;
        submit();
      },
      // No voice (no microphone, say): stay on the home face and say why. "Type" is right there.
      onFail: (detail) => V().say((detail || 'Voice could not start.') + ' You can still tap Type.', 12000),
    });
  }

  /** Home: the keyboard way in. */
  function type() {
    V().cancel(); // stops listening, and clears a note
    show({ kind: 'new' });
    if (!project) return chooseFolder(false);
    $('chatText').focus();
  }

  /** Home: the far right edge, or a swipe. Opens the conversation in hand, or a new one. */
  function openChat() {
    if (view) return;
    V().cancel();
    const last = [...convos.values()].pop();
    show(last ? { kind: 'agent', convo: last } : { kind: 'new' });
  }

  /** A tap on a session: its conversation if the app runs it, else what is known about it. */
  function open(sessionId) {
    const c = convoBySession(sessionId);
    show(c ? { kind: 'agent', convo: c } : { kind: 'session', id: sessionId });
    return true;
  }

  function setProject(folder, list) {
    project = folder || '';
    if (list) recent = list;
    if (homeChip) homeChip.textContent = project ? baseName(project) : 'Choose a project folder';
    if (view) schedule();
  }

  function chooseFolder(thenListen) {
    return call('pick_folder')
      .then((folder) => {
        if (!folder) return;
        setProject(folder, [folder, ...recent.filter((p) => p !== folder)].slice(0, 8));
        if (thenListen && view && view.kind === 'new') listen();
      })
      .catch(() => {});
  }

  function folderMenu() {
    const menu = $('chatMenu');
    if (!menu.hidden) return void (menu.hidden = true);
    menu.textContent = '';
    for (const path of recent) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'menu-row' + (path === project ? ' is-on' : '');
      const name = document.createElement('b');
      name.textContent = baseName(path);
      const full = document.createElement('span');
      full.textContent = path;
      b.append(name, full);
      b.addEventListener('click', () => {
        menu.hidden = true;
        call('set_project', { folder: path })
          .then(() => setProject(path))
          .catch((e) => {
            recent = recent.filter((p) => p !== path);
            $('chatState').textContent = errorText(e);
          });
      });
      menu.append(b);
    }
    const other = document.createElement('button');
    other.type = 'button';
    other.className = 'menu-row is-other';
    other.textContent = recent.length ? 'Choose another folder…' : 'Choose a folder…';
    other.addEventListener('click', () => {
      menu.hidden = true;
      chooseFolder(false);
    });
    menu.append(other);
    menu.hidden = false;
  }

  async function submit(given) {
    const box = $('chatText');
    const typed = typeof given !== 'string';
    const text = (typed ? box.value : given).trim();
    if (!text || !view || view.kind === 'session') return;
    if (!typed && (view.kind !== 'agent' || view.convo.status !== 'idle')) return; // a suggestion answers a finished turn only
    mapOn = false;
    if (view.kind === 'new' && !project) return void chooseFolder(false);
    let c = view.kind === 'agent' ? view.convo : null;
    if (typed) {
      box.value = '';
      grow();
    }
    if (c) c.next = null;
    try {
      if (!c) {
        c = newConvo(await call('agent_start', { folder: project }), project);
        if (pickedMode) {
          c.mode = pickedMode;
          call('agent_mode', { id: c.id, mode: pickedMode }).catch(() => {});
        }
        show({ kind: 'agent', convo: c });
      } else if (c.status === 'ended') {
        // Pick the conversation up where it stopped, in a fresh process.
        const id = await call('agent_start', { folder: c.folder, resume: c.sessionId || null });
        convos.delete(c.id);
        c.id = id;
        c.status = 'starting';
        convos.set(id, c);
        if (MODES.some((m) => m[0] === c.mode)) call('agent_mode', { id, mode: c.mode }).catch(() => {});
      }
      c.items.push({ kind: 'user', text });
      if (c.status === 'idle') c.status = 'working';
      draw();
      $('chatLog').scrollTop = $('chatLog').scrollHeight;
      await call('agent_send', { id: c.id, text });
    } catch (e) {
      if (c) note(c, errorText(e), true);
      else {
        if (typed) box.value = text;
        $('chatState').textContent = errorText(e);
      }
      draw();
    }
  }

  function grow() {
    const box = $('chatText');
    box.style.height = 'auto';
    box.style.height = Math.min(box.scrollHeight, window.innerHeight * 0.3) + 'px';
  }

  // ----------------------------------------------------------------- home
  /** Called by the screen for the home face: adds the project folder, a hint and the keyboard way in. */
  function decorateHome(face) {
    const ui = document.createElement('div');
    ui.className = 'home-ui';
    const hint = document.createElement('p');
    hint.className = 'home-hint';
    hint.textContent = 'Tap me to talk';
    const keys = document.createElement('button');
    keys.type = 'button';
    keys.className = 'home-type';
    keys.setAttribute('aria-label', 'Type instead');
    keys.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="19" height="12" rx="2.5" /><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M7.5 14h9" /></svg><span>Type</span>';
    keys.addEventListener('click', type);
    homeChip = document.createElement('button');
    homeChip.type = 'button';
    homeChip.className = 'home-project';
    homeChip.textContent = project ? baseName(project) : 'Choose a project folder';
    homeChip.addEventListener('click', () => {
      show({ kind: 'new' });
      folderMenu();
    });
    const row = document.createElement('div');
    row.className = 'home-row';
    row.append(homeChip, keys);
    ui.append(hint, row);
    const mask = document.createElement('div');
    mask.className = 'home-mask';
    face.append(mask);
    face.append(ui);
  }

  function attach() {
    const st = (window.RelayApp && window.RelayApp.status) || {};
    setProject(st.project || '', st.projects || []);
    V().attach();
    $('chatClose').addEventListener('click', close);
    $('chatTitle').addEventListener('click', () => view && view.kind === 'new' && folderMenu());
    $('chatMic').addEventListener('click', listen);
    $('chatMode').addEventListener('click', modeMenu);
    document.addEventListener('pointerdown', (e) => {
      if (!$('modeMenu').hidden && !e.target.closest('#modeMenu, #chatMode')) $('modeMenu').hidden = true;
    });
    $('chatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      submit();
    });
    $('chatText').addEventListener('input', grow);
    $('chatText').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit();
      }
    });
    $('chatMap').addEventListener('click', () => {
      mapOn = !mapOn;
      draw();
    });
    window.RelayInsight.onAsk((file) => {
      mapOn = false;
      const box = $('chatText');
      box.value = 'Explain what `' + file + '` does and how it fits into the rest of the project.';
      draw();
      grow();
      box.focus();
    });
    $('chatStop').addEventListener('click', () => {
      if (!view || view.kind !== 'agent') return;
      view.convo.stopping = true;
      call('agent_interrupt', { id: view.convo.id }).catch(() => {});
    });
    $('chatEnd').addEventListener('click', () => {
      if (!view || view.kind !== 'agent') return;
      const c = view.convo;
      c.ending = true;
      call('agent_stop', { id: c.id });
      close();
    });
    $('chatAsk').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      const id = $('chatAsk').dataset.id;
      if (!b || !id || !window.RelayPod) return;
      b.classList.add('is-sent');
      window.RelayPod.decide(id, b.dataset.act);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && view) close();
    });
    // Home: the far right edge of the screen is the way into the conversation.
    const edge = document.createElement('button');
    edge.type = 'button';
    edge.className = 'home-edge';
    edge.setAttribute('aria-label', 'Open the conversation');
    edge.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5l7 7-7 7" /></svg>';
    edge.addEventListener('click', openChat);
    $('pod').appendChild(edge);
  }

  window.RelayChat = {
    attach,
    onAgent,
    open,
    talk,
    tapFace,
    canTalk: () => !!view && view.kind !== 'session',
    openChat,
    close,
    decorateHome,
    refresh: () => view && schedule(),
    setProject,
    beside,
    send: (text) => submit(String(text)),
    isOwn: (sessionId) => !!convoBySession(sessionId),
    markdown,
  };
})();
