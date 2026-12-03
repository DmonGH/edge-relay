#!/usr/bin/env node
// Turns a signed installer into the files of a GitHub release: the installer under a fixed name,
// and latest.json, which installed copies of the app read to find and verify the update.
//
//   node scripts/release-files.js <folder with the installer> <output folder> <tag> <owner/repo>
//
// Refuses to continue when the tag is not the app's version, or when the installer was signed
// with a different key than the one the app trusts: such a release would be ignored by every copy.
'use strict';
const fs = require('fs');
const path = require('path');

const INSTALLER = 'Edge-Relay-setup.exe';

// Both the public key and a signature are base64 of a two-line minisign file whose second line is
// base64 of: 2 bytes of algorithm, 8 bytes of key id, then the key or signature itself.
function keyId(wrapped) {
  const lines = Buffer.from(String(wrapped).trim(), 'base64').toString('utf8').split(/\r?\n/);
  const body = Buffer.from(lines[1] || '', 'base64');
  if (body.length < 10) throw new Error('not a minisign key or signature');
  return body.subarray(2, 10).toString('hex');
}

function prepare({ from, out, tag, repo, config, now }) {
  const version = String(config.version);
  if (tag !== 'v' + version) throw new Error(`The tag ${tag} does not match the app's version ${version}.`);
  const files = fs.readdirSync(from);
  const exe = files.filter((f) => f.endsWith('.exe'));
  if (exe.length !== 1) throw new Error(`Expected one installer in ${from}, found ${exe.length}.`);
  if (!exe[0].includes(version)) throw new Error(`The installer ${exe[0]} is not version ${version}.`);
  const sigFile = path.join(from, exe[0] + '.sig');
  if (!fs.existsSync(sigFile)) throw new Error('The installer has no update signature. Is the signing key set?');
  const signature = fs.readFileSync(sigFile, 'utf8').trim();
  const trusted = keyId(config.plugins.updater.pubkey);
  const used = keyId(signature);
  if (trusted !== used) throw new Error(`The installer was signed with key ${used}, but the app trusts key ${trusted}.`);

  fs.mkdirSync(out, { recursive: true });
  fs.copyFileSync(path.join(from, exe[0]), path.join(out, INSTALLER));
  const latest = {
    version,
    notes: `Edge Relay ${version}`,
    pub_date: (now || new Date()).toISOString(),
    platforms: {
      'windows-x86_64': { signature, url: `https://github.com/${repo}/releases/download/${tag}/${INSTALLER}` },
    },
  };
  fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(latest, null, 2) + '\n');
  fs.writeFileSync(
    path.join(out, 'notes.md'),
    `Download **${INSTALLER}** below and run it. Copies of Edge Relay from 0.6.0 on install this version by themselves.\n`
  );
  return latest;
}

module.exports = { prepare, keyId };

if (require.main === module) {
  const [from, out, tag, repo] = process.argv.slice(2);
  if (!from || !out || !tag || !repo) {
    console.error('usage: release-files.js <installer folder> <output folder> <tag> <owner/repo>');
    process.exit(2);
  }
  try {
    const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'src-tauri', 'tauri.conf.json'), 'utf8'));
    const latest = prepare({ from, out, tag, repo, config });
    console.log(`Release files for ${latest.version} are in ${out}.`);
  } catch (e) {
    console.error('::error::' + e.message);
    process.exit(1);
  }
}
