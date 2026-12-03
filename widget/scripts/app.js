// The settings panel of the Windows app. Does nothing when the page runs anywhere else.
(function () {
  'use strict';
  const T = window.__TAURI__;
  if (!T || !T.core) return;
  const $ = (id) => document.getElementById(id);
  const call = (name, args) => T.core.invoke(name, args || {});
  const app = { status: null, attach, act, onUpdate };
  window.RelayApp = app;
  let error = '';
  let demo = false;
  let checked = ''; // what the last "Check now" found

  // The app found a newer version, started installing it, or failed to.
  function onUpdate(m) {
    if (!app.status) return;
    app.status.update = m.version || null;
    app.status.updateError = m.error || null;
    app.status.updating = !!m.installing;
    if (!$('sheet').hidden) draw();
  }

  function updateRows(st) {
    const auto = st.autoUpdate !== false;
    let first;
    if (st.updating) first = row('Updating', 'Installing version ' + (st.update || 'new') + '. Edge Relay restarts by itself in a moment.', '', '', '');
    else if (st.update)
      first = row(
        'Version ' + st.update + ' is ready',
        st.updateError || (auto ? 'It installs by itself when no conversation is running. Or install it now.' : 'Install it when you are ready. Edge Relay restarts.'),
        'Update now',
        'update',
        'go'
      );
    else
      first = row(
        'Updates',
        st.updateError || checked || (auto ? 'Edge Relay looks for new versions by itself.' : 'Edge Relay tells you here when a new version is out.'),
        'Check now',
        'update',
        ''
      );
    return [
      first,
      row('Automatic updates', auto ? 'On. New versions install when no conversation is running.' : 'Off. New versions wait for you to install them.', auto ? 'Turn off' : 'Turn on', auto ? 'upd-off' : 'upd-on', auto ? '' : 'go'),
    ];
  }

  function refresh() {
    return call('status')
      .then((st) => {
        const first = !app.status;
        app.status = st;
        if (first && window.RelayChat) window.RelayChat.setProject(st.project || '', st.projects || []);
      })
      .catch(() => {})
      .then(() => {
        if (window.RelayPod) window.RelayPod.refresh();
        if (!$('sheet').hidden) draw();
      });
  }

  function row(title, detail, label, act, kind) {
    const el = document.createElement('div');
    el.className = 'row';
    const text = document.createElement('div');
    text.className = 'row-text';
    const t = document.createElement('div');
    t.className = 'row-title';
    t.textContent = title;
    const d = document.createElement('div');
    d.className = 'row-detail';
    d.textContent = detail;
    text.append(t, d);
    el.append(text);
    if (label) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'row-btn' + (kind ? ' is-' + kind : '');
      b.textContent = label;
      b.dataset.set = act;
      el.append(b);
    }
    return el;
  }

  function draw() {
    const st = app.status;
    const rows = $('sheetRows');
    rows.textContent = '';
    if (!st) return;
    if (error) rows.append(row('That did not work', error, '', '', ''));
    rows.append(
      row('Claude Code', st.hooksInstalled ? 'Connected. New sessions appear here with their first message.' : 'Not connected. Sessions will not appear.', st.hooksInstalled ? 'Disconnect' : 'Connect', st.hooksInstalled ? 'unhook' : 'connect', st.hooksInstalled ? '' : 'go'),
      row('Start with Windows', st.autostart ? 'Edge Relay opens when you sign in.' : 'You open Edge Relay yourself.', st.autostart ? 'Turn off' : 'Turn on', st.autostart ? 'auto-off' : 'auto-on', st.autostart ? '' : 'go'),
      row('Screen', 'Move this window to the next screen. After the last one it becomes an ordinary window.', 'Next screen', 'screen', ''),
      row(
        'Other computers',
        st.lan
          ? 'On. On each one, in the edge-relay folder: node bridge/cli.js install-hooks --host=' + (st.address || '<this PC>') + ' --code=' + st.code
          : 'Off. Turn on to let Claude Code on your other machines, such as a Mac, report here. Edge Relay restarts.',
        st.lan ? 'Turn off' : 'Turn on',
        st.lan ? 'lan-off' : 'lan-on',
        ''
      ),
      ...updateRows(st),
      row('Demo', demo ? 'Showing made-up sessions.' : 'Preview the screen with made-up sessions.', demo ? 'Stop demo' : 'Show demo', demo ? 'demo-off' : 'demo', ''),
      row('Edge Relay ' + st.version, 'Asks wait on this screen for up to ' + st.holdSeconds + ' seconds, then the terminal asks.', 'Quit', 'quit', 'stop')
    );
  }

  function act(name) {
    error = '';
    if (name !== 'close') checked = '';
    let job = Promise.resolve();
    if (name === 'close') $('sheet').hidden = true;
    else if (name === 'connect') job = call('set_hooks', { on: true });
    else if (name === 'unhook') job = call('set_hooks', { on: false });
    else if (name === 'auto-on') job = call('set_autostart', { on: true });
    else if (name === 'auto-off') job = call('set_autostart', { on: false });
    else if (name === 'lan-on') job = call('set_lan', { on: true });
    else if (name === 'lan-off') job = call('set_lan', { on: false });
    else if (name === 'upd-on') job = call('set_auto_update', { on: true });
    else if (name === 'upd-off') job = call('set_auto_update', { on: false });
    else if (name === 'update') {
      checked = 'Checking…';
      draw();
      job = call('update_now').then((found) => {
        checked = found ? '' : 'You have the newest version.';
      }, (e) => {
        checked = '';
        throw e;
      });
    }
    else if (name === 'screen') job = call('next_screen');
    else if (name === 'quit') job = call('quit');
    else if (name === 'demo' || name === 'demo-off') {
      demo = name === 'demo';
      if (window.RelayPod) window.RelayPod.demo(demo);
      if (demo) $('sheet').hidden = true;
    }
    return job
      .catch((e) => {
        error = String(e && e.message ? e.message : e);
      })
      .then(refresh);
  }

  function attach() {
    $('gear').hidden = false;
    $('gear').addEventListener('click', () => {
      error = '';
      $('sheet').hidden = false;
      draw();
      refresh();
    });
    $('sheet').addEventListener('click', (e) => {
      if (e.target === $('sheet')) return void ($('sheet').hidden = true);
      const b = e.target.closest('[data-set]');
      if (b) act(b.dataset.set);
    });
    // No right-click menu, pinch zoom or text selection: this is a control surface, not a web page.
    window.addEventListener('contextmenu', (e) => e.preventDefault());
    refresh();
    setInterval(refresh, 5000); // notices a hooks file changed elsewhere
  }
})();
