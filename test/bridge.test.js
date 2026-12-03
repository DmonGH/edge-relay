'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBridge } = require('../bridge/server');
const { RelayState, describeTool } = require('../bridge/state');
const hooks = require('../bridge/hooks');

const TOKEN = 'ABCD2345';

async function start(opts = {}) {
  const bridge = createBridge({ port: 0, token: TOKEN, holdSeconds: 5, ...opts });
  const port = await bridge.listen();
  const base = `http://localhost:${port}`;
  const post = (path, body, headers = { 'X-Edge-Relay-Token': TOKEN }) =>
    fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { bridge, base, post };
}

/** Open the event stream and keep reading it so the bridge sees a connected screen. */
async function openScreen(base) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/events?token=${TOKEN}`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  await reader.read();
  (async () => {
    try {
      while (!(await reader.read()).done);
    } catch {}
  })();
  return () => ctrl.abort();
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('hook events build a session', async () => {
  const { bridge, base, post } = await start();
  try {
    await post('/hooks', { hook_event_name: 'SessionStart', session_id: 's1', cwd: '/work/shop-api', model: 'claude-x', source: 'startup' });
    await post('/hooks', { hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: '/work/shop-api', prompt: 'fix the tests' });
    await post('/hooks', { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' } });
    let snap = await (await fetch(`${base}/api/state?token=${TOKEN}`)).json();
    assert.equal(snap.sessions.length, 1);
    assert.equal(snap.sessions[0].project, 'shop-api');
    assert.equal(snap.sessions[0].status, 'working');
    assert.deepEqual(snap.sessions[0].currentTool, { label: 'Bash', detail: 'npm test' });

    await post('/hooks', { hook_event_name: 'Stop', session_id: 's1', last_assistant_message: 'All green.' });
    snap = await (await fetch(`${base}/api/state?token=${TOKEN}`)).json();
    assert.equal(snap.sessions[0].status, 'done');
    assert.equal(snap.sessions[0].lastMessage, 'All green.');
  } finally {
    await bridge.close();
  }
});

test('requests without the pairing code are refused', async () => {
  const { bridge, base, post } = await start();
  try {
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await post('/hooks', { hook_event_name: 'Stop', session_id: 'x' }, {})).status, 401);
    assert.equal((await fetch(`${base}/api/state?token=WRONG999`)).status, 401);
    // A page on another site cannot use its own origin to get in.
    assert.equal((await fetch(`${base}/api/state`, { headers: { Origin: 'https://example.com' } })).status, 401);
    // The pairing code is accepted with or without the dash, in any case.
    assert.equal((await fetch(`${base}/api/state?token=abcd-2345`)).status, 200);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally {
    await bridge.close();
  }
});

test('a permission request is not held when no screen is connected', async () => {
  const { bridge, post } = await start();
  try {
    const res = await post('/hooks', { hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
    assert.deepEqual(await res.json(), {});
    const s = bridge.state.snapshot().sessions[0];
    assert.equal(s.status, 'waiting');
    assert.equal(s.approval.inTerminal, true);
  } finally {
    await bridge.close();
  }
});

for (const decision of ['allow', 'deny']) {
  test(`the screen can ${decision} a held permission request`, async () => {
    const { bridge, base, post } = await start();
    const closeScreen = await openScreen(base);
    try {
      const hook = post('/hooks', { hook_event_name: 'PermissionRequest', session_id: 's1', cwd: '/w/app', tool_name: 'Bash', tool_input: { command: 'git push' } });
      await wait(60);
      const s = bridge.state.snapshot().sessions[0];
      assert.equal(s.status, 'waiting');
      assert.equal(s.approval.inTerminal, false);
      assert.equal(s.approval.detail, 'git push');

      const r = await post(`/api/approvals/${s.approval.id}`, { decision });
      assert.equal(r.status, 200);
      const out = await (await hook).json();
      assert.equal(out.hookSpecificOutput.hookEventName, 'PermissionRequest');
      assert.equal(out.hookSpecificOutput.decision.behavior, decision);
      assert.equal(bridge.state.snapshot().sessions[0].status, 'working');
      assert.equal((await post(`/api/approvals/${s.approval.id}`, { decision })).status, 404);
    } finally {
      closeScreen();
      await bridge.close();
    }
  });
}

test('"ask in terminal" and the hold timeout both hand the question back', async () => {
  const { bridge, base, post } = await start({ holdSeconds: 0.15 });
  const closeScreen = await openScreen(base);
  try {
    const first = post('/hooks', { hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Write', tool_input: { file_path: '/w/app/a.txt' } });
    await wait(40);
    const id = bridge.state.snapshot().sessions[0].approval.id;
    await post(`/api/approvals/${id}`, { decision: 'terminal' });
    assert.deepEqual(await (await first).json(), {});
    assert.equal(bridge.state.snapshot().sessions[0].approval.inTerminal, true);

    const second = await post('/hooks', { hook_event_name: 'PermissionRequest', session_id: 's2', tool_name: 'Bash', tool_input: { command: 'ls' } });
    assert.deepEqual(await second.json(), {});
  } finally {
    closeScreen();
    await bridge.close();
  }
});

test('ended sessions are pruned', () => {
  let t = 1000;
  const state = new RelayState({ now: () => t });
  state.apply({ hook_event_name: 'SessionStart', session_id: 'a', cwd: '/x/y' });
  state.apply({ hook_event_name: 'SessionEnd', session_id: 'a' });
  state.prune();
  assert.equal(state.snapshot().sessions.length, 1);
  t += 60_000;
  state.prune();
  assert.equal(state.snapshot().sessions.length, 0);
});

test('tool descriptions are readable', () => {
  assert.deepEqual(describeTool('mcp__github__create_issue', {}), { label: 'github', detail: 'create_issue', verb: 'Wants to call' });
  assert.equal(describeTool('Edit', { file_path: 'C:\\src\\a.ts' }).detail, 'C:\\src\\a.ts');
});

test('hook install is idempotent and uninstall leaves other hooks alone', () => {
  const mine = { hooks: [{ type: 'command', command: 'echo hi' }] };
  const settings = { model: 'x', hooks: { Stop: [mine] } };
  const opts = { port: 4517, token: TOKEN, holdSeconds: 90 };
  hooks.merge(settings, opts);
  hooks.merge(settings, opts);
  assert.equal(settings.hooks.Stop.length, 2);
  assert.equal(settings.hooks.PermissionRequest.length, 1);
  assert.equal(settings.hooks.PermissionRequest[0].hooks[0].timeout, 105);
  hooks.strip(settings);
  assert.deepEqual(settings, { model: 'x', hooks: { Stop: [mine] } });
});

test('the Windows autostart launcher quotes paths with spaces', () => {
  const { script } = require('../bridge/autostart');
  const out = script('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\me\\edge relay\\bridge\\cli.js');
  assert.equal(out.trim(), 'CreateObject("WScript.Shell").Run """C:\\Program Files\\nodejs\\node.exe"" ""C:\\Users\\me\\edge relay\\bridge\\cli.js"" start", 0, False');
});

// fetch cannot set the Host header, so these go through http.request.
function raw(base, path, { method = 'GET', headers = {}, body } = {}) {
  const http = require('node:http');
  const u = new URL(base + path);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, method, headers, setHost: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('with network access on, another machine gets in only with the pairing code', async () => {
  const { bridge, base } = await start({ lan: true });
  try {
    const far = { Host: 'edge-pc.local:4517' };
    assert.equal(await raw(base, '/api/state', { headers: far }), 401);
    // A page served to another machine is not trusted by origin alone.
    assert.equal(await raw(base, '/api/state', { headers: { ...far, Origin: 'http://edge-pc.local:4517' } }), 401);
    const status = await raw(base, '/hooks', {
      method: 'POST',
      headers: { ...far, 'Content-Type': 'application/json', 'X-Edge-Relay-Token': TOKEN, 'X-Edge-Relay-Machine': 'mac-mini' },
      body: { hook_event_name: 'UserPromptSubmit', session_id: 'm1', cwd: '/Users/me/app', prompt: 'hi' },
    });
    assert.equal(status, 200);
    assert.equal(bridge.state.snapshot().sessions[0].machine, 'mac-mini');
  } finally {
    await bridge.close();
  }
});

test('without network access, a request under another host name is refused', async () => {
  const { bridge, base } = await start();
  try {
    assert.equal(await raw(base, '/health', { headers: { Host: 'edge-pc.local:4517' } }), 403);
    assert.equal(await raw(base, '/health', { headers: { Host: 'localhost:4517' } }), 200);
  } finally {
    await bridge.close();
  }
});

test('hooks can point at a bridge on another computer', () => {
  const settings = hooks.merge({}, { port: 4517, token: TOKEN, holdSeconds: 90, host: '192.168.1.20', machine: 'mac-mini' });
  const h = settings.hooks.Stop[0].hooks[0];
  assert.equal(h.url, 'http://192.168.1.20:4517/hooks?source=edge-relay');
  assert.equal(h.headers['X-Edge-Relay-Machine'], 'mac-mini');
});
