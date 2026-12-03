'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepare, keyId } = require('../scripts/release-files.js');

// A stand-in for a minisign public key or signature carrying the given key id.
function wrapped(id, comment) {
  const body = Buffer.concat([Buffer.from('Ed'), Buffer.from(id, 'hex'), Buffer.alloc(32, 7)]);
  return Buffer.from(`untrusted comment: ${comment}\n${body.toString('base64')}\n`).toString('base64');
}

function setup(sigId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-release-'));
  const from = path.join(dir, 'in');
  fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'Edge Relay_1.2.3_x64-setup.exe'), 'installer');
  if (sigId) fs.writeFileSync(path.join(from, 'Edge Relay_1.2.3_x64-setup.exe.sig'), wrapped(sigId, 'signature'));
  const config = { version: '1.2.3', plugins: { updater: { pubkey: wrapped('0102030405060708', 'public key') } } };
  return { from, out: path.join(dir, 'out'), config, repo: 'someone/edge-relay' };
}

test('release files name the installer and carry its signature', () => {
  const s = setup('0102030405060708');
  const latest = prepare({ ...s, tag: 'v1.2.3', now: new Date('2026-01-02T03:04:05Z') });
  assert.equal(latest.version, '1.2.3');
  assert.equal(latest.platforms['windows-x86_64'].url, 'https://github.com/someone/edge-relay/releases/download/v1.2.3/Edge-Relay-setup.exe');
  assert.equal(keyId(latest.platforms['windows-x86_64'].signature), '0102030405060708');
  assert.deepEqual(fs.readdirSync(s.out).sort(), ['Edge-Relay-setup.exe', 'latest.json', 'notes.md']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.out, 'latest.json'), 'utf8')), latest);
});

test('a release is refused when it could not update anyone', () => {
  assert.throws(() => prepare({ ...setup('0102030405060708'), tag: 'v1.2.4' }), /does not match/);
  assert.throws(() => prepare({ ...setup(''), tag: 'v1.2.3' }), /no update signature/);
  assert.throws(() => prepare({ ...setup('ffffffffffffffff'), tag: 'v1.2.3' }), /app trusts key/);
});

test('the app is set up to update from signed GitHub releases', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const up = config.plugins.updater;
  assert.match(keyId(up.pubkey), /^[0-9a-f]{16}$/);
  assert.deepEqual(up.endpoints, ['https://github.com/DmonGH/edge-relay/releases/latest/download/latest.json']);
  const cargo = fs.readFileSync(path.join(__dirname, '..', 'app', 'src-tauri', 'Cargo.toml'), 'utf8');
  assert.match(cargo, new RegExp(`^version = "${config.version.replace(/\./g, '\\.')}"`, 'm'), 'Cargo.toml and tauri.conf.json agree on the version');
});
