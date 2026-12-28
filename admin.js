// Optional local admin panel: performance, chats, memory, models, logs and config editing over HTTP.
// It listens on adminHost (127.0.0.1 by default) and every /api request needs adminToken (X-Admin-Token header, or Bearer token).
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 512 * 1024;

const ADMIN_MESSAGES = {
  en: {
    semanticUnavailable: 'Semantic search unavailable. Check the model and index status.',
    badBackup: 'Set backupIntervalHours to 0–168 and backupKeep to 1–90 (whole numbers).',
    backupFailed: 'Could not access or verify backups. Check available space and folder permissions.',
    badModel: 'Enter a name, an alias and a local HTTP(S) server URL without a path.',
    modelMissing: 'Profile not found.',
    modelLocked: 'Switch models before editing. Edit the default in Settings.',
    modelOffline: 'Cannot reach the model list on this server.',
    wrongAlias: 'The server does not list this alias.',
    invalidSearch: 'Enter a valid chat and a search under 257 characters.',
    forbiddenHost: 'Forbidden host.',
    notFound: 'Not found.',
    unauthorized: 'Unauthorized.',
    bodyTooLarge: 'Request body is too large.',
    invalidChatId: 'Invalid chat ID.',
    clearNotAvailable: 'Clearing chat memory is not available.',
    restartNotAvailable: 'Restarting is not available.',
    bodyNotJson: 'Body is not valid JSON.',
    serverError: 'Server error.',
    serverErrorDetail: 'Server error: {error}',
    configNotObject: 'Config must be a JSON object.',
    keyMustBeString: '"{key}" must be a string.',
    keyRequiredString: '"{key}" is required and must be a non-empty string.',
    ownerMustBeObject: '"owner" must be an object.',
    keyMustBeArray: '"{key}" must be an array.',
    keyMustBeBoolean: '"{key}" must be true or false.',
    adminPortInvalid: '"adminPort" must be an integer between 0 and 65535.',
    adminHostInvalid: '"adminHost" must be an IPv4 address (for example 127.0.0.1 or 192.168.1.198).',
    adminTokenRequired: '"adminToken" is required when "adminEnabled" is true.',
  },
  tr: {
    semanticUnavailable: 'Anlam araması kullanılamıyor. Model ve dizin durumunu kontrol edin.',
    badBackup: 'backupIntervalHours için 0–168, backupKeep için 1–90 arasında tam sayı girin.',
    backupFailed: 'Yedeklere erişilemedi veya doğrulama başarısız. Boş alanı ve klasör izinlerini kontrol edin.',
    badModel: 'Ad, model takma adı ve yol içermeyen yerel HTTP(S) sunucu adresi girin.',
    modelMissing: 'Profil bulunamadı.',
    modelLocked: 'Önce başka bir modele geçin. Varsayılan profili Ayarlar bölümünden düzenleyin.',
    modelOffline: 'Sunucunun model listesine ulaşılamadı.',
    wrongAlias: 'Bu takma ad sunucunun model listesinde yok.',
    invalidSearch: 'Geçerli bir sohbet ve en fazla 256 karakterlik bir arama girin.',
    forbiddenHost: 'Bu Host başlığına izin verilmiyor.',
    notFound: 'Bulunamadı.',
    unauthorized: 'Yetkisiz.',
    bodyTooLarge: 'İstek gövdesi çok büyük.',
    invalidChatId: 'Geçersiz sohbet kimliği.',
    clearNotAvailable: 'Sohbet hafızasını silme kullanılamıyor.',
    restartNotAvailable: 'Yeniden başlatma kullanılamıyor.',
    bodyNotJson: 'Gövde geçerli JSON değil.',
    serverError: 'Sunucu hatası.',
    serverErrorDetail: 'Sunucu hatası: {error}',
    configNotObject: 'Ayar bir JSON nesnesi olmalı.',
    keyMustBeString: '"{key}" bir metin olmalı.',
    keyRequiredString: '"{key}" gerekli ve boş olmayan bir metin olmalı.',
    ownerMustBeObject: '"owner" bir nesne olmalı.',
    keyMustBeArray: '"{key}" bir dizi olmalı.',
    keyMustBeBoolean: '"{key}" true veya false olmalı.',
    adminPortInvalid: '"adminPort" 0 ile 65535 arasında bir tam sayı olmalı.',
    adminHostInvalid: '"adminHost" bir IPv4 adresi olmalı (örneğin 127.0.0.1 veya 192.168.1.198).',
    adminTokenRequired: '"adminEnabled" true ise "adminToken" gerekli.',
  },
};

function adminText(lang, key, vars = {}) {
  const table = ADMIN_MESSAGES[lang] || ADMIN_MESSAGES.en;
  let text = table[key] || ADMIN_MESSAGES.en[key] || key;
  for (const [name, value] of Object.entries(vars)) {
    text = text.split(`{${name}}`).join(String(value ?? ''));
  }
  return text;
}

function requestLang(req) {
  const explicit = String(req.headers['x-admin-lang'] || '').trim().toLowerCase();
  if (explicit) return explicit.startsWith('tr') ? 'tr' : 'en';
  const header = String(req.headers['accept-language'] || '').toLowerCase();
  const first = header.split(',')[0].trim();
  if (first.startsWith('tr')) return 'tr';
  if (first) return 'en';
  return header.split(',').some((part) => part.trim().startsWith('tr')) ? 'tr' : 'en';
}

function sendApiError(res, status, lang, key, vars = {}, extraHeaders = {}) {
  const data = { ok: false, error: adminText(lang, key, vars), code: key };
  if (vars && Object.keys(vars).length) data.vars = vars;
  sendJson(res, status, data, extraHeaders);
}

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

// Read backwards until we have the requested tail and a complete first line.
// Decode once so a UTF-8 character or CRLF can span two blocks.
async function readLogTail(filename, count) {
  const file = await fs.promises.open(filename, 'r');
  try {
    let { size } = await file.stat();
    const blocks = [];
    let breaks = 0;
    while (size > 0 && breaks <= count) {
      const length = Math.min(size, 16 * 1024);
      size -= length;
      const block = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(block, 0, length, size);
      if (bytesRead !== length) break; // The file was truncated during the read.
      blocks.push(block);
      for (const byte of block) if (byte === 10) breaks++;
    }
    const lines = Buffer.concat(blocks.reverse()).toString('utf8').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-count);
  } finally {
    await file.close();
  }
}

function tokenEquals(given, token) {
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(a, b);
}

function tokenMatches(header, token) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  return Boolean(m) && tokenEquals(m[1], token);
}

