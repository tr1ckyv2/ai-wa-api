// Optional local admin panel: performance, chats, memory, models, logs and config editing over HTTP.
// It listens on adminHost (127.0.0.1 by default) and every /api request needs adminToken (X-Admin-Token header, or Bearer token).
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ADMIN_MESSAGES, adminText, requestLang, sendApiError, sendJson } from './admin-messages.js';
import { validateConfig } from './admin-config.js';
import { handleFtpRequest } from './admin-ftp.js';
import { PAGE } from './admin-page.js';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 512 * 1024;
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
  terminal,
  ftp,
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
      if (url.pathname === '/api/terminal/status' && req.method === 'GET') {
        if (!terminal) {
          sendJson(res, 501, { ok: false, error: 'Terminal kullanilamiyor.' });
          return;
        }
        sendJson(res, 200, { ok: true, ...terminal.status() });
        return;
      }
      if (url.pathname === '/api/terminal/run' && req.method === 'POST') {
        if (!terminal) {
          sendJson(res, 501, { ok: false, error: 'Terminal kullanilamiyor.' });
          return;
        }
        let input;
        try {
          input = JSON.parse(await readBody(req));
        } catch {
          sendJson(res, 400, { ok: false, error: 'Gecersiz istek.' });
          return;
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          sendJson(res, 400, { ok: false, error: 'Gecersiz istek.' });
          return;
        }
        const result = await terminal.run(input);
        const commandSummary = String(input.command ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
        onLog('logs.terminalRun', {
          shell: input.shell === 'cmd' ? 'CMD' : 'PowerShell',
          mode: result.trusted ? 'TrustedInstaller' : 'Administrator',
          command: commandSummary,
          result: result.ok
            ? `cikis ${result.exitCode}${result.timedOut ? ' (zaman asimi)' : ''}`
            : `hata: ${String(result.error || 'bilinmiyor').slice(0, 200)}`,
        });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }
      if (await handleFtpRequest({ req, res, url, ftp, lang, readBody, sendJson, sendApiError })) return;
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

