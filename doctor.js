#!/usr/bin/env node
// Diagnostics: config fields, llama-server, model file and WhatsApp auth session.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModelProfiles } from './models.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : '';
};
const configArg = argValue('--config');
const modelArg = argValue('--model');
const CONFIG_PATH = configArg ? path.resolve(process.cwd(), configArg) : path.join(ROOT, 'config.json');

let passed = 0;
let warnings = 0;
let failures = 0;
const ok = (msg) => (passed++, console.log(`[OK]   ${msg}`));
const warn = (msg) => (warnings++, console.log(`[WARN] ${msg}`));
const fail = (msg) => (failures++, console.log(`[FAIL] ${msg}`));
const info = (msg) => console.log(`       ${msg}`);

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const listOf = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);
const timeout = () => AbortSignal.timeout(5000);

console.log('ai-wa-api doctor\n');

// 1. Runtime and dependencies.
const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor >= 20) ok(`Node.js ${process.versions.node}`);
else fail(`Node.js ${process.versions.node} is too old; install Node.js 20 or newer.`);

if (fs.existsSync(path.join(ROOT, 'node_modules', 'baileys'))) ok('Dependencies are installed');
else fail('Dependencies are not installed; run: npm install');

// 2. Config file and fields.
let cfg = null;
if (!fs.existsSync(CONFIG_PATH)) {
  fail(`Config file not found: ${CONFIG_PATH} (run npm run setup or copy an example config)`);
} else {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    cfg = parsed;
    ok(`Config file is valid JSON: ${CONFIG_PATH}`);
  } catch (e) {
    fail(`Config file is not valid JSON: ${CONFIG_PATH} (${e.message})`);
  }
}

let serverUrl = 'http://127.0.0.1:8080';
if (cfg) {
  if (nonEmpty(cfg.model)) ok(`model: ${cfg.model}`);
  else fail('config.json: "model" is missing or empty');

  if (nonEmpty(cfg.serverUrl)) {
    try {
      const u = new URL(cfg.serverUrl);
      if (!/^https?:$/.test(u.protocol)) throw new Error('not http');
      serverUrl = cfg.serverUrl.replace(/\/+$/, '');
      ok(`serverUrl: ${serverUrl}`);
    } catch {
      fail(`config.json: "serverUrl" is not a valid http(s) URL: ${cfg.serverUrl} (using ${serverUrl} for checks)`);
    }
  } else {
    fail(`config.json: "serverUrl" is missing or empty (using ${serverUrl} for checks)`);
  }

  const ownerName = cfg.owner && typeof cfg.owner === 'object' ? cfg.owner.name : '';
  if (nonEmpty(ownerName)) ok(`owner.name: ${ownerName}`);
  else warn('config.json: "owner.name" is empty; the message tag falls back to "Owner"');

  const promptFields = ['systemPrompt', 'opSystemPrompt', 'selfSystemPrompt'];
  const missingPrompts = promptFields.filter((k) => !nonEmpty(cfg[k]));
  if (missingPrompts.length === 0) ok('Prompts are set: systemPrompt, opSystemPrompt, selfSystemPrompt');
  else warn(`config.json: prompt missing or empty: ${missingPrompts.join(', ')}`);

  if (nonEmpty(cfg.slotDir)) {
    if (fs.existsSync(cfg.slotDir)) ok(`slotDir exists: ${cfg.slotDir}`);
    else warn(`slotDir does not exist: ${cfg.slotDir} (create it or fix the path; it must match --slot-save-path)`);
  } else {
    warn('config.json: "slotDir" is empty; the bot falls back to C:/LocalAI/llama.cpp/slot-cache');
  }

  const allowedIds = listOf(cfg.allowedIds);
  if (allowedIds.length === 0) warn('allowedIds is empty: the bot answers "." messages from everyone');
  else ok(`allowedIds: ${allowedIds.length} ID(s)`);
  if (allowedIds.some((id) => !/^\d+$/.test(id))) warn('allowedIds contains non-numeric IDs; use digits only (no + or spaces)');

  const opIds = listOf(cfg.opIds);
  if (opIds.length === 0) warn('opIds is empty: OP permissions will not be recognized');
  else {
    ok(`opIds: ${opIds.length} ID(s)`);
    const notAllowed = opIds.filter((id) => allowedIds.length > 0 && !allowedIds.includes(id));
    if (notAllowed.length) warn(`opIds not in allowedIds: ${notAllowed.join(', ')}; the bot ignores messages from IDs outside allowedIds`);
  }

  const opChatIds = listOf(cfg.opChatIds).length ? listOf(cfg.opChatIds) : listOf(cfg.semaChatIds);
  if (opChatIds.length === 0) warn('opChatIds is empty: the OP chat will not be recognized');
  else {
    ok(`opChatIds: ${opChatIds.length} ID(s)`);
    if (opIds.length > 0 && !opChatIds.some((id) => opIds.includes(id))) {
      warn('opChatIds has no phone ID from opIds; add both the phone number (PN) and the LID');
    }
  }

  if (cfg.enablePcTools === true) ok('PC tools are ON (pc_run, pc_screenshot)');
  else ok('PC tools are off (set enablePcTools: true to turn them on)');
}