// X-Admin-Token keeps the Authorization header free for a reverse proxy (for example ngrok Basic Auth).
function requestAuthorized(req, token) {
  const direct = req.headers['x-admin-token'];
  return direct ? tokenEquals(String(direct).trim(), token) : tokenMatches(req.headers.authorization, token);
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
        err.code = 'bodyTooLarge';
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
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { key: 'configNotObject' };
  for (const key of ['model', 'serverUrl', 'adminToken', 'adminHost']) {
    if (key in cfg && typeof cfg[key] !== 'string') return { key: 'keyMustBeString', vars: { key } };
  }
  if ('adminHost' in cfg && cfg.adminHost !== '') {
    const parts = cfg.adminHost.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) {
      return { key: 'adminHostInvalid' };
    }
  }
  for (const key of ['model', 'serverUrl']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) return { key: 'keyRequiredString', vars: { key } };
  }
  if ('owner' in cfg && (!cfg.owner || typeof cfg.owner !== 'object' || Array.isArray(cfg.owner))) {
    return { key: 'ownerMustBeObject' };
  }
  for (const key of ['allowedIds', 'opIds', 'opChatIds']) {
    if (key in cfg && !Array.isArray(cfg[key])) return { key: 'keyMustBeArray', vars: { key } };
  }
  for (const [key, min, max] of [['backupIntervalHours', 0, 168], ['backupKeep', 1, 90]]) {
    if (key in cfg && (!Number.isInteger(cfg[key]) || cfg[key] < min || cfg[key] > max)) return { key: 'badBackup' };
  }
  for (const key of ['semanticMemory', 'streamMetrics', 'adminEnabled', 'enablePcTools', 'replyInGroups', 'replyToSelfChat']) {
    if (key in cfg && typeof cfg[key] !== 'boolean') return { key: 'keyMustBeBoolean', vars: { key } };
  }
  if ('adminPort' in cfg && !(Number.isInteger(cfg.adminPort) && cfg.adminPort >= 0 && cfg.adminPort <= 65535)) {
    return { key: 'adminPortInvalid' };
  }
  if (cfg.adminEnabled === true && !String(cfg.adminToken || '').trim()) {
    return { key: 'adminTokenRequired' };
  }
  return null;
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ai-wa-api admin</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #f2f5f7; color: #132d36; }
  main { max-width: 1110px; margin: 0 auto; padding: 32px 16px 48px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  h1 { display:flex; gap:10px; align-items:center; letter-spacing:-.6px; font-size:21px; margin:0; }
  h2 { font-size:18px; margin: 4px 0 16px; }
  section { background: #fff; border: 1px solid #dbe2ea; box-shadow: 0 5px 25px #18344106; border-radius: 16px; padding: 22px; }
  nav { display: flex; flex-wrap: wrap; border-bottom:1px solid #cfdde0; gap:3px; margin-bottom: 16px; }
  button { font: inherit; padding: 8px 14px; border-radius: 8px; border: 1px solid #b8c4d2; background: #fff; color: #17212b; cursor: pointer; }
  button:hover { background: #eef3f8; }
  button.primary { background: #087464; border-color: #087464; color: #fff; }
  button.primary:hover { background: #075c50; }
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
  table { font-variant-numeric: tabular-nums; width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e6ecf2; vertical-align: top; }
  th { color: #5b6b7d; font-weight: 600; }
  td:first-child { white-space: nowrap; }
  pre { margin: 0; padding: 12px; background: #0f1720; color: #d7e2ee; border-radius: 8px; overflow: auto; max-height: 520px; font-size: 12px; line-height: 1.45; }
  textarea { width: 100%; min-height: 420px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; line-height: 1.45; padding: 12px; border-radius: 8px; border: 1px solid #b8c4d2; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  .header-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .lang-picker { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #5b6b7d; }
  select { font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid #b8c4d2; background: #fff; color: #17212b; }
  h1 svg { background:#0f7666; border-radius:11px; padding:6px; }
  #login { max-width:460px; margin:10vh auto; padding:30px; }
  #login input { flex:1; min-width:120px; }
  #panel { padding: 0; background:none; border:0; box-shadow:none; }
  #panel > div[id^=view-] { background:white; border-radius:16px; padding:24px; border:1px solid #dde6e9; }
  #panel > #view-status { padding:0; background:none; border:0; }
  nav button, nav button.active { background:transparent; border:none; border-bottom:3px solid transparent; padding:12px 15px; border-radius:0; font-weight:600; color:#516774; }
  nav button.active { color:#087464; border-color:#087464; }
  button:disabled { opacity:.55; cursor:wait; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline:3px solid #21bfab66; outline-offset:2px; }
  input[type=text],input[type=search],input[type=url] { font:inherit; padding:9px 10px; border-radius:8px; border:1px solid #bacbd2; min-width:0; width:100%; }
  .metrics,.split { display:grid; gap:14px; margin-bottom:16px; grid-template-columns:repeat(4,minmax(0,1fr)); }
  .split { grid-template-columns:minmax(0,1.6fr) minmax(270px,1fr); }
  .tile { background:#fff; padding:18px; border-radius:14px; border:1px solid #dce5e8; overflow-wrap:anywhere; }
  .tile strong { font-variant-numeric:tabular-nums; display:block; font-size:26px; letter-spacing:-.8px; margin-top:6px; }
  .tile.accent { color:#effffb; background:#103e42; border-color:#103e42; }
  .tile.accent .muted { color:#b4e5da; }
  .chart { display:flex; align-items:flex-end; height:116px; gap:4px; background:repeating-linear-gradient(0deg,#edf2f5 0 1px,transparent 1px 38px); }
  .chart i { flex:1; max-width:32px; background:#1c9c88; border-radius:4px 4px 0 0; min-height:3px; }
  .chart .muted { align-self:center; margin:auto; background:white; padding:6px; }
  .pill { display:inline-flex; background:#dcf7ee; border-radius:20px; color:#08624f; font-size:12px; font-weight:650; padding:5px 10px; }
  .pill.off { background:#eef2f5; color:#536775; }
  .spread { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
  .entry { border-top:1px solid #e2ebee; padding:16px 0; overflow-wrap:anywhere; }
  .entry .row { margin:0; }
  .entry .muted { margin-top:6px; }
  .entry p { white-space:pre-wrap; line-height:1.6; margin:6px 0; }
  #profile-fields { background:#f2f7f7; padding:16px; border-radius:12px; align-items:end; }
  #profile-fields label { flex:1 1 180px; display:grid; gap:6px; font-size:13px; }
  #profile-fields .check { display:block; flex-basis:100%; }
  #search-form { margin-bottom:16px; }
  #query { flex:1 1 200px; }
  #scope { max-width:100%; }
  #view-chats { overflow-x:auto; }
  td { overflow-wrap:anywhere; padding:10px 4px; }
  .tile td:last-child { text-align:right; font-weight:600; }
  .tile td:first-child { color:#526b79; white-space:normal; }
  #restart-status:empty, #models-note:empty { display:none; }
  .meter { height:9px; border-radius:9px; margin:6px 0 15px; background:#e6eef1; overflow:hidden; }
  .meter i { display:block; height:100%; background:#158574; border-radius:9px; transition:width .3s; }
  #ram-bar { background:#4472aa; }
  .resource { margin-top:14px; }
  .resource b, .summary b { font-variant-numeric:tabular-nums; }
  #chart { margin:16px 0 10px; }
  .chart i:hover { background:#103e42; }
  .summary { border-top:1px solid #dce5e8; margin-top:14px; padding-top:14px; }
  #trend-kind { font-size:13px; max-width:100%; }
  #semantic-note,.notice { padding:12px 14px; background:#eff6f6; border-radius:10px; line-height:1.5; overflow-wrap:anywhere; }
  #backup-list code { overflow-wrap:anywhere; }
  #view-backups { overflow-wrap:anywhere; }
  #backup-note { margin: 12px 0; }
  @media (max-width:750px) {
    main { padding:16px 10px; }
    #panel > div[id^=view-],.tile { padding:14px; }
    .metrics { grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
    .split { grid-template-columns:minmax(0,1fr); }
    nav button,nav button.active { padding:10px 8px; }
    .header-actions { gap:5px; }
    .tile strong { font-size:22px; }
    #login { margin:6vh auto; }
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
<main>
  <header>
    <h1><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M5 17L3 21l6-2h8a4 4 0 0 0 4-4V7a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v6q0 3 2 4Z"/><path d="M8 11v2m4-6v8m4-6v4"/></svg>ai-wa-api admin</h1>
    <div class="header-actions">
      <label class="lang-picker" for="lang">
        <span data-i18n="language">Language</span>
        <select id="lang" aria-label="Language">
          <option value="en">English</option>
          <option value="tr">Türkçe</option>
        </select>
      </label>
      <button id="restart" class="hidden danger" type="button" data-i18n="restartButton">Restart bot</button>
      <button id="logout" class="hidden" type="button" data-i18n="logout">Log out</button>
    </div>
  </header>

  <section id="login">
    <h2 data-i18n="loginTitle">Log in</h2>
    <p class="muted" data-i18n-html="loginHint">Enter the <code>adminToken</code> value from <code>config.json</code>. The panel listens only on its local network address.</p>
    <form id="login-form">
      <input id="token" type="password" placeholder="Admin token" data-i18n-placeholder="tokenPlaceholder" autocomplete="current-password" required>
      <button type="submit" class="primary" data-i18n="loginButton">Log in</button>
    </form>
    <p id="login-error" class="error"></p>
  </section>

  <section id="panel" class="hidden">
    <nav id="tabs">
      <button type="button" data-tab="status" class="active" data-i18n="tabStatus">Status</button>
      <button type="button" data-tab="chats" data-i18n="tabChats">Chats</button>
      <button type="button" data-tab="memory" data-i18n="memory">Memory</button>
      <button type="button" data-tab="models" data-i18n="models">Models</button>
      <button type="button" data-tab="backups" data-i18n="backups">Backups</button>
      <button type="button" data-tab="logs" data-i18n="tabLogs">Logs</button>
      <button type="button" data-tab="settings" data-i18n="tabSettings">Settings</button>
    </nav>
    <p id="restart-status" class="muted"></p>

    <div id="view-status">
      <div class="spread"><h2 data-i18n="statusTitle">Status</h2><span id="wa-state" class="pill"></span></div>
      <div id="metrics" class="metrics"></div>
      <div class="split">
        <div class="tile">
          <div class="spread"><select id="trend-kind" aria-label="Metric">
            <option value="totalMs" data-i18n="trend"></option>
            <option value="firstTokenMs" data-i18n="firstToken"></option>
            <option value="tokensPerSecond" data-i18n="speed"></option>
          </select><span class="muted" id="range"></span></div>
          <div class="chart" id="chart"></div>
          <div class="spread muted" id="quantiles"></div>
          <div class="muted summary" data-i18n="trendHint"></div>
        </div>
        <div class="tile">
          <div class="spread"><b data-i18n="resources"></b><span class="muted" data-i18n="live"></span></div>
          <div class="resource spread"><span>CPU</span><b id="cpu-value"></b></div>
          <div class="meter"><i id="cpu-bar"></i></div>
          <div class="spread"><span>RAM</span><b id="ram-value"></b></div>
          <div class="meter"><i id="ram-bar"></i></div>
          <div class="spread muted"><span data-i18n="botRam"></span><b id="bot-ram"></b></div>
          <div class="summary spread"><span data-i18n="firstToken"></span><b id="first-token"></b></div>
        </div>
      </div>
      <div class="split">
        <div class="tile"><div class="spread"><b data-i18n="timing"></b><span class="muted" id="sample-count"></span></div>
          <table><tbody id="timing-body"></tbody></table>
        </div>
        <div class="tile"><b>KV cache</b><table><tbody id="kv-body"></tbody></table></div>
      </div>
      <div class="tile"><table><tbody id="status-body"></tbody></table></div>
      <p class="muted" id="status-note"></p>
    </div>

    <div id="view-chats" class="hidden">
      <h2 data-i18n="chatsTitle">Chats</h2>
      <p class="muted" data-i18n-html="chatsHint">SQLite · <code>memory.sqlite</code>. <strong>Clear memory</strong> deletes the chat's recent memory, archive, summary and cached slot after you confirm with a second click.</p>
      <table>
        <thead><tr><th data-i18n="thChat">Chat</th><th data-i18n="thRecent">Recent</th><th data-i18n="thArchive">Archive</th><th data-i18n="thLast">Last message</th><th data-i18n="thActions">Actions</th></tr></thead>
        <tbody id="chats-body"></tbody>
      </table>
      <p class="muted" id="chats-note"></p>
    </div>

    <div id="view-memory" class="hidden">
      <h2 data-i18n="memory"></h2>
      <p id="semantic-note" class="muted"></p>
      <form id="search-form">
        <select id="search-mode" aria-label="Search mode">
          <option value="literal" data-i18n="keyword"></option>
          <option value="semantic" data-i18n="semanticMode"></option>
        </select>
        <select id="scope" aria-label="Chat"></select>
        <input id="query" type="search" maxlength="256" autocomplete="off" data-i18n-placeholder="queryHint" aria-label="Search">
        <button type="submit" class="primary" data-i18n="search"></button>
      </form>
      <p class="muted" id="memory-note" role="status"></p>
      <div id="results"></div>
      <button type="button" class="hidden" id="older" data-i18n="older"></button>
    </div>
    <div id="view-models" class="hidden">
      <div class="spread"><h2 data-i18n="models"></h2><button class="primary" type="button" id="new-model" data-i18n="addModel"></button></div>
      <p class="muted" data-i18n="modelHint"></p>
      <form class="hidden" id="profile-fields">
        <label><span data-i18n="name"></span><input type="text" id="profile-name" maxlength="80" required></label>
        <label><span data-i18n="endpoint"></span><input type="url" id="endpoint" maxlength="256" required value="http://127.0.0.1:8080"></label>
        <button id="discover" type="button" data-i18n="discover"></button>
        <label><span data-i18n="alias"></span><input type="text" id="alias" list="aliases" maxlength="256" required></label>
        <datalist id="aliases"></datalist>
        <label class="check"><input type="checkbox" id="use-cache"> <span data-i18n="useCache"></span></label>
        <button class="primary" type="submit" data-i18n="saveProfile"></button>
        <button id="cancel-profile" type="button" data-i18n="cancel"></button>
      </form>
      <p id="models-note" role="status"></p>
      <div id="profiles"></div>
    </div>
    <div id="view-backups" class="hidden">
      <div class="spread"><h2 data-i18n="backups"></h2><button class="primary" id="backup-now" data-i18n="backupNow"></button></div>
      <p class="notice muted" data-i18n="backupHint"></p>
      <div id="backup-note" role="status"></div>
      <div class="spread"><b id="backup-schedule"></b><span class="muted" id="backup-next"></span></div>
      <p class="muted" data-i18n="restoreHint"></p>
      <div id="backup-list"></div>
    </div>
    <div id="view-logs" class="hidden">
      <h2 data-i18n="logsTitle">Logs</h2>
      <div class="row">
        <button type="button" id="logs-refresh" data-i18n="logsRefresh">Refresh</button>
        <span class="muted" data-i18n-html="logsHint">Last 200 lines of <code>bot.log</code>; refreshes automatically.</span>
      </div>
      <pre id="logs-output"></pre>
    </div>

    <div id="view-settings" class="hidden">
      <h2 data-i18n="settingsTitle">Settings</h2>
      <p class="muted" data-i18n-html="settingsHint">Edit <code>config.json</code> and save. A backup is written to <code>config.json.bak</code>. Then click <strong>Restart bot</strong> at the top to apply changes.</p>
      <div class="row">
        <button type="button" id="settings-reload" data-i18n="settingsReload">Reload</button>
        <button type="button" id="settings-save" class="primary" data-i18n="settingsSave">Save</button>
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
  var lang = 'en';
  try { if (localStorage.getItem('adminLang') === 'tr') lang = 'tr'; } catch (e) { lang = 'en'; }
  var loginErrorState = null;
  var restartStatusState = null;
  var chatsNoteState = null;
  var settingsMsgState = null;

  var STRINGS = {
    en: {
      language: 'Language',
      firstToken: "First token",
      resources: "System usage",
      live: "Every 4 s",
      botRam: "Bot memory",
      timing: "Latest reply · ms",
      lastSteps: "Model queue / slot",
      lookSend: "Recall / sending",
      percentiles: "Total P50 / P95",
      percentilesFirst: "First token P50 / P95",
      countSamples: "{n} replies",
      noMetric: "No data for this metric",
      reused: "Reused prompt tokens",
      keyword: "Keyword",
      semanticMode: "Semantic",
      semanticHint: "Describe what you remember",
      sem_ready: "Local MiniLM · {n} messages waiting for indexing",
      sem_missing: "To enable semantic search, run npm run setup:semantic and restart the bot.",
      sem_off: "Semantic search is off in Settings.",
      sem_error: "Unable to load MiniLM. Run npm run setup:semantic and restart.",
      sem_loading: "Loading the local model…",
      similarity: "Similarity",
      backups: "Backups",
      backupNow: "Back up now",
      backupDone: "Backup created and verified.",
      backupEmpty: "No backups yet",
      backupSchedule: "Every {h} h · Keep {n}",
      backupOff: "Manual backups · Keep {n}",
      backupNext: "Next backup",
      backupHint: "SQLite snapshots in backups/ contain private chats, summaries, indexes and model profiles. They exclude config.json and WhatsApp credentials. Clearing a chat leaves its backups intact.",
      restoreHint: "To restore, stop the bot, move memory.sqlite and its sidecars to a safe folder, then run the command below the chosen snapshot.",
      restartButton: 'Restart bot',
      logout: 'Log out',
      loginTitle: 'Log in',
      loginHint: 'Enter the <code>adminToken</code> value from <code>config.json</code>. The panel listens only on its local network address.',
      tokenPlaceholder: 'Admin token',
      loginButton: 'Log in',
      models: "Models",
      memory: "Memory",
      search: "Search",
      older: "Load older messages",
      queryHint: "Search messages (3+ letters per word)",
      allChats: "All chats",
      none: "No matching messages",
      found: "{n} messages shown",
      imported: "Imported",
      trend: "Response time",
      trendHint: "Up to 30 recent replies, oldest first. Hover for details.",
      waiting: "Waiting for the first reply",
      latency: "Last reply",
      stored: "Archived messages",
      avg: "Mean",
      kvHits: "Memory hits / disk restores",
      kvSaves: "Saves / misses",
      kvErrors: "I/O errors",
      diskState: "Slot files",
      paused: "Retry in {seconds} s",
      name: "Profile name",
      alias: "Model alias",
      discover: "Find models",
      discovered: "{n} aliases found. Select one in the Model alias field.",
      endpoint: "Local server URL",
      addModel: "Add profile",
      saveProfile: "Save profile",
      cancel: "Cancel",
      check: "Check",
      activate: "Activate",
      edit: "Edit",
      remove: "Remove",
      reset: "Clear KV files",
      active: "Active",
      working: "Please wait…",
      modelHint: "Start the local server first. Switching checks /v1/models and keeps chat history. The selection persists across restarts.",
      useCache: "Save slot files (single slot with the configured slotDir)",
      checked: "Alias available · {ms} ms",
      done: "Changes applied.",
      confirmReset: "Delete the active model’s KV files? Chat history will be kept.",
      confirmRemove: "Remove this profile?",
      tabStatus: 'Status',
      tabChats: 'Chats',
      tabLogs: 'Logs',
      tabSettings: 'Settings',
      statusTitle: 'Status',
      chatsTitle: 'Chats',
      chatsHint: "SQLite · <code>memory.sqlite</code>. <strong>Clear memory</strong> deletes the chat's recent memory, archive, summary and cached slot after you confirm with a second click.",
      thChat: 'Chat',
      thRecent: 'Recent',
      thArchive: 'Archive',
      thLast: 'Last message',
      thActions: 'Actions',
      logsTitle: 'Logs',
      logsRefresh: 'Refresh',
      logsHint: 'Last 200 lines of <code>bot.log</code>; refreshes automatically.',
      settingsTitle: 'Settings',
      settingsHint: 'Edit <code>config.json</code> and save. A backup is written to <code>config.json.bak</code>. Then click <strong>Restart bot</strong> at the top to apply changes.',
      settingsReload: 'Reload',
      settingsSave: 'Save',
      invalidToken: 'Token is not valid.',
      connected: 'connected',
      notConnected: 'not connected',
      account: 'Account',
      modelLabel: 'Model',
      modelReady: 'Model ready',
      yes: 'yes',
      no: 'no',
      activeSlot: 'Active slot',
      queuedMessages: 'Queued messages',
      lastLatency: 'Last reply / LLM queue (ms)',
      promptGeneration: 'Prompt / generation (ms)',
      speed: 'Generation (tokens/s)',
      cachedTokens: 'Cached tokens',
      pcTools: 'PC tools',
      replyInGroups: 'Reply in groups',
      on: 'on',
      off: 'off',
      chatsInMemory: 'Chats in memory / archive',
      uptime: 'Uptime',
      updated: 'Updated',
      noChats: 'No chat history yet.',
      assistantPrefix: 'Assistant: ',
      userPrefix: 'User: ',
      clearMemory: 'Clear memory',
      chatCount: '{n} chat(s).',
      noLogs: '(no log lines yet)',
      loaded: 'Loaded {path}.',
      invalidJson: 'Invalid JSON. Nothing was saved; check commas, quotes and brackets.',
      saved: 'Saved. Click Restart bot at the top to apply the changes.',
      couldNotSave: 'Could not save: {error}',
      confirmRestart: 'Confirm restart',
      restartConfirmNote: 'Click "Confirm restart" again to restart the bot.',
      restartingButton: 'Restarting...',
      restartingNote: 'Restarting the bot... waiting for it to come back.',
      couldNotRestart: 'Could not restart: {error}',
      botRestarted: 'Bot restarted.',
      restartTimeout: 'The bot did not come back in 60 seconds. Check bot.log.',
      confirmDelete: 'Confirm delete',
      clearConfirmNote: 'Click "Confirm delete" again to delete the memory and archive of {jid}.',
      cleared: 'Memory and archive deleted for {jid}.',
      couldNotClear: 'Could not clear: {error}',
      ...${JSON.stringify(ADMIN_MESSAGES.en)}
    },
    tr: {
      language: 'Dil',
      firstToken: "İlk token",
      resources: "Sistem kullanımı",
      live: "4 sn arayla",
      botRam: "Bot belleği",
      timing: "Son yanıt · ms",
      lastSteps: "Model kuyruğu / slot",
      lookSend: "Hafıza arama / gönderim",
      percentiles: "Toplam P50 / P95",
      percentilesFirst: "İlk token P50 / P95",
      countSamples: "{n} yanıt",
      noMetric: "Bu ölçüm için veri yok",
      reused: "Yeniden kullanılan istem tokenları",
      keyword: "Kelime",
      semanticMode: "Anlam",
      semanticHint: "Hatırladığınız konuyu yazın",
      sem_ready: "Yerel MiniLM · {n} mesaj dizinleme bekliyor",
      sem_missing: "Anlam araması için npm run setup:semantic çalıştırıp botu yeniden başlatın.",
      sem_off: "Anlam araması Ayarlar bölümünde kapalı.",
      sem_error: "MiniLM yüklenemedi. npm run setup:semantic çalıştırıp yeniden başlatın.",
      sem_loading: "Yerel model yükleniyor…",
      similarity: "Benzerlik",
      backups: "Yedekler",
      backupNow: "Şimdi yedekle",
      backupDone: "Yedek oluşturuldu ve doğrulandı.",
      backupEmpty: "Henüz yedek yok",
      backupSchedule: "Her {h} saatte bir · Son {n} yedek saklanır",
      backupOff: "Elle yedekleme · Son {n} yedek saklanır",
      backupNext: "Sonraki yedek",
      backupHint: "backups/ klasöründeki SQLite kopyaları özel sohbetleri, özetleri, dizinleri ve model profillerini içerir. config.json ve WhatsApp oturumu yedeklenmez. Sohbeti silmek yedekleri etkilemez.",
      restoreHint: "Geri yüklemek için botu durdurun. memory.sqlite dosyasını ve ek dosyalarını güvenli bir klasöre taşıyıp seçtiğiniz yedeğin altındaki komutu çalıştırın.",
      restartButton: 'Botu yeniden başlat',
      logout: 'Çıkış yap',
      loginTitle: 'Giriş yap',
      loginHint: '<code>config.json</code> dosyasındaki <code>adminToken</code> değerini gir. Panel yalnızca yerel ağ adresinde dinler.',
      tokenPlaceholder: 'Yönetici tokenı',
      loginButton: 'Giriş yap',
      models: "Modeller",
      memory: "Hafıza",
      search: "Ara",
      older: "Daha eski mesajlar",
      queryHint: "Mesaj ara (kelime başına en az 3 harf)",
      allChats: "Tüm sohbetler",
      none: "Eşleşen mesaj yok",
      found: "{n} mesaj gösteriliyor",
      imported: "Aktarıldı",
      trend: "Yanıt süresi",
      trendHint: "Son 30 yanıt eskiden yeniye sıralanır. Süre için çubuğun üzerine gelin.",
      waiting: "İlk yanıt bekleniyor",
      latency: "Son yanıt",
      stored: "Arşivdeki mesaj",
      avg: "Ortalama",
      kvHits: "RAM isabeti / diskten yükleme",
      kvSaves: "Kayıt / isabetsiz arama",
      kvErrors: "Disk veya sunucu hatası",
      diskState: "Slot dosyaları",
      paused: "{seconds} sn sonra yeniden denenecek",
      name: "Profil adı",
      alias: "Model takma adı",
      discover: "Modelleri bul",
      discovered: "{n} takma ad bulundu. Model takma adı alanından seçin.",
      endpoint: "Yerel sunucu adresi",
      addModel: "Profil ekle",
      saveProfile: "Profili kaydet",
      cancel: "Vazgeç",
      check: "Kontrol et",
      activate: "Etkinleştir",
      edit: "Düzenle",
      remove: "Kaldır",
      reset: "KV dosyalarını temizle",
      active: "Etkin",
      working: "İşlem sürüyor…",
      modelHint: "Önce yerel sunucuyu başlatın. Geçişte /v1/models denetlenir ve sohbet geçmişi korunur. Seçim yeniden başlatmada da geçerlidir.",
      useCache: "Slotları diske yaz (yapılandırılmış slotDir ile tek slot)",
      checked: "Takma ad bulundu · {ms} ms",
      done: "Değişiklikler uygulandı.",
      confirmReset: "Etkin modelin KV dosyaları silinsin mi? Sohbet geçmişi korunur.",
      confirmRemove: "Bu profil kaldırılsın mı?",
      tabStatus: 'Durum',
      tabChats: 'Sohbetler',
      tabLogs: 'Loglar',
      tabSettings: 'Ayarlar',
      statusTitle: 'Durum',
      chatsTitle: 'Sohbetler',
      chatsHint: 'SQLite · <code>memory.sqlite</code>. <strong>Hafızayı sil</strong>, ikinci tıklamayla onayladıktan sonra sohbetin son hafızasını, arşivini, özetini ve kayıtlı slot önbelleğini siler.',
      thChat: 'Sohbet',
      thRecent: 'Son',
      thArchive: 'Arşiv',
      thLast: 'Son mesaj',
      thActions: 'İşlemler',
      logsTitle: 'Loglar',
      logsRefresh: 'Yenile',
      logsHint: '<code>bot.log</code> dosyasının son 200 satırı; kendiliğinden yenilenir.',
      settingsTitle: 'Ayarlar',
      settingsHint: '<code>config.json</code> dosyasını düzenle ve kaydet. <code>config.json.bak</code> yedeği yazılır. Değişiklikleri uygulamak için üstteki <strong>Botu yeniden başlat</strong> düğmesine bas.',
      settingsReload: 'Yeniden yükle',
      settingsSave: 'Kaydet',
      invalidToken: 'Token geçersiz.',
      connected: 'bağlı',
      notConnected: 'bağlı değil',
      account: 'Hesap',
      modelLabel: 'Model',
      modelReady: 'Model hazır',
      yes: 'evet',
      no: 'hayır',
      activeSlot: 'Etkin slot',
      queuedMessages: 'Kuyruktaki mesajlar',
      lastLatency: 'Son cevap / model kuyruğu (ms)',
      promptGeneration: 'İstem / üretim (ms)',
      speed: 'Üretim (token/sn)',
      cachedTokens: 'Önbellekteki token sayısı',
      pcTools: 'Bilgisayar araçları',
      replyInGroups: 'Gruplarda cevapla',
      on: 'açık',
      off: 'kapalı',
      chatsInMemory: 'Hafıza / arşivdeki sohbet',
      uptime: 'Çalışma süresi',
      updated: 'Güncellendi',
      noChats: 'Henüz sohbet geçmişi yok.',
      assistantPrefix: 'Asistan: ',
      userPrefix: 'Kullanıcı: ',
      clearMemory: 'Hafızayı sil',
      chatCount: '{n} sohbet.',
      noLogs: '(henüz log satırı yok)',
      loaded: '{path} yüklendi.',
      invalidJson: 'Geçersiz JSON. Hiçbir şey kaydedilmedi; virgül, tırnak ve parantezleri kontrol et.',
      saved: 'Kaydedildi. Değişiklikleri uygulamak için üstteki Botu yeniden başlat düğmesine bas.',
      couldNotSave: 'Kaydedilemedi: {error}',
      confirmRestart: 'Yeniden başlatmayı onayla',
      restartConfirmNote: 'Botu yeniden başlatmak için "Yeniden başlatmayı onayla" düğmesine tekrar bas.',
      restartingButton: 'Yeniden başlatılıyor...',
      restartingNote: 'Bot yeniden başlatılıyor... geri gelmesi bekleniyor.',
      couldNotRestart: 'Yeniden başlatılamadı: {error}',
      botRestarted: 'Bot yeniden başlatıldı.',
      restartTimeout: 'Bot 60 saniyede geri gelmedi. bot.log dosyasına bak.',
      confirmDelete: 'Silmeyi onayla',
      clearConfirmNote: '{jid} sohbetinin hafızasını ve arşivini silmek için "Silmeyi onayla" düğmesine tekrar bas.',
      cleared: '{jid} için hafıza ve arşiv silindi.',
      couldNotClear: 'Silinemedi: {error}',
      ...${JSON.stringify(ADMIN_MESSAGES.tr)}
    }
  };

  function t(key, vars) {
    var text = (STRINGS[lang] && STRINGS[lang][key]) || STRINGS.en[key] || key;
    if (vars) {
      Object.keys(vars).forEach(function (name) {
        text = text.split('{' + name + '}').join(String(vars[name] == null ? '' : vars[name]));
      });
    }
    return text;
  }

  function errorInfo(e) {
    return { code: e && e.code, vars: e && e.vars, raw: e && e.message };
  }

  function formatError(info) {
    if (!info) return '';
    if (info.code && (STRINGS[lang][info.code] || STRINGS.en[info.code])) return t(info.code, info.vars);
    return info.raw || '';
  }

  function stateText(state) {
    if (!state) return '';
    if (state.key) {
      var vars = {};
      Object.keys(state.vars || {}).forEach(function (name) { vars[name] = state.vars[name]; });
      if (state.error) vars.error = formatError(state.error);
      return t(state.key, vars);
    }
    if (state.error) return formatError(state.error);
    return state.raw || '';
  }

  function renderNote(id, state) {
    $(id).textContent = stateText(state);
  }

  function setRestartStatus(key, vars, error) {
    restartStatusState = key ? { key: key, vars: vars || {}, error: error || null } : null;
    renderNote('restart-status', restartStatusState);
  }

  function setChatsNote(key, vars, error) {
    chatsNoteState = key ? { key: key, vars: vars || {}, error: error || null } : null;
    renderNote('chats-note', chatsNoteState);
  }

  function renderSettingsMessage() {
    var msg = $('settings-message');
    msg.textContent = stateText(settingsMsgState);
    msg.className = settingsMsgState && settingsMsgState.kind ? settingsMsgState.kind : 'muted';
  }

  function setSettingsMessage(state) {
    settingsMsgState = state;
    renderSettingsMessage();
  }

  function applyStatic() {
    document.documentElement.lang = lang;
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n]'), function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-html]'), function (el) {
      el.innerHTML = t(el.getAttribute('data-i18n-html'));
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-i18n-placeholder]'), function (el) {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
    });
    $('lang').value = lang;
    $('lang').setAttribute('aria-label', t('language'));
  }

  function applyLanguage() {
    applyStatic();
    renderRestartButton();
    renderNote('login-error', loginErrorState);
    renderNote('restart-status', restartStatusState);
    renderNote('chats-note', chatsNoteState);
    if (settingsMsgState) renderSettingsMessage();
    if (token && currentTab === 'models') refreshModels();
    if (token && currentTab === 'memory') openMemory();
    clearArmedJid = null;
    refreshCurrent();
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function renderRestartButton() {
    var btn = $('restart');
    btn.textContent = restarting ? t('restartingButton') : (restartArmed ? t('confirmRestart') : t('restartButton'));
    btn.classList.toggle('confirm', !restarting && restartArmed);
    btn.disabled = restarting;
  }

  function resetRestartButton() {
    restartArmed = false;
    renderRestartButton();
  }

  function showLogin(error) {
    token = '';
    searchSeq++;
    $('results').replaceChildren();
    $('backup-list').replaceChildren();
    $('query').value = '';
    $('settings-text').value = '';
    $('token').value = '';
    clearArmedJid = null;
    restarting = false;
    restartArmed = false;
    renderRestartButton();
    restartStatusState = null;
    renderNote('restart-status', null);
    loginErrorState = error || null;
    renderNote('login-error', loginErrorState);
    sessionStorage.removeItem('adminToken');
    $('panel').classList.add('hidden');
    $('restart').classList.add('hidden');
    $('logout').classList.add('hidden');
    $('login').classList.remove('hidden');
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
    var headers = Object.assign({}, opts.headers || {}, {
      'X-Admin-Token': token,
      'X-Admin-Lang': lang
    });
    if (opts.body) headers['Content-Type'] = 'application/json';
    var res = await fetch(path, Object.assign({}, opts, { headers: headers }));
    var data = {};
    try { data = await res.json(); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status }; }
    if (res.status === 401) {
      showLogin({ key: 'invalidToken' });
      throw new Error('unauthorized');
    }
    if (!res.ok || data.ok === false) {
      var err = new Error(data.error || ('HTTP ' + res.status));
      if (data.code) { err.code = data.code; err.vars = data.vars; }
      throw err;
    }
    return data;
  }

  function rows(target, items) {
    $(target).innerHTML = items.map(function (row) {
      return '<tr><td>' + esc(row[0]) + '</td><td>' + esc(row[1]) + '</td></tr>';
    }).join('');
  }

  function renderTrend(history) {
    const key = $('trend-kind').value;
    const unit = key === 'tokensPerSecond' ? ' t/s' : ' ms';
    const values = history.map(p => p[key]).filter(Number.isFinite);
    const max = Math.max(1, ...values);
    const mean = values.reduce((n,v) => n + v, 0) / values.length;
    $('range').textContent = values.length ? t('avg') + ' ' + Number(mean.toFixed(2)) + unit : '';
    $('chart').innerHTML = values.map(v => '<i title="' + v + unit + '" style="height:' + (v / max * 100) + '%"></i>').join('') ||
      '<span class="muted">' + t(history.length ? 'noMetric' : 'waiting') + '</span>';
    const sorted = values.slice().sort((a,b) => a-b);
    $('quantiles').textContent = values.length ? 'P50  ' + sorted[Math.ceil(sorted.length * .5) - 1] + unit +
      '   ·   P95  ' + sorted[Math.ceil(sorted.length * .95) - 1] + unit + '   ·   ' + t('countSamples', {n:values.length}) : '';
  }
  $('trend-kind').onchange = () => refreshCurrent();

  async function refreshStatus() {
    var data = await api('/api/status');
    var s = data.status || {};
    var perf = s.lastPerformance || {};
    function metric(value) { return value == null ? '-' : value; }
    var kv = s.cache || {}, db = s.database || {}, history = s.recentPerformance || [];
    $('wa-state').classList.toggle('off', !s.whatsappConnected);
    $('wa-state').textContent = 'WhatsApp · ' + t(s.whatsappConnected ? 'connected' : 'notConnected');
    $('metrics').innerHTML = [
      [t('latency'), perf.totalMs == null ? '—' : (perf.totalMs / 1000).toFixed(2) + ' s'],
      [t('speed'), metric(perf.tokensPerSecond)], [t('queuedMessages'), s.queuedMessages || 0],
      [t('stored'), Number(db.messages || 0).toLocaleString(lang)]
    ].map(function (pair, i) {
      return '<div class="tile' + (i ? '' : ' accent') + '"><span class="muted">' + esc(pair[0]) +
        '</span><strong>' + esc(pair[1]) + '</strong></div>';
    }).join('');
    renderTrend(history);
    const hw = s.system || {}, summary = s.performance || {};
    const ram = hw.totalBytes ? 100 * hw.usedBytes / hw.totalBytes : 0;
    const gib = n => (n / 1073741824).toFixed(1);
    $('cpu-value').textContent = hw.cpuPercent == null ? '—' : hw.cpuPercent + '%';
    $('cpu-bar').style.width = (hw.cpuPercent || 0) + '%';
    $('ram-value').textContent = hw.totalBytes ? gib(hw.usedBytes) + ' / ' + gib(hw.totalBytes) + ' GiB' : '—';
    $('ram-bar').style.width = ram + '%';
    $('bot-ram').textContent = hw.botBytes ? Math.round(hw.botBytes / 1048576) + ' MiB' : '—';
    $('first-token').textContent = perf.firstTokenMs == null ? '—' : perf.firstTokenMs + ' ms';
    $('sample-count').textContent = t('countSamples', { n: summary.samples || 0 });
    const pair = (a,b) => metric(a) + ' / ' + metric(b);
    rows('timing-body', [
      [t('lastSteps'), pair(perf.queueMs, perf.slotMs)],
      [t('promptGeneration'), pair(perf.promptMs, perf.predictedMs)],
      [t('lookSend'), pair(perf.recallMs, perf.sendMs)],
      [t('percentiles'), pair(summary.p50Ms, summary.p95Ms)],
      [t('percentilesFirst'), pair(summary.firstTokenP50Ms, summary.firstTokenP95Ms)]
    ]);
    const prompt = perf.cachedTokens + perf.promptTokens;
    const ratio = perf.cachedTokens != null && perf.promptTokens != null && prompt > 0
      ? Math.round(100 * perf.cachedTokens / prompt) + '%' : '—';
    rows('kv-body', [
      [t('diskState'), kv.retryAt > Date.now() ? t('paused', { seconds: Math.ceil((kv.retryAt - Date.now()) / 1000) }) : t(kv.enabled ? 'on' : 'off')],
      [t('reused'), metric(perf.cachedTokens) + ' · ' + ratio],
      [t('kvHits'), metric(kv.hits) + ' / ' + metric(kv.restores)],
      [t('kvSaves'), metric(kv.saves) + ' / ' + metric(kv.misses)],
      [t('kvErrors'), metric(kv.failures)],
      ['SQLite', ((db.bytes || 0) / 1048576).toFixed(1) + ' MiB']
    ]);
    rows('status-body', [
      ['WhatsApp', s.whatsappConnected ? t('connected') : t('notConnected')],
      [t('account'), s.whatsappAccount || '-'],
      [t('modelLabel'), s.model || '-'],
      ['llama-server', s.serverUrl || '-'],
      [t('modelReady'), s.modelReady ? t('yes') : t('no')],
      [t('activeSlot'), s.activeSlot || '-'],
      [t('pcTools'), s.pcToolsEnabled ? t('on') : t('off')],
      [t('replyInGroups'), s.replyInGroups ? t('on') : t('off')],
      [t('chatsInMemory'), (s.memoryChats || 0) + ' / ' + (s.archiveChats || 0)],
      [t('uptime'), s.uptimeSeconds + ' s']
    ]);
    $('status-note').textContent = t('updated') + ' ' + new Date().toLocaleTimeString(lang === 'tr' ? 'tr-TR' : 'en-US');
  }

  async function refreshChats() {
    var data = await api('/api/chats');
    var chats = data.chats || [];
    if (!chats.length) {
      rows('chats-body', []);
      setChatsNote('noChats');
      return;
    }
    $('chats-body').innerHTML = chats.map(function (c) {
      var last = c.lastMessage ? ((c.lastRole === 'assistant' ? t('assistantPrefix') : t('userPrefix')) + c.lastMessage) : '-';
      return '<tr><td>' + esc(c.jid) + '</td><td>' + esc(c.recent) + '</td><td>' + esc(c.archived) + '</td><td>' + esc(last) + '</td><td><button type="button" class="small danger" data-clear="' + esc(c.jid) + '">' + esc(t('clearMemory')) + '</button></td></tr>';
    }).join('');
    setChatsNote('chatCount', { n: chats.length });
  }

  var searchSeq = 0, cursor = null, searchParams = {};
  async function refreshSemantic() {
    const { status } = await api('/api/status');
    const info = status.semantic || { state:'missing' };
    $('semantic-note').textContent = t('sem_' + info.state, { n: info.pending });
    $('search-mode').options[1].disabled = info.state !== 'ready';
    if (info.state !== 'ready') $('search-mode').value = 'literal';
    $('query').placeholder = t($('search-mode').value === 'semantic' ? 'semanticHint' : 'queryHint');
  }

  async function openMemory() {
    try {
      const [data] = await Promise.all([api('/api/chats'), refreshSemantic()]);
      const selection = $('scope').value;
      $('scope').innerHTML = '<option value="">' + t('allChats') + '</option>' +
        data.chats.map(c => '<option value="' + esc(c.jid) + '">' + esc(c.jid) + '</option>').join('');
      $('scope').value = selection;
      await searchArchive(false);
    } catch (e) { $('memory-note').textContent = e.message; }
  }

  async function searchArchive(more) {
    const seq = ++searchSeq;
    if (!more) {
      cursor = null;
      searchParams = { query: $('query').value.trim(), jid: $('scope').value, mode: $('search-mode').value };
      $('results').replaceChildren();
      if (searchParams.mode === 'semantic' && !searchParams.query) {
        $('older').classList.add('hidden');
        $('memory-note').textContent = t('semanticHint');
        return;
      }
    }
    $('older').classList.add('hidden');
    $('memory-note').textContent = t('working');
    try {
      const data = await api('/api/memory/search', { method:'POST', body:JSON.stringify({ ...searchParams, before:cursor }) });
      if (seq !== searchSeq) return;
      cursor = data.next;
      const markup = data.messages.map(m => {
        const when = m.created ? new Date(m.created).toLocaleString(lang) : t('imported');
        return '<article class="entry"><div class="spread"><b>' + esc(m.jid) + '</b><span class="muted">' +
          (Number.isFinite(m.score) ? t('similarity') + ' ' + m.score.toFixed(2) + ' · ' : '') +
          esc(m.role) + ' · ' + esc(when) + '</span></div><p>' + esc(m.content) + '</p></article>';
      }).join('');
      $('results').insertAdjacentHTML('beforeend', markup);
      const n = $('results').childElementCount;
      $('memory-note').textContent = n ? t('found', {n}) : t('none');
      $('older').classList.toggle('hidden', !cursor);
    } catch (e) { if (seq === searchSeq) $('memory-note').textContent = e.message; }
  }
  $('search-form').onsubmit = e => { e.preventDefault(); searchArchive(false); };
  $('search-mode').onchange = () => {
    $('query').placeholder = t($('search-mode').value === 'semantic' ? 'semanticHint' : 'queryHint');
    searchArchive(false);
  };
  $('scope').onchange = () => searchArchive(false);
  $('older').onclick = () => searchArchive(true);

  let profiles = [], editing = null;
  function editProfile(p) {
    editing = p && p.id;
    $('profile-fields').reset();
    $('aliases').replaceChildren();
    $('models-note').textContent = '';
    if (p) {
      $('profile-name').value = p.name;
      $('alias').value = p.model;
      $('endpoint').value = p.serverUrl;
      $('use-cache').checked = p.cache;
    }
    $('profile-fields').classList.remove('hidden');
    $('profile-name').focus();
  }

  function renderModels(data) {
    profiles = data.profiles;
    $('profiles').innerHTML = profiles.map(p => {
      const active = p.id === data.active;
      const ops = active ? ['check', 'reset'] : ['check', 'activate'];
      if (!active && p.id !== 'default') ops.push('edit', 'remove');
      const buttons = ops.map(op => '<button class="small ' + (op === 'activate' ? 'primary' : ['remove','reset'].includes(op) ? 'danger' : '') +
        '" data-action="' + op + '" data-id="' + esc(p.id) + '">' + t(op) + '</button>').join('');
      return '<div class="entry spread"><div><b>' + esc(p.name) + '</b> ' + (active ? '<span class="pill">' + t('active') + '</span>' : '') +
        '<div class="muted">' + esc(p.model) + ' · ' + esc(p.serverUrl) + ' · KV ' + t(p.cache ? 'on' : 'off') +
        '</div></div><div class="row">' + buttons + '</div></div>';
    }).join('');
  }
  async function refreshModels() {
    try { renderModels(await api('/api/models')); }
    catch (e) { $('models-note').textContent = e.message; }
  }
  async function modelAction(action, input) {
    const note = $('models-note');
    const buttons = $('view-models').querySelectorAll('button');
    buttons.forEach(b => b.disabled = true);
    note.className = 'muted';
    note.textContent = t('working');
    try {
      const data = await api('/api/models/' + action, {method:'POST', body:JSON.stringify(input)});
      if (data.profiles) renderModels(data);
      if (action !== 'check') $('profile-fields').classList.add('hidden');
      note.className = 'ok';
      note.textContent = action === 'check' ? data.model + ' · ' + t('checked', data) : t('done');
    } catch (e) {
      note.className = 'error';
      note.textContent = e.message;
    } finally { buttons.forEach(b => b.disabled = false); }
  }
  $('endpoint').oninput = () => $('aliases').replaceChildren();
  $('discover').onclick = async () => {
    const serverUrl = $('endpoint').value;
    const note = $('models-note');
    $('discover').disabled = true;
    note.className = 'muted';
    note.textContent = t('working');
    try {
      const { aliases } = await api('/api/models/discover', { method:'POST', body:JSON.stringify({ serverUrl }) });
      if ($('endpoint').value !== serverUrl) return;
      $('aliases').replaceChildren(...aliases.map(name => new Option(name, name)));
      const field = $('alias');
      if (aliases.length === 1 || !aliases.includes(field.value)) field.value = aliases.length === 1 ? aliases[0] : '';
      note.textContent = t('discovered', { n: aliases.length });
      field.focus();
    } catch (e) {
      note.className = 'error';
      note.textContent = e.message;
    } finally { $('discover').disabled = false; }
  };
  $('new-model').onclick = () => editProfile(null);
  $('cancel-profile').onclick = () => $('profile-fields').classList.add('hidden');
  $('profile-fields').onsubmit = e => {
    e.preventDefault();
    modelAction('save', {id:editing, name:$('profile-name').value, model:$('alias').value,
      serverUrl:$('endpoint').value, cache:$('use-cache').checked});
  };
  $('profiles').onclick = e => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === 'edit') return editProfile(profiles.find(p => p.id === id));
    if (action === 'remove' && !confirm(t('confirmRemove'))) return;
    if (action === 'reset' && !confirm(t('confirmReset'))) return;
    modelAction(action, {id});
  };

  let backupRequested = false;
  async function refreshBackups(create = false) {
    if (backupRequested) return;
    const btn = $('backup-now'), note = $('backup-note');
    if (create) {
      backupRequested = true;
      btn.disabled = true;
      note.className = 'muted';
      note.textContent = t('working');
    }
    try {
      const data = await api('/api/backups', { method: create ? 'POST' : 'GET' });
      if (!token || (!create && backupRequested)) return;
      btn.disabled = data.running;
      $('backup-schedule').textContent = t(data.interval ? 'backupSchedule' : 'backupOff', { h:data.interval, n:data.keep });
      $('backup-next').textContent = data.nextAt ? t('backupNext') + ' · ' + new Date(data.nextAt).toLocaleString(lang) : '';
      $('backup-list').innerHTML = data.files.map(f => '<div class="entry"><div class="spread"><b>' +
        esc(new Date(f.time).toLocaleString(lang)) + '</b><span class="muted">' + esc(f.name) +
        '</span></div><p><code>npm run restore -- ' + esc(f.name) + '</code></p></div>').join('') ||
        '<p class="muted">' + t('backupEmpty') + '</p>';
      note.className = data.failed ? 'error' : 'ok';
      note.textContent = data.failed ? t('backupFailed') : data.running ? t('working') : create ? t('backupDone') : '';
    } catch (e) {
      btn.disabled = false;
      note.className = 'error';
      note.textContent = e.message;
    } finally { if (create) backupRequested = false; }
  }
  $('backup-now').onclick = () => refreshBackups(true);

  async function refreshLogs() {
    var data = await api('/api/logs?lines=200');
    $('logs-output').textContent = (data.lines || []).join(String.fromCharCode(10)) || t('noLogs');
  }

  async function loadSettings() {
    var data = await api('/api/config');
    $('settings-text').value = JSON.stringify(data.config, null, 2);
    setSettingsMessage({ key: 'loaded', vars: { path: data.path || 'config.json' }, kind: 'muted' });
  }

  async function saveSettings() {
    var parsed;
    try { parsed = JSON.parse($('settings-text').value); }
    catch { setSettingsMessage({ key: 'invalidJson', kind: 'error' }); return; }
    try {
      await api('/api/config', { method: 'PUT', body: JSON.stringify(parsed) });
      setSettingsMessage({ key: 'saved', kind: 'ok' });
    } catch (e) {
      setSettingsMessage({ key: 'couldNotSave', error: errorInfo(e), kind: 'error' });
    }
  }

  async function refreshCurrent() {
    if ($('panel').classList.contains('hidden') || restarting) return;
    try {
      if (currentTab === 'status') await refreshStatus();
      else if (currentTab === 'backups') await refreshBackups();
      else if (currentTab === 'memory') await refreshSemantic();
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
    ['status', 'chats', 'models', 'memory', 'backups', 'logs', 'settings'].forEach(function (view) {
      $('view-' + view).classList.toggle('hidden', view !== name);
    });
    if (name === 'memory') openMemory();
    else if (name === 'models') refreshModels();
    else if (name === 'settings') {
      loadSettings().catch(function (e) {
        setSettingsMessage({ error: errorInfo(e), kind: 'error' });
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
      if (e.message !== 'unauthorized') showLogin({ error: errorInfo(e) });
    }
  });

  $('logout').addEventListener('click', function () { showLogin(null); });
  $('restart').addEventListener('click', async function () {
    if (restarting) return;
    if (!restartArmed) {
      restartArmed = true;
      renderRestartButton();
      setRestartStatus('restartConfirmNote');
      return;
    }
    restartArmed = false;
    restarting = true;
    renderRestartButton();
    setRestartStatus('restartingNote');
    try {
      await api('/api/restart', { method: 'POST' });
    } catch (e) {
      if (e.message === 'unauthorized') return;
      restarting = false;
      renderRestartButton();
      setRestartStatus('couldNotRestart', {}, errorInfo(e));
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
    renderRestartButton();
    if (back) {
      setRestartStatus('botRestarted');
      refreshCurrent();
    } else {
      setRestartStatus('restartTimeout');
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
    if (btn.getAttribute('data-armed') !== '1') {
      clearArmedJid = jid;
      btn.setAttribute('data-armed', '1');
      btn.textContent = t('confirmDelete');
      btn.classList.add('confirm');
      setChatsNote('clearConfirmNote', { jid: jid });
      return;
    }
    clearArmedJid = null;
    btn.disabled = true;
    try {
      await api('/api/chats/' + encodeURIComponent(jid), { method: 'DELETE' });
      await refreshChats();
      setChatsNote('cleared', { jid: jid });
    } catch (e) {
      setChatsNote('couldNotClear', {}, errorInfo(e));
      btn.disabled = false;
    }
  });
  $('logs-refresh').addEventListener('click', function () { refreshLogs().catch(function () {}); });
  $('settings-reload').addEventListener('click', function () {
    loadSettings().catch(function (e) {
      setSettingsMessage({ error: errorInfo(e), kind: 'error' });
    });
  });
  $('settings-save').addEventListener('click', function () { saveSettings(); });
  $('lang').addEventListener('change', function () {
    lang = $('lang').value === 'tr' ? 'tr' : 'en';
    try { localStorage.setItem('adminLang', lang); } catch (e) {}
    applyLanguage();
  });

  applyLanguage();
  if (token) {
    api('/api/status').then(function () {
      showPanel();
      selectTab('status');
    }).catch(function (e) {
      if (e.message !== 'unauthorized') showLogin(null);
    });
  }
})();
</script>
</body>
</html>`;

export function startAdminServer({
  port = 8787,
  host = HOST,
  token,
  configPath,
  logFile,
  getStatus = () => ({}),
  getChats = () => [],
  clearChat,
  getModels,
  manageModel,
  searchMemory,
  semanticSearch,
  backups,
  restartBot,
  onLog = () => {},
} = {}) {
  const tokenValue = String(token || '').trim();
  if (!tokenValue) throw new Error('adminToken is empty');
  if (!configPath) throw new Error('configPath is required');
  const bindHost = String(host || HOST).trim() || HOST;
  const hostPattern = new RegExp(
    `^(127\\.0\\.0\\.1|localhost${bindHost === '127.0.0.1' || bindHost === 'localhost' ? '' : `|${bindHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`})(:\\d+)?$`,
    'i',
  );

  const server = http.createServer(async (req, res) => {
    const lang = requestLang(req);
    try {
      // Accept only the configured local address; this blocks DNS rebinding from web pages.
      const reqHost = String(req.headers.host || '');
      if (!hostPattern.test(reqHost)) {
        sendApiError(res, 403, lang, 'forbiddenHost');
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
        sendApiError(res, 404, lang, 'notFound');
        return;
      }
      if (!requestAuthorized(req, tokenValue)) {
        sendApiError(res, 401, lang, 'unauthorized', {}, { 'WWW-Authenticate': 'Bearer' });
        return;
      }

      if (url.pathname === '/api/status' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, status: getStatus() || {} });
        return;
      }
      if (url.pathname === '/api/backups' && backups && ['GET', 'POST'].includes(req.method)) {
        try {
          if (req.method === 'POST') await backups.run();
          sendJson(res, 200, { ok: true, ...await backups.status() });
        } catch {
          sendApiError(res, 500, lang, 'backupFailed');
        }
        return;
      }
      if (url.pathname === '/api/models' && req.method === 'GET' && getModels) {
        sendJson(res, 200, { ok: true, ...getModels() });
        return;
      }
      const modelRoute = /^\/api\/models\/(save|remove|check|activate|reset|discover)$/.exec(url.pathname);
      if (req.method === 'POST' && (url.pathname === '/api/memory/search' || modelRoute)) {
        let input;
        try {
          input = JSON.parse(await readBody(req));
        } catch {
          sendApiError(res, 400, lang, 'bodyNotJson');
          return;
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          sendApiError(res, 400, lang, modelRoute ? 'badModel' : 'invalidSearch');
          return;
        }
        if (modelRoute && manageModel) {
          const result = await manageModel(modelRoute[1], input);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        if (!modelRoute && searchMemory) {
          const { query = '', jid = '', before = null, mode = 'literal' } = input;
          if (!['literal', 'semantic'].includes(mode) || typeof query !== 'string' || query.length > 256 || typeof jid !== 'string' || jid.length > 120 ||
              (before !== null && (!Number.isSafeInteger(before) || before <= 0))) {
            sendApiError(res, 400, lang, 'invalidSearch');
            return;
          }
          if (mode === 'semantic') {
            if (!query.trim() || before !== null) {
              sendApiError(res, 400, lang, 'invalidSearch');
              return;
            }
            const messages = await semanticSearch?.({ query, jid });
            if (!messages) sendApiError(res, 503, lang, 'semanticUnavailable');
            else sendJson(res, 200, { ok: true, messages, next: null });
            return;
          }
          const results = searchMemory({ query, jid, before, limit: 41 });
          sendJson(res, 200, { ok: true, messages: results.slice(0, 40), next: results.length > 40 ? results[39].id : null });
          return;
        }
      }
      if (url.pathname === '/api/chats' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, chats: getChats() || [] });
        return;
      }
      if (url.pathname.startsWith('/api/chats/') && req.method === 'DELETE') {
        if (typeof clearChat !== 'function') {
          sendApiError(res, 501, lang, 'clearNotAvailable');
          return;
        }
        let jid = '';
        try {
          jid = decodeURIComponent(url.pathname.slice('/api/chats/'.length));
        } catch {}
        if (!jid || jid.length > 120 || !/^[A-Za-z0-9@._:-]+$/.test(jid)) {
          sendApiError(res, 400, lang, 'invalidChatId');
          return;
        }
        await clearChat(jid);
        sendJson(res, 200, { ok: true, jid });
        return;
      }
      if (url.pathname === '/api/logs' && req.method === 'GET') {
        const wanted = Number(url.searchParams.get('lines') || 200);
        const count = Number.isInteger(wanted) ? Math.min(500, Math.max(1, wanted)) : 200;
        const lines = await readLogTail(logFile, count).catch(() => []);
        sendJson(res, 200, { ok: true, lines });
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
          sendApiError(res, 400, lang, 'bodyNotJson');
          return;
        }
        const problem = validateConfig(cfg);
        if (problem) {
          sendApiError(res, 400, lang, problem.key, problem.vars || {});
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
          sendApiError(res, 501, lang, 'restartNotAvailable');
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
      sendApiError(res, 404, lang, 'notFound');
    } catch (e) {
      if (!res.headersSent) {
        const status = e?.status || 500;
        if (e && typeof e.code === 'string' && ADMIN_MESSAGES.en[e.code]) {
          sendApiError(res, status, lang, e.code, e.vars || {});
        } else {
          sendApiError(res, status, lang, 'serverErrorDetail', {
            error: e?.message || adminText(lang, 'serverError'),
          });
        }
      } else {
        res.end();
      }
    }
  });

  const ready = new Promise((resolve, reject) => {
    server.once('error', (e) => {
      onLog('logs.adminError', { error: e?.message || e });
      reject(e);
    });
    server.listen(port, bindHost, () => {
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : port;
      onLog('logs.adminReady', { host: bindHost, port: actualPort });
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
