// Optional local admin panel: status, chats, logs and config editing over HTTP.
// It listens only on 127.0.0.1 and every /api request needs the adminToken as a Bearer token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 512 * 1024;

const ADMIN_MESSAGES = {
  en: {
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
    adminTokenRequired: '"adminToken" is required when "adminEnabled" is true.',
  },
  tr: {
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
  for (const key of ['model', 'serverUrl', 'adminToken']) {
    if (key in cfg && typeof cfg[key] !== 'string') return { key: 'keyMustBeString', vars: { key } };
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
  for (const key of ['adminEnabled', 'enablePcTools', 'replyInGroups', 'replyToSelfChat']) {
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
  .header-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .lang-picker { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #5b6b7d; }
  select { font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid #b8c4d2; background: #fff; color: #17212b; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<main>
  <header>
    <h1>ai-wa-api admin</h1>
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
    <p class="muted" data-i18n-html="loginHint">Enter the <code>adminToken</code> value from <code>config.json</code>. The panel listens only on 127.0.0.1.</p>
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
      <button type="button" data-tab="logs" data-i18n="tabLogs">Logs</button>
      <button type="button" data-tab="settings" data-i18n="tabSettings">Settings</button>
    </nav>
    <p id="restart-status" class="muted"></p>

    <div id="view-status">
      <h2 data-i18n="statusTitle">Status</h2>
      <table><tbody id="status-body"></tbody></table>
      <p class="muted" id="status-note"></p>
    </div>

    <div id="view-chats" class="hidden">
      <h2 data-i18n="chatsTitle">Chats</h2>
      <p class="muted" data-i18n-html="chatsHint">List from <code>memory.json</code> and <code>arsiv.json</code>. <strong>Clear memory</strong> deletes the chat's recent memory, archive, summary and cached slot after you confirm with a second click.</p>
      <table>
        <thead><tr><th data-i18n="thChat">Chat</th><th data-i18n="thRecent">Recent</th><th data-i18n="thArchive">Archive</th><th data-i18n="thLast">Last message</th><th data-i18n="thActions">Actions</th></tr></thead>
        <tbody id="chats-body"></tbody>
      </table>
      <p class="muted" id="chats-note"></p>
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
      restartButton: 'Restart bot',
      logout: 'Log out',
      loginTitle: 'Log in',
      loginHint: 'Enter the <code>adminToken</code> value from <code>config.json</code>. The panel listens only on 127.0.0.1.',
      tokenPlaceholder: 'Admin token',
      loginButton: 'Log in',
      tabStatus: 'Status',
      tabChats: 'Chats',
      tabLogs: 'Logs',
      tabSettings: 'Settings',
      statusTitle: 'Status',
      chatsTitle: 'Chats',
      chatsHint: "List from <code>memory.json</code> and <code>arsiv.json</code>. <strong>Clear memory</strong> deletes the chat's recent memory, archive, summary and cached slot after you confirm with a second click.",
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
      adminTokenRequired: '"adminToken" is required when "adminEnabled" is true.'
    },
    tr: {
      language: 'Dil',
      restartButton: 'Botu yeniden başlat',
      logout: 'Çıkış yap',
      loginTitle: 'Giriş yap',
      loginHint: '<code>config.json</code> dosyasındaki <code>adminToken</code> değerini gir. Panel yalnızca 127.0.0.1 üzerinde dinler.',
      tokenPlaceholder: 'Yönetici tokenı',
      loginButton: 'Giriş yap',
      tabStatus: 'Durum',
      tabChats: 'Sohbetler',
      tabLogs: 'Loglar',
      tabSettings: 'Ayarlar',
      statusTitle: 'Durum',
      chatsTitle: 'Sohbetler',
      chatsHint: '<code>memory.json</code> ve <code>arsiv.json</code> listesi. <strong>Hafızayı sil</strong>, ikinci tıklamayla onayladıktan sonra sohbetin son hafızasını, arşivini, özetini ve kayıtlı slot önbelleğini siler.',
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
      adminTokenRequired: '"adminEnabled" true ise "adminToken" gerekli.'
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
      Authorization: 'Bearer ' + token,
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

  async function refreshStatus() {
    var data = await api('/api/status');
    var s = data.status || {};
    var perf = s.lastPerformance || {};
    function metric(value) { return value == null ? '-' : value; }
    rows('status-body', [
      ['WhatsApp', s.whatsappConnected ? t('connected') : t('notConnected')],
      [t('account'), s.whatsappAccount || '-'],
      [t('modelLabel'), s.model || '-'],
      ['llama-server', s.serverUrl || '-'],
      [t('modelReady'), s.modelReady ? t('yes') : t('no')],
      [t('activeSlot'), s.activeSlot || '-'],
      [t('queuedMessages'), s.queuedMessages],
      [t('lastLatency'), metric(perf.totalMs) + ' / ' + metric(perf.queueMs)],
      [t('promptGeneration'), metric(perf.promptMs) + ' / ' + metric(perf.predictedMs)],
      [t('speed'), metric(perf.tokensPerSecond)],
      [t('cachedTokens'), metric(perf.cachedTokens)],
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
    const lang = requestLang(req);
    try {
      // Accept only local host names; this blocks DNS rebinding from web pages.
      const host = String(req.headers.host || '');
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) {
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
      if (!tokenMatches(req.headers.authorization, tokenValue)) {
        sendApiError(res, 401, lang, 'unauthorized', {}, { 'WWW-Authenticate': 'Bearer' });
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
