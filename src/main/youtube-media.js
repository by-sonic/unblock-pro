'use strict';

const https = require('node:https');
const { execFile } = require('node:child_process');

// A fixed public watch page. No account, cookies, player API or playback token.
const WATCH_PAGE = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

// Do not fetch links from the page. Extract only a single CDN label and
// construct a fresh HTTPS URL with a constant origin suffix, port and path.
function mediaEndpoint(html) {
  const match = /https:\/\/(rr[0-9]{1,3}---sn-[a-z0-9-]{1,47}[a-z0-9])\.googlevideo\.com(?=[/"'])/i.exec(html);
  return match ? 'https://' + match[1].toLowerCase() + '.googlevideo.com/generate_204' : null;
}

function directRequest(url, seconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => request.destroy(new Error('timeout')), seconds * 1000);
    const finish = (value) => { clearTimeout(timer); resolve(value); };
    const request = https.get(url, {
      headers: { 'User-Agent': USER_AGENT }, family: 4, agent: false
    }, (response) => {
      let bytes = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { finish(null); response.destroy(); return; }
        chunks.push(chunk);
      });
      response.on('end', () => finish(response.complete
        ? { status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') } : null));
      response.on('close', () => finish(null));
      response.on('error', () => finish(null));
    });
    request.on('error', () => finish(null));
  });
}

function socksRequest(url, seconds, port) {
  return new Promise((resolve) => {
    // Never save a watch page with temporary signed URLs to disk or to logs.
    execFile('/usr/bin/curl', [
      '-q', '--silent', '--noproxy', '', '--socks5-hostname', '127.0.0.1:' + port,
      '--max-time', String(seconds), '--user-agent', USER_AGENT,
      '--write-out', '%{http_code}', url
    ], { timeout: (seconds + 1) * 1000, maxBuffer: MAX_BYTES + 3 }, (error, text) => {
      resolve(error ? null : { status: Number(text.slice(-3)), body: text.slice(0, -3) });
    });
  });
}

// Cache the endpoint only for this sweep. Each strategy must reach it on
// its own connection. A consent page or changed markup is inconclusive.
function createMediaProbe(request = (url, seconds, port) =>
  port ? socksRequest(url, seconds, port) : directRequest(url, seconds)) {
  let endpoint;
  // Avoid pinning a consent page to the whole sweep. Bound repeated page
  // downloads on networks where the address can never be discovered.
  let attemptsLeft = 3;
  // The watch page is ~1.35 MB, so it needs the time of a page download. The
  // CDN check after it is a bare handshake and keeps the short timeout.
  const probe = async ({ port, seconds, pageSeconds = seconds, shouldAbort }) => {
    if (shouldAbort()) return 'unknown';
    if (!endpoint && attemptsLeft > 0) {
      attemptsLeft--;
      const page = await request(WATCH_PAGE, pageSeconds, port);
      if (page?.status === 200) endpoint = mediaEndpoint(page.body);
    }
    if (!endpoint || shouldAbort()) return 'unknown';
    const response = await request(endpoint, seconds, port);
    return response?.status === 204 ? 'reachable' : 'failed';
  };
  probe.exhausted = () => !endpoint && attemptsLeft <= 0;
  return probe;
}

module.exports = { createMediaProbe, mediaEndpoint, WATCH_PAGE };
