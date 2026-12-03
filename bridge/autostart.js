'use strict';
// Windows only: start the bridge quietly when you sign in, by placing a small launcher in the Startup folder.

const fs = require('node:fs');
const path = require('node:path');

function startupFile() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('APPDATA is not set');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'edge-relay.vbs');
}

function script(nodePath, cliPath) {
  const q = (s) => '""' + s + '""';
  // Run hidden (0) and do not wait (False).
  return `CreateObject("WScript.Shell").Run "${q(nodePath)} ${q(cliPath)} start", 0, False\r\n`;
}

function enable() {
  if (process.platform !== 'win32') throw new Error('Autostart is only set up for Windows.');
  const file = startupFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, script(process.execPath, path.join(__dirname, 'cli.js')));
  return file;
}

function disable() {
  if (process.platform !== 'win32') throw new Error('Autostart is only set up for Windows.');
  const file = startupFile();
  if (fs.existsSync(file)) fs.unlinkSync(file);
  return file;
}

module.exports = { enable, disable, script };