// 3. Optional admin panel: token, port and whether the panel answers on 127.0.0.1.
if (cfg) {
  if ('adminEnabled' in cfg && typeof cfg.adminEnabled !== 'boolean') {
    warn('config.json: "adminEnabled" should be true or false');
  }
  if (cfg.adminEnabled === true) {
    ok('Admin panel is ON');
    const adminTokenValue = typeof cfg.adminToken === 'string' ? cfg.adminToken.trim() : '';
    if (adminTokenValue) {
      ok(`adminToken is set (${adminTokenValue.length} chars)`);
      if (adminTokenValue.length < 16) warn('adminToken is short; use a longer random token');
    } else {
      fail('config.json: "adminToken" is empty while adminEnabled is true; the admin panel will not start');
    }

    let adminPort = 8787;
    let adminPortValid = true;
    if (cfg.adminPort === undefined || cfg.adminPort === null || cfg.adminPort === '') {
      ok('adminPort is not set; using default 8787');
    } else {
      const p = Number(cfg.adminPort);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) {
        adminPort = p;
        ok(`adminPort: ${adminPort}`);
      } else {
        adminPortValid = false;
        fail(`config.json: "adminPort" must be an integer between 1 and 65535 (got ${JSON.stringify(cfg.adminPort)})`);
      }
    }

    if (adminPortValid) {
      try {
        const r = await fetch(`http://127.0.0.1:${adminPort}/`, { signal: AbortSignal.timeout(2500) });
        const page = await r.text();
        if (r.ok && page.includes('ai-wa-api admin')) {
          ok(`Admin panel is listening on http://127.0.0.1:${adminPort}`);
        } else {
          fail(`http://127.0.0.1:${adminPort} answered with HTTP ${r.status}, but not with the admin panel page`);
        }
      } catch (e) {
        fail(`Admin panel is not listening on http://127.0.0.1:${adminPort} (${e.cause?.code || e.message})`);
        info('Start or restart the bot with adminEnabled: true and a non-empty adminToken; check bot.log for the adminReady line.');
      }
    }
  } else {
    ok('Admin panel is off (set adminEnabled: true and adminToken to turn it on)');
  }
}

// Load the native driver even on first install. Never create or migrate the
// user's database as a side effect of diagnostics.
const databasePath = path.join(path.dirname(CONFIG_PATH), 'memory.sqlite');
let db;
let checkedModel = cfg?.model;
let fromProfile = false;
try {
  const { default: Database } = await import('better-sqlite3');
  const exists = fs.existsSync(databasePath);
  db = exists ? new Database(databasePath, { readonly: true }) : new Database(':memory:');
  if (exists) {
    if (db.pragma('user_version', { simple: true }) !== 1) throw new Error('Incomplete migration or unsupported database version');
    db.prepare('SELECT rowid FROM message_fts WHERE message_fts MATCH ? LIMIT 1').get('diagnostic');
    ok('SQLite archive and FTS5 search index are readable');
    if (cfg && nonEmpty(cfg.serverUrl)) {
      const { active } = new ModelProfiles(db, cfg);
      if (active.id !== 'default') {
        fromProfile = true;
        checkedModel = active.model;
        serverUrl = active.serverUrl;
        ok(`Active model profile: ${active.name} (${checkedModel} at ${serverUrl})`);
      }
    }
  } else {
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(body, tokenize='trigram case_sensitive 1')");
    ok('SQLite and FTS5 are available. The bot will create memory.sqlite on first start.');
  }
} catch (e) {
  fail(`SQLite check failed: ${e.message}`);
  info('Run npm ci with the Node.js version used to start the bot and check the migration logs.');
} finally {
  db?.close();
}

