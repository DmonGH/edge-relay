#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBridge } = require('./server');
const hooks = require('./hooks');

const CONFIG_DIR = path.join(os.homedir(), '.edge-relay');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no look-alikes

function newCode() {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {}
  if (!cfg.token) {
    cfg.token = newCode();
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  }
  return cfg;
}

function pretty(code) {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function flag(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : fallback;
}

async function main() {
  const cmd = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'start';
  const cfg = loadConfig();
  const port = Number(flag('port', process.env.EDGE_RELAY_PORT || cfg.port || 4517));
  const holdSeconds = Number(flag('hold', process.env.EDGE_RELAY_HOLD || cfg.holdSeconds || 90));

  if (cmd === 'install-hooks') {
    const file = hooks.install({ port, token: cfg.token, holdSeconds });
    console.log(`Added Edge Relay hooks to ${file}`);
    console.log(`A copy of the previous file is at ${file}.edge-relay.bak`);
    console.log('Start a new Claude Code session for them to take effect.');
    return;
  }
  if (cmd === 'uninstall-hooks') {
    console.log(`Removed Edge Relay hooks from ${hooks.uninstall()}`);
    return;
  }
  if (cmd === 'autostart' || cmd === 'no-autostart') {
    const autostart = require('./autostart');
    try {
      const file = cmd === 'autostart' ? autostart.enable() : autostart.disable();
      console.log(cmd === 'autostart' ? `The bridge will start when you sign in (${file})` : `Removed ${file}`);
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === 'code') {
    console.log(pretty(cfg.token));
    return;
  }
  if (cmd !== 'start') {
    console.log('Usage: edge-relay [start|install-hooks|uninstall-hooks|autostart|no-autostart|code] [--port=4517] [--hold=90]');
    process.exitCode = 1;
    return;
  }

  const bridge = createBridge({ port, token: cfg.token, holdSeconds, log: (m) => console.log(m) });
  try {
    await bridge.listen();
  } catch (e) {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Is Edge Relay already running?` : e.message);
    process.exitCode = 1;
    return;
  }
  console.log('');
  console.log('  Edge Relay bridge is running');
  console.log(`  Screen        http://localhost:${port}/`);
  console.log(`  Pairing code  ${pretty(cfg.token)}   (enter it in the widget settings in iCUE)`);
  console.log(`  Approvals     held on the screen for up to ${holdSeconds}s, then handed to the terminal`);
  console.log('');
  const stop = () => bridge.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main();
