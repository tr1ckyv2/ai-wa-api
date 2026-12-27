// Optional local admin panel: status, chats, logs and config editing over HTTP.
// It listens only on 127.0.0.1 and every /api request needs the adminToken as a Bearer token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 512 * 1024;

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function tokenMatches(header, token) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  if (!m) return false;
  const given = crypto.createHash('sha256').update(m[1]).digest();
  const expected = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(given, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Request body is too large.');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return 'Config must be a JSON object.';
  for (const key of ['model', 'serverUrl', 'adminToken']) {
    if (key in cfg && typeof cfg[key] !== 'string') return `"${key}" must be a string.`;
  }
  for (const key of ['model', 'serverUrl']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) return `"${key}" is required and must be a non-empty string.`;
  }
  if ('owner' in cfg && (!cfg.owner || typeof cfg.owner !== 'object' || Array.isArray(cfg.owner))) {
    return '"owner" must be an object.';
  }
  for (const key of ['allowedIds', 'opIds', 'opChatIds']) {
    if (key in cfg && !Array.isArray(cfg[key])) return `"${key}" must be an array.`;
  }
  for (const key of ['adminEnabled', 'enablePcTools', 'replyInGroups', 'replyToSelfChat']) {
    if (key in cfg && typeof cfg[key] !== 'boolean') return `"${key}" must be true or false.`;
  }
  if ('adminPort' in cfg && !(Number.isInteger(cfg.adminPort) && cfg.adminPort >= 0 && cfg.adminPort <= 65535)) {
    return '"adminPort" must be an integer between 0 and 65535.';
  }
  if (cfg.adminEnabled === true && !String(cfg.adminToken || '').trim()) {
    return '"adminToken" is required when "adminEnabled" is true.';
  }
  return '';
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ai-wa-api admin</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #f4f6f8; color: #17212b; }
  main { max-width: 980px; margin: 0 auto; padding: 24px 16px 48px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  h1 { font-size: 22px; margin: 0; }
  h2 { font-size: 16px; margin: 0 0 12px; }
  section { background: #fff; border: 1px solid #dbe2ea; border-radius: 10px; padding: 16px; }
  nav { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
  button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid #b8c4d2; background: #fff; color: #17212b; cursor: pointer; }
  button:hover { background: #eef3f8; }
  button.primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
  button.primary:hover { background: #1a5fd0; }
  button.active { background: #17212b; border-color: #17212b; color: #fff; }
  button.small { padding: 4px 10px; font-size: 13px; }
  button.danger { border-color: #e3a8a8; color: #b42318; }
  button.danger:hover { background: #fff1f0; }
  button.danger.confirm { background: #b42318; border-color: #b42318; color: #fff; }
  input[type=password] { font: inherit; padding: 9px 10px; border-radius: 8px; border: 1px solid #b8c4d2; min-width: 260px; }
  form { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  code { background: #eef3f8; padding: 1px 5px; border-radius: 4px; font-size: 0.92em; }
  .muted { color: #5b6b7d; font-size: 13px; }
  .error { color: #b42318; min-height: 1.2em; margin: 10px 0 0; }
  .ok { color: #067647; min-height: 1.2em; margin: 10px 0 0; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e6ecf2; vertical-align: top; }
  th { color: #5b6b7d; font-weight: 600; }
  td:first-child { white-space: nowrap; }
  pre { margin: 0; padding: 12px; background: #0f1720; color: #d7e2ee; border-radius: 8px; overflow: auto; max-height: 520px; font-size: 12px; line-height: 1.45; }
  textarea { width: 100%; min-height: 420px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; line-height: 1.45; padding: 12px; border-radius: 8px; border: 1px solid #b8c4d2; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  .header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<main>
  <header>
    <h1>ai-wa-api admin</h1>
    <div class="header-actions">
      <button id="restart" class="hidden danger" type="button">Restart bot</button>
      <button id="logout" class="hidden" type="button">Log out</button>
    </div>
  </header>

  <section id="login">
    <h2>Log in</h2>
    <p class="muted">Enter the <code>adminToken</code> value from <code>config.json</code>. The panel listens only on 127.0.0.1.</p>
    <form id="login-form">
      <input id="token" type="password" placeholder="Admin token" autocomplete="current-password" required>
      <button type="submit" class="primary">Log in</button>
    </form>
    <p id="login-error" class="error"></p>
  </section>

  <section id="panel" class="hidden">
    <nav id="tabs">
      <button type="button" data-tab="status" class="active">Status</button>
      <button type="button" data-tab="chats">Chats</button>
      <button type="button" data-tab="logs">Logs</button>
      <button type="button" data-tab="settings">Settings</button>
    </nav>
    <p id="restart-status" class="muted"></p>

    <div id="view-status">
      <h2>Status</h2>
      <table><tbody id="status-body"></tbody></table>
      <p class="muted" id="status-note"></p>
    </div>

    <div id="view-chats" class="hidden">
      <h2>Chats</h2>
      <p class="muted">List from <code>memory.json</code> and <code>arsiv.json</code>. <strong>Clear memory</strong> deletes the chat's recent memory, archive, summary and cached slot after you confirm with a second click.</p>
      <table>
        <thead><tr><th>Chat</th><th>Recent</th><th>Archive</th><th>Last message</th><th>Actions</th></tr></thead>
        <tbody id="chats-body"></tbody>
      </table>
      <p class="muted" id="chats-note"></p>
    </div>

    <div id="view-logs" class="hidden">
      <h2>Logs</h2>
      <div class="row">
        <button type="button" id="logs-refresh">Refresh</button>
        <span class="muted">Last 200 lines of <code>bot.log</code>; refreshes automatically.</span>
      </div>
      <pre id="logs-output"></pre>
    </div>

    <div id="view-settings" class="hidden">
      <h2>Settings</h2>
      <p class="muted">Edit <code>config.json</code> and save. A backup is written to <code>config.json.bak</code>. Then click <strong>Restart bot</strong> at the top to apply changes.</p>
      <div class="row">
        <button type="button" id="settings-reload">Reload</button>
        <button type="button" id="settings-save" class="primary">Save</button>
      </div>
      <textarea id="settings-text" spellcheck="false"></textarea>
      <p id="settings-message" class="muted"></p>
    </div>
  </section>
</main>
<script>
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var token = sessionStorage.getItem('adminToken') || '';
  var currentTab = 'status';
  var timer = null;
  var clearArmedJid = null;
  var restartArmed = false;
  var restarting = false;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function resetRestartButton() {
    restartArmed = false;
    var btn = $('restart');
    btn.textContent = 'Restart bot';
    btn.classList.remove('confirm');
    btn.disabled = false;
  }

  function showLogin(message) {
    token = '';
    clearArmedJid = null;
    restarting = false;
    resetRestartButton();
    $('restart-status').textContent = '';
    sessionStorage.removeItem('adminToken');
    $('panel').classList.add('hidden');
    $('restart').classList.add('hidden');
    $('logout').classList.add('hidden');
    $('login').classList.remove('hidden');
    $('login-error').textContent = message || '';
    if (timer) { clearInterval(timer); timer = null; }
  }

  function showPanel() {
    $('login').classList.add('hidden');
    $('panel').classList.remove('hidden');
    $('restart').classList.remove('hidden');
    $('logout').classList.remove('hidden');
    $('login-error').textContent = '';
    if (!timer) timer = setInterval(refreshCurrent, 4000);
  }

  async function api(path, options) {
    var opts = options || {};
    var headers = Object.assign({}, opts.headers || {}, { Authorization: 'Bearer ' + token });
    if (opts.body) headers['Content-Type'] = 'application/json';
    var res = await fetch(path, Object.assign({}, opts, { headers: headers }));
    var data = {};
    try { data = await res.json(); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status }; }
    if (res.status === 401) {
      showLogin('Token is not valid.');
      throw new Error('unauthorized');
    }
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function rows(target, items) {
    $(target).innerHTML = items.map(function (row) {
      return '<tr><td>' + esc(row[0]) + '</td><td>' + esc(row[1]) + '</td></tr>';
    }).join('');
  }

  async function refreshStatus() {
    var data = await api('/api/status');
    var s = data.status || {};
    rows('status-body', [
      ['WhatsApp', s.whatsappConnected ? 'connected' : 'not connected'],
      ['Account', s.whatsappAccount || '-'],
      ['Model', s.model || '-'],
      ['llama-server', s.serverUrl || '-'],
      ['Model ready', s.modelReady ? 'yes' : 'no'],
      ['Active slot', s.activeSlot || '-'],
      ['Queued messages', s.queuedMessages],
      ['PC tools', s.pcToolsEnabled ? 'on' : 'off'],
      ['Reply in groups', s.replyInGroups ? 'on' : 'off'],
      ['Chats in memory / archive', (s.memoryChats || 0) + ' / ' + (s.archiveChats || 0)],
      ['Uptime', s.uptimeSeconds + ' s']
    ]);
    $('status-note').textContent = 'Updated ' + new Date().toLocaleTimeString();
  }

  async function refreshChats() {
    var data = await api('/api/chats');
    var chats = data.chats || [];
    if (!chats.length) {
      rows('chats-body', []);
      $('chats-note').textContent = 'No chat history yet.';
      return;
    }
    $('chats-body').innerHTML = chats.map(function (c) {
      var last = c.lastMessage ? ((c.lastRole === 'assistant' ? 'Assistant: ' : 'User: ') + c.lastMessage) : '-';
      return '<tr><td>' + esc(c.jid) + '</td><td>' + esc(c.recent) + '</td><td>' + esc(c.archived) + '</td><td>' + esc(last) + '</td><td><button type="button" class="small danger" data-clear="' + esc(c.jid) + '">Clear memory</button></td></tr>';
    }).join('');
    $('chats-note').textContent = chats.length + ' chat(s).';
  }

  async function refreshLogs() {
    var data = await api('/api/logs?lines=200');
    $('logs-output').textContent = (data.lines || []).join('\\n') || '(no log lines yet)';
  }

  async function loadSettings() {
    var data = await api('/api/config');
    $('settings-text').value = JSON.stringify(data.config, null, 2);
    $('settings-message').textContent = 'Loaded ' + (data.path || 'config.json') + '.';
    $('settings-message').className = 'muted';
  }

  async function saveSettings() {
    var msg = $('settings-message');
    var parsed;
    try { parsed = JSON.parse($('settings-text').value); }
    catch (e) { msg.textContent = 'Invalid JSON: ' + e.message; msg.className = 'error'; return; }
    try {
      await api('/api/config', { method: 'PUT', body: JSON.stringify(parsed) });
      msg.textContent = 'Saved. Click Restart bot at the top to apply the changes.';
      msg.className = 'ok';
    } catch (e) {
      msg.textContent = 'Could not save: ' + e.message;
      msg.className = 'error';
    }
  }

  async function refreshCurrent() {
    if ($('panel').classList.contains('hidden') || restarting) return;
    try {
      if (currentTab === 'status') await refreshStatus();
      else if (currentTab === 'chats') {
        if (!clearArmedJid) await refreshChats();
      } else if (currentTab === 'logs') await refreshLogs();
    } catch (e) { /* api() handles auth errors */ }
  }

  function selectTab(name) {
    clearArmedJid = null;
    currentTab = name;
    Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === name);
    });
    ['status', 'chats', 'logs', 'settings'].forEach(function (view) {
      $('view-' + view).classList.toggle('hidden', view !== name);
    });
    if (name === 'settings') {
      loadSettings().catch(function (e) {
        $('settings-message').textContent = e.message;
        $('settings-message').className = 'error';
      });
    } else {
      refreshCurrent();
    }
  }

  $('login-form').addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var value = $('token').value.trim();
    if (!value) return;
    token = value;
    try {
      await api('/api/status');
      sessionStorage.setItem('adminToken', token);
      showPanel();
      selectTab('status');
    } catch (e) {
      if (e.message !== 'unauthorized') showLogin(e.message);
    }
  });

  $('logout').addEventListener('click', function () { showLogin(''); });
  $('restart').addEventListener('click', async function () {
    if (restarting) return;
    if (!restartArmed) {
      restartArmed = true;
      $('restart').textContent = 'Confirm restart';
      $('restart').classList.add('confirm');
      $('restart-status').textContent = 'Click "Confirm restart" again to restart the bot.';
      return;
    }
    restarting = true;
    $('restart').disabled = true;
    $('restart').textContent = 'Restarting...';
    $('restart-status').textContent = 'Restarting the bot... waiting for it to come back.';
    try {
      await api('/api/restart', { method: 'POST' });
    } catch (e) {
      if (e.message === 'unauthorized') return;
      restarting = false;
      resetRestartButton();
      $('restart-status').textContent = 'Could not restart: ' + e.message;
      return;
    }
    var back = false;
    for (var i = 0; i < 60; i++) {
      await new Promise(function (resolve) { setTimeout(resolve, 1000); });
      try {
        await api('/api/status');
        back = true;
        break;
      } catch (e) {
        if (e.message === 'unauthorized') return;
      }
    }
    restarting = false;
    resetRestartButton();
    if (back) {
      $('restart-status').textContent = 'Bot restarted.';
      refreshCurrent();
    } else {
      $('restart-status').textContent = 'The bot did not come back in 60 seconds. Check bot.log.';
    }
  });
  $('tabs').addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-tab]') : null;
    if (btn) selectTab(btn.getAttribute('data-tab'));
  });
  $('chats-body').addEventListener('click', async function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-clear]') : null;
    if (!btn) return;
    var jid = btn.getAttribute('data-clear');
    var note = $('chats-note');
    if (btn.getAttribute('data-armed') !== '1') {
      clearArmedJid = jid;
      btn.setAttribute('data-armed', '1');
      btn.textContent = 'Confirm delete';
      btn.classList.add('confirm');
      note.textContent = 'Click "Confirm delete" again to delete the memory and archive of ' + jid + '.';
      return;
    }
    clearArmedJid = null;
    btn.disabled = true;
    try {
      await api('/api/chats/' + encodeURIComponent(jid), { method: 'DELETE' });
      await refreshChats();
      $('chats-note').textContent = 'Memory and archive deleted for ' + jid + '.';
    } catch (e) {
      note.textContent = 'Could not clear: ' + e.message;
      btn.disabled = false;
    }
  });
  $('logs-refresh').addEventListener('click', function () { refreshLogs().catch(function () {}); });
  $('settings-reload').addEventListener('click', function () {
    loadSettings().catch(function (e) {
      $('settings-message').textContent = e.message;
      $('settings-message').className = 'error';
    });
  });
  $('settings-save').addEventListener('click', function () { saveSettings(); });

  if (token) {
    api('/api/status').then(function () {
      showPanel();
      selectTab('status');
    }).catch(function (e) {
      if (e.message !== 'unauthorized') showLogin('');
    });
  }
})();
</script>
</body>
</html>`;

export function startAdminServer({
  port = 8787,
  token,
  configPath,
  logFile,
  getStatus = () => ({}),
  getChats = () => [],
  clearChat,
  restartBot,
  onLog = () => {},
} = {}) {
  const tokenValue = String(token || '').trim();
  if (!tokenValue) throw new Error('adminToken is empty');
  if (!configPath) throw new Error('configPath is required');

  const server = http.createServer(async (req, res) => {
    try {
      // Accept only local host names; this blocks DNS rebinding from web pages.
      const host = String(req.headers.host || '');
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden host.' });
        return;
      }
      const url = new URL(req.url || '/', `http://${HOST}`);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
        });
        res.end(PAGE);
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: 'Not found.' });
        return;
      }
      if (!tokenMatches(req.headers.authorization, tokenValue)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized.' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }

      if (url.pathname === '/api/status' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, status: getStatus() || {} });
        return;
      }
      if (url.pathname === '/api/chats' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, chats: getChats() || [] });
        return;
      }
      if (url.pathname.startsWith('/api/chats/') && req.method === 'DELETE') {
        if (typeof clearChat !== 'function') {
          sendJson(res, 501, { ok: false, error: 'Clearing chat memory is not available.' });
          return;
        }
        let jid = '';
        try {
          jid = decodeURIComponent(url.pathname.slice('/api/chats/'.length));
        } catch {}
        if (!jid || jid.length > 120 || !/^[A-Za-z0-9@._:-]+$/.test(jid)) {
          sendJson(res, 400, { ok: false, error: 'Invalid chat ID.' });
          return;
        }
        await clearChat(jid);
        sendJson(res, 200, { ok: true, jid });
        return;
      }
      if (url.pathname === '/api/logs' && req.method === 'GET') {
        const wanted = Number(url.searchParams.get('lines') || 200);
        const count = Number.isInteger(wanted) ? Math.min(500, Math.max(1, wanted)) : 200;
        let lines = [];
        try {
          lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/);
          if (lines.length && lines[lines.length - 1] === '') lines.pop();
        } catch {}
        sendJson(res, 200, { ok: true, lines: lines.slice(-count) });
        return;
      }
      if (url.pathname === '/api/config' && req.method === 'GET') {
        const text = fs.readFileSync(configPath, 'utf8');
        sendJson(res, 200, { ok: true, path: path.basename(configPath), config: JSON.parse(text) });
        return;
      }
      if (url.pathname === '/api/config' && req.method === 'PUT') {
        const raw = await readBody(req);
        let cfg;
        try {
          cfg = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Body is not valid JSON.' });
          return;
        }
        const problem = validateConfig(cfg);
        if (problem) {
          sendJson(res, 400, { ok: false, error: problem });
          return;
        }
        try {
          if (fs.existsSync(configPath)) fs.copyFileSync(configPath, `${configPath}.bak`);
        } catch {}
        fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
        onLog('logs.adminConfigSaved');
        sendJson(res, 200, { ok: true, restartRequired: true });
        return;
      }
      if (url.pathname === '/api/restart' && req.method === 'POST') {
        if (typeof restartBot !== 'function') {
          sendJson(res, 501, { ok: false, error: 'Restarting is not available.' });
          return;
        }
        sendJson(res, 200, { ok: true, restarting: true });
        setImmediate(() => {
          Promise.resolve()
            .then(() => restartBot())
            .catch((e) => onLog('logs.adminError', { error: e?.message || e }));
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 500, { ok: false, error: e?.message || 'Server error.' });
      else res.end();
    }
  });

  const ready = new Promise((resolve, reject) => {
    server.once('error', (e) => {
      onLog('logs.adminError', { error: e?.message || e });
      reject(e);
    });
    server.listen(port, HOST, () => {
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : port;
      onLog('logs.adminReady', { port: actualPort });
      resolve(actualPort);
    });
  });
  ready.catch(() => {});

  return {
    server,
    ready,
    get port() {
      const addr = server.address();
      return addr && typeof addr === 'object' ? addr.port : 0;
    },
    stop: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
