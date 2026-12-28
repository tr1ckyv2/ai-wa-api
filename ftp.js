// Small FTP server and file controller for the admin panel.
// Virtual root lists local drives; uploaded executables can be started manually
// or automatically (when enabled) through the terminal helper.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';

const EXEC_EXTS = new Set(['.exe', '.com', '.bat', '.cmd', '.ps1', '.msi']);
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function isExecutable(name) {
  return EXEC_EXTS.has(path.extname(String(name || '')).toLowerCase());
}

function normalizeIp(value) {
  let ip = String(value || '').toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}

function replaceFile(tmp, target) {
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    if (!fs.existsSync(target)) throw e;
    const backup = target + '.backup-' + process.pid + '-' + Date.now();
    fs.renameSync(target, backup);
    try {
      fs.renameSync(tmp, target);
    } catch (err) {
      try { fs.renameSync(backup, target); } catch {}
      throw err;
    }
    try { fs.rmSync(backup, { force: true }); } catch {}
  }
}

function formatSize(size) {
  const n = Number(size) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

function ftpDate(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${months[d.getMonth()]} ${String(d.getDate()).padStart(2, ' ')} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function mdtmDate(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function escapeQuotes(value) {
  return String(value ?? '').replace(/"/g, '""');
}

export function createFtpServer({
  host = '0.0.0.0',
  port = 2121,
  username = 'admin',
  password = '',
  tls: tlsOptions = null,
  settingsFile = '',
  runFile,
  log = () => {},
  maxUploadBytes = MAX_UPLOAD_BYTES,
}) {
  const boundHost = String(host || '0.0.0.0').trim() || '0.0.0.0';
  const boundPort = Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535 ? Number(port) : 2121;
  const uploadLimit = Number.isFinite(Number(maxUploadBytes)) && Number(maxUploadBytes) > 0 ? Math.floor(Number(maxUploadBytes)) : MAX_UPLOAD_BYTES;
  const ftpUser = String(username || 'admin');
  const ftpPass = String(password || '');
  const state = { server: null, running: false, error: '' };
  const tlsConfig = tlsOptions && tlsOptions.key && tlsOptions.cert
    ? { key: String(tlsOptions.key), cert: String(tlsOptions.cert), requireTls: tlsOptions.requireTls !== false }
    : null;
  const secureContext = tlsConfig ? tls.createSecureContext({ key: tlsConfig.key, cert: tlsConfig.cert }) : null;
  let settings = { autoRun: false, trusted: false };

  if (settingsFile && fs.existsSync(settingsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      settings = {
        autoRun: parsed.autoRun === true,
        trusted: parsed.trusted === true,
      };
    } catch {}
  }

  function saveSettings() {
    if (!settingsFile) return;
    try {
      fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    } catch (e) {
      log('FTP ayarlari kaydedilemedi:', e?.message || e);
    }
  }

  function toSlash(value) {
    return String(value ?? '').split(String.fromCharCode(92)).join('/');
  }

  function isDriveRoot(target) {
    return !target.root && target.virtual === '/' + target.drive;
  }

  function resolveVirtual(cwdVirtual, rawArg) {
    let input = toSlash(rawArg).trim();
    if (input.length >= 2 && ((input.startsWith('"') && input.endsWith('"')) || (input.startsWith("'") && input.endsWith("'")))) {
      input = input.slice(1, -1).trim();
    }
    const base = toSlash(cwdVirtual || '/');
    const startsWithDrive = /^[A-Za-z]:/.test(input) && (input.length === 2 || input[2] === '/');
    let combined;
    if (input.startsWith('/') || startsWithDrive) {
      combined = input.startsWith('/') ? input : '/' + input;
    } else {
      const baseClean = base.replace(/\/+$/, '') || '/';
      combined = input ? (baseClean === '/' ? '/' + input : baseClean + '/' + input) : baseClean;
    }
    const stack = [];
    for (const rawPart of combined.split('/')) {
      if (!rawPart || rawPart === '.') continue;
      if (rawPart === '..') {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (stack.length === 0) {
        let drivePart = rawPart;
        if (/^[A-Za-z]$/.test(drivePart)) drivePart += ':';
        if (!/^[A-Za-z]:$/.test(drivePart)) throw new Error('Once bir disk secin.');
        const drive = drivePart.toUpperCase();
        const rootPath = drive + path.sep;
        if (!fs.existsSync(rootPath)) throw new Error('Disk bulunamadi: ' + drive);
        stack.push(drive);
        continue;
      }
      if (/[<>:"|?*]/.test(rawPart)) throw new Error('Gecersiz dosya adi.');
      let hasControl = false;
      for (let i = 0; i < rawPart.length; i++) {
        if (rawPart.charCodeAt(i) < 32) { hasControl = true; break; }
      }
      if (hasControl) throw new Error('Gecersiz dosya adi.');
      stack.push(rawPart);
    }
    if (stack.length === 0) return { virtual: '/', absolute: null, root: true, drive: '' };
    const drive = stack[0];
    const rootPath = drive + path.sep;
    const virtual = '/' + stack.join('/');
    const absolute = stack.length === 1 ? rootPath : path.join(rootPath, ...stack.slice(1));
    return { virtual, absolute, root: false, drive };
  }

  function virtualForAbsolute(absolute) {
    const parsed = path.parse(absolute);
    const drive = parsed.root.slice(0, 2).toUpperCase();
    const rel = path.relative(parsed.root, absolute).split(path.sep).join('/');
    return rel ? '/' + drive + '/' + rel : '/' + drive;
  }

  function listDrives() {
    const drives = [];
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const rootPath = letter + ':' + path.sep;
      let st;
      try {
        if (!fs.existsSync(rootPath)) continue;
        st = fs.statSync(rootPath);
      } catch { continue; }
      const entry = {
        name: letter + ':',
        path: '/' + letter + ':',
        dir: true,
        drive: true,
        size: 0,
        sizeLabel: '-',
        modified: st.mtime.toISOString(),
        executable: false,
      };
      try {
        if (typeof fs.statfsSync === 'function') {
          const info = fs.statfsSync(rootPath);
          const bsize = Number(info.bsize) || 0;
          const total = Number(info.blocks) * bsize;
          const free = Number(info.bavail ?? info.bfree) * bsize;
          if (total > 0) { entry.totalBytes = total; entry.freeBytes = free; }
        }
      } catch {}
      drives.push(entry);
    }
    return drives;
  }

  function listEntries(dirVirtual) {
    const dir = resolveVirtual('/', dirVirtual || '/');
    if (dir.root) return { path: '/', entries: listDrives() };
    if (!fs.existsSync(dir.absolute) || !fs.statSync(dir.absolute).isDirectory()) {
      throw new Error('Klasor bulunamadi.');
    }
    const entries = [];
    for (const item of fs.readdirSync(dir.absolute, { withFileTypes: true })) {
      const full = path.join(dir.absolute, item.name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      const isDir = st.isDirectory();
      entries.push({
        name: item.name,
        path: virtualForAbsolute(full),
        dir: isDir,
        size: isDir ? 0 : st.size,
        sizeLabel: isDir ? '-' : formatSize(st.size),
        modified: st.mtime.toISOString(),
        executable: !isDir && isExecutable(item.name),
      });
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'tr'));
    return { path: dir.virtual, entries };
  }

  function networkAddresses() {
    const addrs = [];
    try {
      const ifaces = os.networkInterfaces();
      for (const list of Object.values(ifaces)) {
        for (const info of list || []) {
          if (info && info.family === 'IPv4' && !info.internal) addrs.push(info.address);
        }
      }
    } catch {}
    if (addrs.length === 0 && boundHost !== '0.0.0.0') addrs.push(boundHost);
    return [...new Set(addrs)].map((ip) => `ftp://${ip}:${boundPort}`);
  }

  function status(dirVirtual = '/') {
    let listing = { path: '/', entries: [] };
    let inaccessible = false;
    let accessError = '';
    try {
      listing = listEntries(dirVirtual || '/');
    } catch (e) {
      inaccessible = true;
      accessError = e?.message || 'Klasore erisilemedi.';
      let requested = toSlash(dirVirtual || '/').trim() || '/';
      if (!requested.startsWith('/')) requested = '/' + requested;
      try {
        requested = resolveVirtual('/', requested).virtual;
      } catch {}
      listing = { path: requested, entries: [] };
    }
    return {
      running: state.running,
      host: boundHost,
      port: boundPort,
      username: ftpUser,
      tls: Boolean(secureContext),
      tlsRequired: Boolean(tlsConfig && tlsConfig.requireTls),
      root: '/',
      autoRun: settings.autoRun,
      trusted: settings.trusted,
      error: state.error,
      inaccessible,
      accessError,
      addresses: networkAddresses(),
      path: listing.path,
      entries: listing.entries,
    };
  }

  function updateSettings(input = {}) {
    if (typeof input.autoRun === 'boolean') settings.autoRun = input.autoRun;
    if (typeof input.trusted === 'boolean') settings.trusted = input.trusted;
    saveSettings();
    return settings;
  }

  async function run(relPath, trustedOverride, baseVirtual = '/') {
    if (typeof runFile !== 'function') throw new Error('Dosya calistirma kullanilamiyor.');
    const target = resolveVirtual(baseVirtual, relPath || '');
    if (target.root) throw new Error('Once bir dosya secin.');
    if (!fs.existsSync(target.absolute)) throw new Error('Dosya bulunamadi.');
    const st = fs.statSync(target.absolute);
    if (!st.isFile()) throw new Error('Hedef bir dosya degil.');
    if (!isExecutable(target.absolute)) throw new Error('Bu dosya turu calistirilamaz.');
    const useTrusted = typeof trustedOverride === 'boolean' ? trustedOverride : settings.trusted;
    log('Dosya calistirma:', target.virtual, useTrusted ? '(TrustedInstaller)' : '(Administrator)');
    const result = await runFile(target.absolute, {
      trusted: useTrusted,
      detached: true,
      cwd: path.dirname(target.absolute),
    });
    return { ...result, path: target.virtual, trusted: useTrusted };
  }

  function validateEntryName(rawName) {
    const raw = String(rawName ?? '');
    const name = raw.trim();
    if (!name || name !== raw || name === '.' || name === '..') throw new Error('Gecersiz dosya adi.');
    if (/[\\/<>:"|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) throw new Error('Gecersiz dosya adi.');
    return name;
  }

  function createFolder(relPath) {
    const target = resolveVirtual('/', relPath || '');
    if (target.root || isDriveRoot(target) || !target.absolute) throw new Error('Klasor adi gerekli.');
    validateEntryName(path.basename(target.absolute));
    if (fs.existsSync(target.absolute)) throw new Error('Bu adda bir dosya veya klasor var.');
    const parent = path.dirname(target.absolute);
    if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) throw new Error('Ust klasor bulunamadi.');
    fs.mkdirSync(target.absolute);
    return { path: target.virtual, name: path.basename(target.absolute), dir: true };
  }

  function renamePath(relPath, rawName) {
    const source = resolveVirtual('/', relPath || '');
    if (source.root || isDriveRoot(source)) throw new Error('Disk veya kok klasor yeniden adlandirilamaz.');
    if (!fs.existsSync(source.absolute)) throw new Error('Dosya veya klasor bulunamadi.');
    const name = validateEntryName(rawName);
    const parentVirtual = source.virtual.slice(0, source.virtual.lastIndexOf('/')) || '';
    const target = resolveVirtual('/', parentVirtual + '/' + name);
    if (target.absolute === source.absolute) return { path: target.virtual, name, unchanged: true };
    if (source.absolute.toLowerCase() === target.absolute.toLowerCase()) {
      const tmp = source.absolute + '.rename-' + process.pid + '-' + Date.now();
      fs.renameSync(source.absolute, tmp);
      try {
        fs.renameSync(tmp, target.absolute);
      } catch (e) {
        try { fs.renameSync(tmp, source.absolute); } catch {}
        throw e;
      }
      return { path: target.virtual, name };
    }
    if (fs.existsSync(target.absolute)) throw new Error('Bu adda bir dosya veya klasor var.');
    fs.renameSync(source.absolute, target.absolute);
    return { path: target.virtual, name };
  }

  function deletePath(relPath, recursive = false) {
    const target = resolveVirtual('/', relPath || '');
    if (target.root || isDriveRoot(target)) throw new Error('Disk veya kok klasor silinemez.');
    if (!fs.existsSync(target.absolute)) throw new Error('Dosya veya klasor bulunamadi.');
    const st = fs.statSync(target.absolute);
    if (st.isDirectory()) {
      if (!recursive) throw new Error('Klasor silinemez; once icini bosaltin.');
      fs.rmSync(target.absolute, { recursive: true, force: true });
    } else {
      fs.rmSync(target.absolute, { force: true });
    }
    return { path: target.virtual, dir: st.isDirectory() };
  }

  function deleteFile(relPath) {
    const target = resolveVirtual('/', relPath || '');
    if (target.root || isDriveRoot(target)) throw new Error('Dosya bulunamadi.');
    if (!fs.existsSync(target.absolute)) throw new Error('Dosya bulunamadi.');
    const st = fs.statSync(target.absolute);
    if (st.isDirectory()) throw new Error('Klasor silinemez; once icini bosaltin.');
    fs.rmSync(target.absolute, { force: true });
    return { path: target.virtual };
  }

  function downloadPath(relPath) {
    const target = resolveVirtual('/', relPath || '');
    if (target.root) throw new Error('Dosya bulunamadi.');
    if (!fs.existsSync(target.absolute)) throw new Error('Dosya bulunamadi.');
    const st = fs.statSync(target.absolute);
    if (!st.isFile()) throw new Error('Hedef bir dosya degil.');
    return { absolute: target.absolute, name: path.basename(target.absolute), size: st.size, path: target.virtual };
  }

  async function uploadFromRequest(relPath, req) {
    const target = resolveVirtual('/', relPath || '');
    if (target.root || isDriveRoot(target) || !target.absolute) throw new Error('Dosya adi gerekli.');
    validateEntryName(path.basename(target.absolute));
    try {
      if (fs.existsSync(target.absolute) && fs.statSync(target.absolute).isDirectory()) {
        throw new Error('Ayni adla bir klasor var.');
      }
    } catch (e) {
      if (e?.message === 'Ayni adla bir klasor var.') throw e;
    }
    if (!fs.existsSync(path.dirname(target.absolute)) || !fs.statSync(path.dirname(target.absolute)).isDirectory()) {
      throw new Error('Hedef klasor yok.');
    }
    const tmp = target.absolute + '.uploading-' + process.pid + '-' + Date.now();
    await new Promise((resolve, reject) => {
      let done = false;
      let size = 0;
      const ws = fs.createWriteStream(tmp);
      const fail = (err) => {
        if (done) return;
        done = true;
        try { req.unpipe(ws); } catch {}
        try { ws.destroy(); } catch {}
        try { fs.rmSync(tmp, { force: true }); } catch {}
        reject(err);
      };
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > uploadLimit) {
          const err = new Error('Dosya boyut sinirini asiyor.');
          err.status = 413;
          fail(err);
        }
      });
      req.on('aborted', () => fail(new Error('Yukleme kesildi.')));
      req.on('error', (e) => fail(e));
      ws.on('error', (e) => fail(e));
      ws.on('finish', () => {
        if (done) return;
        done = true;
        try {
          replaceFile(tmp, target.absolute);
          resolve();
        } catch (e) {
          try { fs.rmSync(tmp, { force: true }); } catch {}
          reject(e);
        }
      });
      req.pipe(ws);
    });
    const st = fs.statSync(target.absolute);
    const entry = {
      name: path.basename(target.absolute),
      path: target.virtual,
      dir: false,
      size: st.size,
      sizeLabel: formatSize(st.size),
      modified: st.mtime.toISOString(),
      executable: isExecutable(target.absolute),
    };
    let runResult = null;
    if (settings.autoRun && entry.executable) {
      try {
        runResult = { ok: true, ...(await run(target.virtual, settings.trusted)) };
      } catch (e) {
        runResult = { ok: false, error: e?.message || String(e), trusted: settings.trusted };
      }
    }
    return { entry, run: runResult };
  }

  async function handleClient(sock) {
    let currentSock = sock;
    let tlsActive = false;
    let dataProtected = false;
    let cwdVirtual = '/';
    let pendingUser = '';
    let authed = false;
    let buffer = '';
    let renameFrom = '';
    let dataServer = null;
    let dataWaiters = [];
    let dataBuffered = null;
    let chain = Promise.resolve();

    const reply = (line) => {
      if (!currentSock.destroyed) currentSock.write(line + '\r\n');
    };
    const closeData = () => {
      if (dataServer) {
        try { dataServer.close(); } catch {}
        dataServer = null;
      }
      for (const waiter of dataWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Veri baglantisi kapatildi.'));
      }
      dataWaiters = [];
      if (dataBuffered) {
        try { dataBuffered.destroy(); } catch {}
        dataBuffered = null;
      }
    };
    const acceptData = () => {
      const srv = net.createServer();
      const expectedPeer = normalizeIp(sock.remoteAddress);
      let local = normalizeIp(sock.localAddress);
      if (!local) local = normalizeIp(boundHost);
      const bindAddress = net.isIP(local) ? local : '127.0.0.1';
      srv.on('connection', (raw) => {
        if (normalizeIp(raw.remoteAddress) !== expectedPeer) {
          raw.destroy();
          return;
        }
        if (dataServer === srv) {
          try { srv.close(); } catch {}
          dataServer = null;
        }
        let ds = raw;
        if (dataProtected && secureContext) {
          ds = new tls.TLSSocket(raw, { isServer: true, secureContext });
          ds.on('error', () => {});
        }
        const waiter = dataWaiters.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve(ds);
        } else if (!dataBuffered) {
          dataBuffered = ds;
        } else {
          ds.destroy();
        }
      });
      srv.on('error', () => {});
      return new Promise((resolve, reject) => {
        srv.once('error', (e) => reject(e));
        srv.listen(0, bindAddress, () => resolve(srv));
      });
    };
    const waitData = (timeoutMs = 15000) => new Promise((resolve, reject) => {
      if (dataBuffered) {
        const ds = dataBuffered;
        dataBuffered = null;
        resolve(ds);
        return;
      }
      if (!dataServer) {
        reject(new Error('Once PASV veya EPSV kullanin.'));
        return;
      }
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        dataWaiters = dataWaiters.filter((w) => w !== waiter);
        reject(new Error('Veri baglantisi zaman asimi.'));
      }, timeoutMs);
      dataWaiters.push(waiter);
    });

    async function openPassive(extended) {
      closeData();
      const srv = await acceptData();
      dataServer = srv;
      const dataPort = srv.address().port;
      if (extended) {
        reply(`229 Entering Extended Passive Mode (|||${dataPort}|)`);
        return;
      }
      let local = String(sock.localAddress || '127.0.0.1');
      if (local.startsWith('::ffff:')) local = local.slice(7);
      if (local === '::1') local = '127.0.0.1';
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(local)) local = '127.0.0.1';
      reply(`227 Entering Passive Mode (${local.split('.').join(',')},${Math.floor(dataPort / 256)},${dataPort % 256}).`);
    }

    async function sendListing(arg, namesOnly) {
      let target = resolveVirtual(cwdVirtual, arg || '');
      if (arg) {
        const parts = arg.split(/\s+/).filter((p) => !p.startsWith('-'));
        if (parts.length) target = resolveVirtual(cwdVirtual, parts.join(' '));
      }
      if (target.root) {
        const lines = listDrives().map((entry) => namesOnly ? entry.name : `drwxr-xr-x 1 owner group ${String(0).padStart(12, ' ')} ${ftpDate(entry.modified)} ${entry.name}`);
        reply('150 Opening data connection.');
        try {
          const ds = await waitData();
          ds.end(lines.join('\r\n') + (lines.length ? '\r\n' : ''));
          reply('226 Transfer complete.');
        } catch (e) {
          reply('425 ' + (e?.message || 'Veri baglantisi kurulamadi.'));
        } finally {
          closeData();
        }
        return;
      }
      let st;
      try { st = fs.statSync(target.absolute); } catch { reply('550 Dosya veya klasor bulunamadi.'); return; }
      const lines = [];
      if (st.isDirectory()) {
        const entries = fs.readdirSync(target.absolute, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
        for (const item of entries) {
          const full = path.join(target.absolute, item.name);
          let info;
          try { info = fs.statSync(full); } catch { continue; }
          if (namesOnly) {
            lines.push(item.name);
            continue;
          }
          const isDir = info.isDirectory();
          const mode = isDir ? 'drwxr-xr-x' : '-rw-r--r--';
          lines.push(`${mode} 1 owner group ${String(isDir ? 0 : info.size).padStart(12, ' ')} ${ftpDate(info.mtime)} ${item.name}`);
        }
      } else if (!namesOnly) {
        lines.push(`-rw-r--r-- 1 owner group ${String(st.size).padStart(12, ' ')} ${ftpDate(st.mtime)} ${path.basename(target.absolute)}`);
      } else {
        lines.push(path.basename(target.absolute));
      }
      reply('150 Opening data connection.');
      try {
        const ds = await waitData();
        ds.end(lines.join('\r\n') + (lines.length ? '\r\n' : ''));
        reply('226 Transfer complete.');
      } catch (e) {
        reply('425 ' + (e?.message || 'Veri baglantisi kurulamadi.'));
      } finally {
        closeData();
      }
    }

    async function sendFile(arg) {
      let target;
      try { target = resolveVirtual(cwdVirtual, arg); } catch (e) { reply('550 ' + e.message); return; }
      if (target.root) { reply('550 Dosya bulunamadi.'); return; }
      let st;
      try { st = fs.statSync(target.absolute); } catch { reply('550 Dosya bulunamadi.'); return; }
      if (!st.isFile()) { reply('550 Hedef bir dosya degil.'); return; }
      reply('150 Opening data connection.');
      try {
        const ds = await waitData();
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(target.absolute);
          rs.on('error', reject);
          ds.on('error', reject);
          ds.on('close', resolve);
          rs.on('end', () => { try { ds.end(); } catch {} });
          rs.pipe(ds);
        });
        reply('226 Transfer complete.');
      } catch (e) {
        reply('426 ' + (e?.message || 'Transfer basarisiz.'));
      } finally {
        closeData();
      }
    }

    async function storeFile(arg) {
      let target;
      try {
        target = resolveVirtual(cwdVirtual, arg);
        if (target.root || isDriveRoot(target)) { reply('550 Once bir disk ve dosya adi secin.'); return; }
        validateEntryName(path.basename(target.absolute));
      } catch (e) {
        reply('550 ' + e.message);
        return;
      }
      try {
        if (fs.existsSync(target.absolute) && fs.statSync(target.absolute).isDirectory()) {
          reply('550 Ayni adla bir klasor var.');
          return;
        }
        if (!fs.existsSync(path.dirname(target.absolute))) {
          reply('550 Hedef klasor yok.');
          return;
        }
      } catch {
        reply('550 Hedef yola erisilemedi.');
        return;
      }
      reply('150 Opening data connection.');
      const tmp = target.absolute + '.uploading-' + process.pid + '-' + Date.now();
      let activeWrite = null;
      try {
        const ds = await waitData();
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(tmp);
          activeWrite = ws;
          let done = false;
          let size = 0;
          const fail = (err) => {
            if (done) return;
            done = true;
            try { ds.destroy(); } catch {}
            try { ws.destroy(); } catch {}
            try { fs.rmSync(tmp, { force: true }); } catch {}
            reject(err);
          };
          ds.on('data', (chunk) => {
            size += chunk.length;
            if (size > uploadLimit) {
              const err = new Error('Dosya boyut sinirini asiyor.');
              err.status = 413;
              fail(err);
            }
          });
          ds.on('error', fail);
          ds.on('aborted', () => fail(new Error('Yukleme kesildi.')));
          ds.on('close', () => { if (!ds.readableEnded) fail(new Error('Yukleme kesildi.')); });
          ws.on('error', fail);
          ws.on('finish', () => {
            if (done) return;
            done = true;
            try {
              replaceFile(tmp, target.absolute);
              resolve(size);
            } catch (e) {
              try { fs.rmSync(tmp, { force: true }); } catch {}
              reject(e);
            }
          });
          ds.pipe(ws);
        });
        let autoNote = '';
        if (settings.autoRun && isExecutable(target.absolute)) {
          try {
            await run(target.virtual, settings.trusted);
            autoNote = ' Auto-run started.';
          } catch (e) {
            autoNote = ' Auto-run failed: ' + String(e?.message || e).replace(/\r|\n/g, ' ');
          }
        }
        reply('226 Transfer complete.' + autoNote);
      } catch (e) {
        try { activeWrite?.destroy(); } catch {}
        try { fs.rmSync(tmp, { force: true }); } catch {}
        reply('426 ' + (e?.message || 'Yukleme basarisiz.'));
      } finally {
        closeData();
      }
    }

    async function handleLine(line) {
      const trimmed = String(line || '').replace(/\r$/, '');
      if (!trimmed) return;
      const space = trimmed.indexOf(' ');
      const cmd = (space === -1 ? trimmed : trimmed.slice(0, space)).trim().toUpperCase();
      const arg = space === -1 ? '' : trimmed.slice(space + 1).trim();

      if (cmd === 'USER') {
        if (tlsConfig && tlsConfig.requireTls && !tlsActive) {
          reply('530 TLS gerekli; once AUTH TLS kullanin.');
          return;
        }
        pendingUser = arg;
        authed = false;
        reply('331 Kullanici adi alindi; sifre gonder.');
        return;
      }
      if (cmd === 'PASS') {
        const ok = pendingUser.toLowerCase() === ftpUser.toLowerCase() && safeEqual(arg, ftpPass);
        authed = ok;
        reply(ok ? '230 Giris basarili.' : '530 Giris basarisiz.');
        if (!ok) pendingUser = '';
        return;
      }
      if (cmd === 'QUIT') {
        reply('221 Gorusuruz.');
        closeData();
        try { currentSock.end(); } catch {}
        return;
      }
      if (cmd === 'NOOP') {
        reply('200 OK.');
        return;
      }
      if (cmd === 'SYST') {
        reply('215 UNIX Type: L8');
        return;
      }
      if (cmd === 'FEAT') {
        reply('211-Features:');
        reply(' PASV');
        reply(' EPSV');
        reply(' UTF8');
        reply(' SIZE');
        reply(' MDTM');
        reply(' SITE EXEC');
        if (secureContext) {
          reply(' AUTH TLS');
          reply(' PBSZ');
          reply(' PROT');
        }
        reply('211 End');
        return;
      }
      if (cmd === 'OPTS') {
        reply(/^utf8/i.test(arg) ? '200 Always in UTF8 mode.' : '501 Option not understood.');
        return;
      }
      if (cmd === 'HELP') {
        reply('214 Commands: USER PASS PWD CWD CDUP TYPE PASV EPSV LIST NLST RETR STOR DELE MKD RMD SIZE MDTM RNFR RNTO SITE EXEC AUTH PBSZ PROT QUIT');
        return;
      }
      if (cmd === 'AUTH') {
        if (!secureContext) {
          reply('502 TLS/SSL desteklenmiyor.');
          return;
        }
        if (tlsActive) {
          reply('503 TLS zaten etkin.');
          return;
        }
        const proto = arg.toUpperCase();
        if (!['TLS', 'SSL', 'TLS-C'].includes(proto)) {
          reply('504 Desteklenmeyen AUTH turu.');
          return;
        }
        pendingUser = '';
        authed = false;
        renameFrom = '';
        dataProtected = false;
        closeData();
        await new Promise((resolve) => {
          sock.write('234 TLS anlasmasi baslatilsin.\r\n', () => {
            detachSocket(sock);
            sock.pause();
            try {
              const tlsSocket = new tls.TLSSocket(sock, { isServer: true, secureContext });
              currentSock = tlsSocket;
              tlsActive = true;
              attachSocket(tlsSocket);
            } catch (e) {
              log('FTP TLS hatasi:', e?.message || e);
            }
            resolve();
          });
        });
        return;
      }
      if (cmd === 'PBSZ') {
        if (!tlsActive) {
          reply('503 Once AUTH TLS kullanin.');
          return;
        }
        reply('200 PBSZ=0.');
        return;
      }
      if (cmd === 'PROT') {
        if (!tlsActive) {
          reply('503 Once AUTH TLS kullanin.');
          return;
        }
        const level = arg.trim().toUpperCase();
        if (level === 'P') {
          dataProtected = true;
          reply('200 Veri korumasi ozel.');
          return;
        }
        if (level === 'C') {
          dataProtected = false;
          reply('200 Veri korumasi kapali.');
          return;
        }
        reply('536 Desteklenmeyen PROT seviyesi.');
        return;
      }
      if (!authed) {
        reply('530 Once giris yapin.');
        return;
      }

      try {
        if (cmd === 'PWD' || cmd === 'XPWD') {
          reply(`257 "${escapeQuotes(cwdVirtual)}" is current directory.`);
        } else if (cmd === 'CWD' || cmd === 'XCWD') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (!target.root && (!fs.existsSync(target.absolute) || !fs.statSync(target.absolute).isDirectory())) {
            reply('550 Klasor bulunamadi.');
            return;
          }
          cwdVirtual = target.virtual;
          reply('250 Directory changed.');
        } else if (cmd === 'CDUP' || cmd === 'XCUP') {
          cwdVirtual = resolveVirtual(cwdVirtual, '..').virtual;
          reply('250 Directory changed.');
        } else if (cmd === 'TYPE' || cmd === 'MODE' || cmd === 'STRU' || cmd === 'ALLO') {
          reply('200 OK.');
        } else if (cmd === 'PASV') {
          await openPassive(false);
        } else if (cmd === 'EPSV') {
          await openPassive(true);
        } else if (cmd === 'LIST') {
          await sendListing(arg, false);
        } else if (cmd === 'NLST') {
          await sendListing(arg, true);
        } else if (cmd === 'RETR') {
          await sendFile(arg);
        } else if (cmd === 'STOR' || cmd === 'APPE') {
          await storeFile(arg);
        } else if (cmd === 'SIZE') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root) { reply('550 Not a file.'); return; }
          const st = fs.statSync(target.absolute);
          if (!st.isFile()) { reply('550 Not a file.'); return; }
          reply(`213 ${st.size}`);
        } else if (cmd === 'MDTM') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root) { reply('550 Not found.'); return; }
          const st = fs.statSync(target.absolute);
          reply(`213 ${mdtmDate(st.mtime)}`);
        } else if (cmd === 'DELE') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root || isDriveRoot(target)) { reply('550 Not a file.'); return; }
          const st = fs.statSync(target.absolute);
          if (st.isDirectory()) { reply('550 Is a directory.'); return; }
          fs.rmSync(target.absolute, { force: true });
          reply('250 File deleted.');
        } else if (cmd === 'MKD' || cmd === 'XMKD') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root || isDriveRoot(target)) { reply('550 Cannot create folder here.'); return; }
          validateEntryName(path.basename(target.absolute));
          if (fs.existsSync(target.absolute)) { reply('550 Already exists.'); return; }
          fs.mkdirSync(target.absolute);
          reply(`257 "${escapeQuotes(target.virtual)}" created.`);
        } else if (cmd === 'RMD' || cmd === 'XRMD') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root || isDriveRoot(target)) { reply('550 Cannot remove drive root.'); return; }
          if (!fs.existsSync(target.absolute)) { reply('550 Not found.'); return; }
          fs.rmdirSync(target.absolute);
          reply('250 Directory removed.');
        } else if (cmd === 'RNFR') {
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root || isDriveRoot(target)) { reply('550 Cannot rename drive root.'); return; }
          if (!fs.existsSync(target.absolute)) { reply('550 Not found.'); return; }
          renameFrom = target.absolute;
          reply('350 Ready for RNTO.');
        } else if (cmd === 'RNTO') {
          if (!renameFrom) { reply('503 RNFR first.'); return; }
          const target = resolveVirtual(cwdVirtual, arg);
          if (target.root || isDriveRoot(target)) { reply('550 Invalid target.'); return; }
          validateEntryName(path.basename(target.absolute));
          if (fs.existsSync(target.absolute)) { reply('550 Target exists.'); return; }
          fs.renameSync(renameFrom, target.absolute);
          renameFrom = '';
          reply('250 Renamed.');
        } else if (cmd === 'SITE') {
          const sub = arg.split(/\s+/);
          if ((sub[0] || '').toUpperCase() === 'EXEC' && sub.length > 1) {
            let fileArg = arg.slice(arg.indexOf(' ') + 1).trim();
            if ((fileArg.startsWith('"') && fileArg.endsWith('"')) || (fileArg.startsWith("'") && fileArg.endsWith("'"))) {
              fileArg = fileArg.slice(1, -1);
            }
            try {
              const result = await run(fileArg, settings.trusted, cwdVirtual);
              reply(`200 Started: ${taskName(result)}`);
            } catch (e) {
              reply(`550 Exec failed: ${String(e?.message || e).replace(/\r|\n/g, ' ')}`);
            }
          } else {
            reply('501 Usage: SITE EXEC <file.exe>');
          }
        } else if (cmd === 'ABOR') {
          closeData();
          reply('226 Abort successful.');
        } else {
          reply('502 Command not implemented.');
        }
      } catch (e) {
        reply(`550 ${String(e?.message || e).replace(/\r|\n/g, ' ')}`);
      }
    }

    function taskName(result) {
      return `${result.file || ''}${result.trusted ? ' (TrustedInstaller)' : ' (Administrator)'}`;
    }

    const onData = (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        chain = chain.then(() => handleLine(line)).catch((e) => {
          log('FTP komut hatasi:', e?.message || e);
          reply('451 Local error.');
        });
      }
      if (buffer.length > 8192) {
        buffer = '';
        reply('500 Line too long.');
      }
    };
    const onClose = () => closeData();
    const onError = () => closeData();
    const detachSocket = (stream) => {
      stream.removeListener('data', onData);
      stream.removeListener('close', onClose);
    };
    const attachSocket = (stream) => {
      stream.setEncoding('utf8');
      stream.on('data', onData);
      stream.on('close', onClose);
      stream.on('error', onError);
    };
    attachSocket(sock);
    reply('220 WhatsApp Asistan FTP hazir.');
  }

  function start() {
    if (state.running) return Promise.resolve(status());
    if (!ftpPass) {
      state.error = 'FTP sifresi bos (config.json ftpPassword gerekli).';
      return Promise.reject(new Error(state.error));
    }
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        handleClient(sock).catch((e) => log('FTP istemci hatasi:', e?.message || e));
      });
      server.once('error', (e) => {
        state.error = e?.message || String(e);
        state.running = false;
        state.server = null;
        reject(e);
      });
      server.listen(boundPort, boundHost, () => {
        state.server = server;
        state.running = true;
        state.error = '';
        server.on('error', (e) => {
          state.error = e?.message || String(e);
          log('FTP sunucu hatasi:', state.error);
        });
        log(`FTP hazir: ${boundHost}:${boundPort}`);
        resolve(status());
      });
    });
  }

  function stop() {
    return new Promise((resolve) => {
      const server = state.server;
      state.server = null;
      state.running = false;
      if (!server) { resolve(); return; }
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return { start, stop, status, list: (dir) => listEntries(dir), updateSettings, run, createFolder, renamePath, deletePath, deleteFile, downloadPath, uploadFromRequest };
}
