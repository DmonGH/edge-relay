'use strict';
// The session logic lives with the widget so its demo mode can reuse it.
const crypto = require('node:crypto');
const core = require('../widget/scripts/core.js');

class RelayState extends core.RelayState {
  constructor(opts = {}) {
    // Approval ids act as one-time secrets, so the bridge uses strong random ids.
    super({ newId: () => crypto.randomUUID(), ...opts });
  }
}

module.exports = { ...core, RelayState };
