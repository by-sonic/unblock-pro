'use strict';

// Remembers the pf changes of the running session on disk.
//
// pf lives in the kernel: our UDP rules and the enable token outlive the app.
// They used to be tracked in memory only, so after a crash or a forced quit the
// next launch did not know about them, and UDP 443 with the Discord voice ports
// stayed blocked for the whole Mac until a reboot, VPN clients included.
//
// A reboot does clear pf, hence the boot id: a record from an earlier boot has
// nothing left to undo and must not cost the user a password dialog.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function currentBootId() {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8', stdio: 'pipe', timeout: 2000
    }).trim();
  } catch (e) {
    return '';
  }
}

// The token ends up in a root command, so nothing but digits may come back.
function validToken(token) {
  return token === null || (typeof token === 'string' && /^\d+$/.test(token));
}

function createPfSession(filePath, { bootId = currentBootId } = {}) {
  return {
    // Failing to write must not stop a connection: the normal disconnect does
    // not need this file.
    save({ rules, token }) {
      try {
        if (!rules && token === null) {
          fs.rmSync(filePath, { force: true });
          return;
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify({ boot: bootId(), rules: rules === true, token }), { mode: 0o600 });
      } catch (e) {}
    },
    load() {
      try {
        const record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!record || !record.boot || record.boot !== bootId()) return null;
        if (typeof record.rules !== 'boolean' || !validToken(record.token)) return null;
        return { rules: record.rules, token: record.token };
      } catch (e) {
        return null;
      }
    }
  };
}

module.exports = { createPfSession, currentBootId };