// 4. llama-server health, model alias and model path.
let props = null;
let serverReady = false;
try {
  const r = await fetch(`${serverUrl}/health`, { signal: timeout() });
  const body = await r.text();
  let status = body.slice(0, 80);
  try {
    const j = JSON.parse(body);
    status = j.status || (j.error && (j.error.message || j.error)) || status;
  } catch {}
  if (r.ok && String(status).toLowerCase() === 'ok') {
    serverReady = true;
    ok(`llama-server is ready: ${serverUrl}/health`);
  } else {
    fail(`llama-server health check failed: ${serverUrl}/health -> HTTP ${r.status} ${status}`);
    info('If the model is still loading, wait and run the doctor again.');
  }
} catch (e) {
  fail(`llama-server is not reachable at ${serverUrl} (${e.cause?.code || e.message})`);
  info('Start llama-server first (README section 2) and check serverUrl.');
}

if (serverReady) {
  try {
    const r = await fetch(`${serverUrl}/v1/models`, { signal: timeout() });
    if (!r.ok) {
      warn(`/v1/models returned HTTP ${r.status}; the model alias could not be checked`);
    } else {
      const j = await r.json();
      const ids = new Set();
      for (const m of j.data || []) {
        if (m.id) ids.add(m.id);
        for (const a of m.aliases || []) ids.add(a);
      }
      if (!nonEmpty(checkedModel)) {
        info(`Models served: ${[...ids].join(', ') || '(none)'}`);
      } else if (ids.has(checkedModel)) {
        ok(`Model alias "${checkedModel}" is served by llama-server`);
      } else {
        fail(`Model alias "${checkedModel}" is not served (available: ${[...ids].join(', ') || 'none'}); check ${fromProfile ? 'the selected model profile' : '"model" in config.json'}`);
      }
    }
  } catch (e) {
    warn(`Could not read /v1/models (${e.message}); the model alias could not be checked`);
  }

  try {
    const r = await fetch(`${serverUrl}/props`, { signal: timeout() });
    if (r.ok) props = await r.json();
  } catch {}
}

// 5. Model file.
let modelPath = '';
if (modelArg) modelPath = path.resolve(process.cwd(), modelArg);
else if (!fromProfile && cfg && nonEmpty(cfg.modelPath)) modelPath = path.resolve(ROOT, cfg.modelPath);
else if (props && nonEmpty(props.model_path)) modelPath = path.resolve(ROOT, props.model_path);

if (!modelPath) {
  warn('Model file path is unknown; start llama-server so /props reports model_path, set "modelPath" in config.json, or use --model <path>');
} else if (!fs.existsSync(modelPath)) {
  fail(`Model file not found: ${modelPath}`);
} else {
  const st = fs.statSync(modelPath);
  if (!st.isFile() || st.size === 0) {
    fail(`Model path is not a non-empty file: ${modelPath}`);
  } else {
    ok(`Model file found: ${modelPath} (${(st.size / 1024 ** 3).toFixed(1)} GB)`);
    if (!/\.gguf$/i.test(modelPath)) warn('Model file does not end with .gguf');
  }
}

// 6. WhatsApp auth session.
const authDir = path.join(ROOT, 'auth');
const credsFile = path.join(authDir, 'creds.json');
if (!fs.existsSync(authDir)) {
  warn(`WhatsApp auth folder not found: ${authDir} (start the bot and scan qr.png)`);
} else if (!fs.existsSync(credsFile)) {
  warn('WhatsApp is not paired yet: auth/creds.json not found (start the bot and scan qr.png)');
} else {
  try {
    const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
    const files = fs.readdirSync(authDir).filter((f) => f.endsWith('.json')).length;
    if (creds.me && creds.me.id) ok(`WhatsApp session is paired: ${creds.me.id} (${files} file(s) in auth/)`);
    else if (creds.registered === true) ok(`WhatsApp session is registered (${files} file(s) in auth/)`);
    else warn('auth/creds.json exists but the session is not paired; start the bot and scan qr.png');
  } catch (e) {
    fail(`auth/creds.json is not valid JSON (${e.message}); delete the auth folder and pair again`);
  }
}

console.log('');
console.log(`Summary: ${passed} passed, ${warnings} warning(s), ${failures} failed.`);
if (failures) {
  console.log('Fix the failed checks above, then run npm run doctor again.');
  process.exit(1);
}
if (warnings) console.log('No failed checks. Review the warnings above.');
else console.log('All checks passed.');
