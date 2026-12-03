'use strict';
// Adds or removes the Edge Relay hook entries in Claude Code's user settings.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// SessionStart is left out: Claude Code does not run HTTP hooks for it. A session shows up with its first message.
const EVENTS = [
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SubagentStart',
  'SubagentStop',
];

const MARK = '/hooks?source=edge-relay';

function settingsPath() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(dir, 'settings.json');
}

function hookEntry(event, { port, token, holdSeconds, host = 'localhost', machine = os.hostname() }) {
  return {
    hooks: [
      {
        type: 'http',
        url: `http://${host}:${port}${MARK}`,
        headers: { 'X-Edge-Relay-Token': token, 'X-Edge-Relay-Machine': machine },
        // The bridge answers within holdSeconds. Everything else returns at once.
        timeout: event === 'PermissionRequest' ? holdSeconds + 15 : 5,
      },
    ],
  };
}

function isOurs(group) {
  return !!(group && Array.isArray(group.hooks) && group.hooks.some((h) => h && typeof h.url === 'string' && h.url.includes(MARK)));
}

function strip(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings;
  for (const event of Object.keys(settings.hooks)) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  return settings;
}

function merge(settings, opts) {
  strip(settings);
  settings.hooks = settings.hooks || {};
  for (const event of EVENTS) {
    settings.hooks[event] = [...(settings.hooks[event] || []), hookEntry(event, opts)];
  }
  return settings;
}

function read(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function write(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.edge-relay.bak');
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

function install(opts, file = settingsPath()) {
  write(file, merge(read(file), opts));
  return file;
}

function uninstall(file = settingsPath()) {
  if (!fs.existsSync(file)) return file;
  write(file, strip(read(file)));
  return file;
}

/** Whether this computer's Claude Code settings already carry our hooks. */
function installed(file = settingsPath()) {
  try {
    const hooksBlock = read(file).hooks || {};
    return Object.values(hooksBlock).some((groups) => Array.isArray(groups) && groups.some(isOurs));
  } catch {
    return false;
  }
}

module.exports = {
  installed, EVENTS, install, uninstall, merge, strip, settingsPath };
