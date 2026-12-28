// Persistent tests for full-disk FTP/web access and inaccessible-folder errors.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFtpServer } from '../ftp.js';
import { loadFtpTls } from '../ftp-tls.js';
import { startAdminServer } from '../admin.js';

const isWindows = process.platform === 'win32';
const skip = isWindows ? false : 'Windows drive tests';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function toVirtual(absPath) {
  const resolved = path.resolve(absPath);
  const parsed = path.parse(resolved);
  const drive = parsed.root.slice(0, 2).toUpperCase();
  const rel = path.relative(parsed.root, resolved).split(path.sep).join('/');
  return rel ? '/' + drive + '/' + rel : '/' + drive;
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

class MiniFtp extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    socket.setEncoding('utf8');
    this.onData = (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\r\n')) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        this.push(line);
      }
    };
    socket.on('data', this.onData);
    socket.on('error', () => {});
  }
  detach() {
    this.socket.removeListener('data', this.onData);
  }
  push(line) {
    if (this.waiters.length) this.waiters.shift().resolve(line);
    else this.queue.push(line);
  }
  nextReply() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('FTP reply timeout')), 5000);
      this.waiters.push({ resolve: (line) => { clearTimeout(timer); resolve(line); } });
    });
  }
  async cmd(line) {
    this.socket.write(line + '\r\n');
    return await this.nextReply();
  }
}

async function openPassive(ftp, { secure = false } = {}) {
  const reply = await ftp.cmd('PASV');
  const m = /\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(reply);
  assert.ok(m, 'PASV reply: ' + reply);
  assert.match(reply, /^227 Entering Passive Mode \(127,0,0,1,/);
  const port = Number(m[5]) * 256 + Number(m[6]);
  const data = secure
    ? tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, servername: 'localhost' })
    : net.connect(port, '127.0.0.1');
  data.on('error', () => {});
  await once(data, secure ? 'secureConnect' : 'connect');
  return data;
}

async function passiveListing(ftp, command) {
  const data = await openPassive(ftp);
  const chunks = [];
  data.on('data', (chunk) => chunks.push(chunk));
  const closed = once(data, 'close');
  const first = await ftp.cmd(command);
  assert.match(first, /^150/);
  const done = await ftp.nextReply();
  assert.match(done, /^226/);
  await closed;
  data.destroy();
  return Buffer.concat(chunks).toString('utf8');
}

async function passiveStore(ftp, name, content) {
  const data = await openPassive(ftp);
  const first = await ftp.cmd('STOR ' + name);
  assert.match(first, /^150/);
  data.end(content);
  const done = await ftp.nextReply();
  assert.match(done, /^226/);
  data.destroy();
}

async function passiveRetr(ftp, name) {
  const data = await openPassive(ftp);
  const chunks = [];
  data.on('data', (chunk) => chunks.push(chunk));
  const closed = once(data, 'close');
  const first = await ftp.cmd('RETR ' + name);
  assert.match(first, /^150/);
  await closed;
  const done = await ftp.nextReply();
  assert.match(done, /^226/);
  data.destroy();
  return Buffer.concat(chunks).toString('utf8');
}

test('controller: shows drives, reads and writes outside project, and refuses root changes', { skip }, () => {
  const drive = path.parse(os.tmpdir()).root.slice(0, 2).toUpperCase();
  const driveRoot = '/' + drive;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-drive-'));
  const workDir = path.join(temp, 'work');
  const virtDir = toVirtual(workDir);
  const controller = createFtpServer({
    host: '127.0.0.1',
    port: 2121,
    username: 'admin',
    password: 'test-password',
    runFile: async () => ({ ok: true }),
    log: () => {},
  });
  try {
    const root = controller.status('/');
    assert.equal(root.inaccessible, false);
    assert.equal(root.path, '/');
    const drives = root.entries.filter((entry) => entry.drive);
    assert.ok(drives.length > 0);
    const driveEntry = drives.find((entry) => entry.name === drive);
    assert.ok(driveEntry, 'drive ' + drive + ' should be listed');
    assert.equal(driveEntry.path, driveRoot);
    assert.equal(driveEntry.dir, true);

    const top = controller.status(driveRoot);
    assert.equal(top.inaccessible, false);
    assert.equal(top.path, driveRoot);
    assert.ok(top.entries.length > 0);
    assert.ok(top.entries.every((entry) => entry.path.toLowerCase().startsWith(driveRoot.toLowerCase() + '/')));

    const created = controller.createFolder(virtDir);
    assert.equal(created.path, virtDir);
    assert.equal(fs.existsSync(workDir), true);

    return (async () => {
      const upload = await controller.uploadFromRequest(virtDir + '/a.txt', Readable.from([Buffer.from('disk-content')]));
      assert.equal(upload.entry.path, virtDir + '/a.txt');
      assert.equal(upload.run, null);
      assert.equal(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8'), 'disk-content');

      await assert.rejects(
        controller.uploadFromRequest(virtDir + '/bad.', Readable.from([Buffer.from('x')])),
        /Gecersiz dosya adi/
      );

      const listed = controller.status(virtDir);
      assert.equal(listed.inaccessible, false);
      assert.equal(listed.path, virtDir);
      assert.ok(listed.entries.some((entry) => entry.name === 'a.txt' && entry.path === virtDir + '/a.txt'));

      const download = controller.downloadPath(virtDir + '/a.txt');
      assert.equal(download.name, 'a.txt');
      assert.equal(download.size, 'disk-content'.length);
      assert.equal(fs.readFileSync(download.absolute, 'utf8'), 'disk-content');

      const fileAsFolder = controller.status(virtDir + '/a.txt');
      assert.equal(fileAsFolder.inaccessible, true);
      assert.equal(fileAsFolder.path, virtDir + '/a.txt');
      assert.deepEqual(fileAsFolder.entries, []);
      assert.ok(fileAsFolder.accessError);

      const renamed = controller.renamePath(virtDir + '/a.txt', 'b.txt');
      assert.equal(renamed.path, virtDir + '/b.txt');
      assert.equal(fs.existsSync(path.join(workDir, 'a.txt')), false);
      assert.equal(fs.readFileSync(path.join(workDir, 'b.txt'), 'utf8'), 'disk-content');

      const missing = virtDir + '/no-such-folder-' + Date.now();
      const missingStatus = controller.status(missing);
      assert.equal(missingStatus.inaccessible, true);
      assert.equal(missingStatus.path, missing);
      assert.deepEqual(missingStatus.entries, []);
      assert.notEqual(missingStatus.path, '/');
      assert.ok(missingStatus.accessError);

      assert.throws(() => controller.createFolder('/'), /Klasor adi gerekli/);
      assert.throws(() => controller.createFolder(driveRoot), /Klasor adi gerekli/);
      assert.throws(() => controller.renamePath(driveRoot, 'X'), /yeniden adlandirilamaz/);
      assert.throws(() => controller.deletePath(driveRoot, true), /silinemez/);
      assert.throws(() => controller.deleteFile(driveRoot), /Dosya bulunamadi/);
      assert.throws(() => controller.deletePath(virtDir, false), /once icini bosaltin/);
      assert.equal(fs.existsSync(workDir), true);

      controller.deletePath(virtDir, true);
      assert.equal(fs.existsSync(workDir), false);
    })().finally(() => fs.rmSync(temp, { recursive: true, force: true }));
  } catch (e) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw e;
  }
});

test('FTP protocol: root drives, CWD drive, STOR/RETR/delete outside project and inaccessible CWD error', { skip }, async () => {
  const drive = path.parse(os.tmpdir()).root.slice(0, 2).toUpperCase();
  const driveRoot = '/' + drive;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-proto-'));
  const workDir = path.join(temp, 'work');
  fs.mkdirSync(workDir);
  const virtDir = toVirtual(workDir);
  const runs = [];
  const port = await getFreePort();
  const server = createFtpServer({
    host: '127.0.0.1',
    port,
    username: 'admin',
    password: 'test-password',
    runFile: async (filePath, opts) => {
      runs.push({ filePath, trusted: opts?.trusted });
      return { ok: true, file: path.basename(filePath), trusted: opts?.trusted === true };
    },
    log: () => {},
  });
  let sock;
  let ftp;
  try {
    const started = await server.start();
    assert.equal(started.running, true);
    sock = net.connect(port, '127.0.0.1');
    ftp = new MiniFtp(sock);
    await once(sock, 'connect');
    assert.match(await ftp.nextReply(), /^220/);
    assert.match(await ftp.cmd('USER admin'), /^331/);
    assert.match(await ftp.cmd('PASS test-password'), /^230/);
    assert.match(await ftp.cmd('PWD'), /^257 "\/" /);

    const rootList = await passiveListing(ftp, 'NLST /');
    assert.ok(rootList.split(/\r?\n/).includes(drive), 'root list should include ' + drive + ': ' + rootList);

    assert.match(await ftp.cmd('CWD ' + drive), /^250/);
    assert.match(await ftp.cmd('PWD'), new RegExp('^257 "' + driveRoot.replace(':', ':') + '" '));
    assert.match(await ftp.cmd('CWD ' + virtDir), /^250/);
    assert.match(await ftp.cmd('PWD'), /^257 /);

    await passiveStore(ftp, 'ftp-test.txt', 'ftp disk write');
    assert.equal(fs.readFileSync(path.join(workDir, 'ftp-test.txt'), 'utf8'), 'ftp disk write');
    assert.match(await ftp.cmd('SIZE ftp-test.txt'), /^213 14$/);
    assert.equal(await passiveRetr(ftp, 'ftp-test.txt'), 'ftp disk write');

    fs.writeFileSync(path.join(workDir, 'fake.exe'), 'not-a-real-exe');
    assert.match(await ftp.cmd('SITE EXEC fake.exe'), /^200 Started: fake\.exe \(Administrator\)/);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].filePath, path.join(workDir, 'fake.exe'));
    assert.equal(runs[0].trusted, false);
    assert.match(await ftp.cmd('SITE EXEC missing.exe'), /^550/);

    assert.match(await ftp.cmd('MKD bad.'), /^550/);
    assert.equal(fs.existsSync(path.join(workDir, 'bad')), false);
    await passiveStore(ftp, 'rename-src.txt', 'x');
    assert.match(await ftp.cmd('RNFR rename-src.txt'), /^350/);
    assert.match(await ftp.cmd('RNTO bad.'), /^550/);
    assert.equal(fs.existsSync(path.join(workDir, 'rename-src.txt')), true);
    assert.match(await ftp.cmd('RNTO renamed.txt'), /^250/);
    assert.equal(fs.existsSync(path.join(workDir, 'renamed.txt')), true);
    assert.match(await ftp.cmd('DELE renamed.txt'), /^250/);

    assert.match(await ftp.cmd('MKD nested'), /^257/);
    assert.equal(fs.statSync(path.join(workDir, 'nested')).isDirectory(), true);
    assert.match(await ftp.cmd('RMD nested'), /^250/);
    assert.equal(fs.existsSync(path.join(workDir, 'nested')), false);

    assert.match(await ftp.cmd('DELE ftp-test.txt'), /^250/);
    assert.equal(fs.existsSync(path.join(workDir, 'ftp-test.txt')), false);

    const missing = virtDir + '/missing-' + Date.now();
    assert.match(await ftp.cmd('CWD ' + missing), /^550/);
    const pwdAfterFail = await ftp.cmd('PWD');
    assert.ok(pwdAfterFail.includes('"' + virtDir + '"'), 'PWD should stay in requested folder: ' + pwdAfterFail);

    assert.match(await ftp.cmd('CWD /'), /^250/);
    assert.match(await ftp.cmd('PWD'), /^257 "\/" /);
    await ftp.cmd('QUIT');
  } finally {
    try { sock?.destroy(); } catch {}
    await server.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('FTP protocol: explicit TLS requires AUTH TLS and encrypts data connections', { skip }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-tls-'));
  const workDir = path.join(temp, 'work');
  fs.mkdirSync(workDir);
  const virtDir = toVirtual(workDir);
  let certs;
  try {
    certs = loadFtpTls({ dir: path.join(temp, 'tls') });
  } catch (e) {
    fs.rmSync(temp, { recursive: true, force: true });
    return; // openssl is not available on this machine.
  }
  const port = await getFreePort();
  const server = createFtpServer({
    host: '127.0.0.1',
    port,
    username: 'admin',
    password: 'tls-password',
    tls: { key: certs.key, cert: certs.cert, requireTls: true },
    runFile: async () => ({ ok: true }),
    log: () => {},
  });
  let raw;
  let secureControl;
  try {
    const started = await server.start();
    assert.equal(started.tls, true);
    assert.equal(started.tlsRequired, true);

    raw = net.connect(port, '127.0.0.1');
    const plain = new MiniFtp(raw);
    await once(raw, 'connect');
    assert.match(await plain.nextReply(), /^220/);
    const featLines = [await plain.cmd('FEAT')];
    while (!featLines.at(-1).startsWith('211 ')) featLines.push(await plain.nextReply());
    assert.match(featLines.join('\n'), /AUTH TLS/);
    assert.match(await plain.cmd('USER admin'), /^530/);
    assert.match(await plain.cmd('PASS tls-password'), /^530/);

    assert.match(await plain.cmd('AUTH TLS'), /^234/);
    plain.detach();
    secureControl = tls.connect({ socket: raw, rejectUnauthorized: false, servername: 'localhost' });
    secureControl.on('error', () => {});
    await once(secureControl, 'secureConnect');
    const ftp = new MiniFtp(secureControl);
    assert.match(await ftp.cmd('USER admin'), /^331/);
    assert.match(await ftp.cmd('PASS tls-password'), /^230/);
    assert.match(await ftp.cmd('PBSZ 0'), /^200/);
    assert.match(await ftp.cmd('PROT P'), /^200/);
    assert.match(await ftp.cmd('CWD ' + virtDir), /^250/);

    const data = await openPassive(ftp, { secure: true });
    assert.match(await ftp.cmd('STOR tls.txt'), /^150/);
    data.end('encrypted transfer');
    assert.match(await ftp.nextReply(), /^226/);
    data.destroy();
    assert.equal(fs.readFileSync(path.join(workDir, 'tls.txt'), 'utf8'), 'encrypted transfer');

    const readData = await openPassive(ftp, { secure: true });
    const chunks = [];
    readData.on('data', (chunk) => chunks.push(chunk));
    const closed = once(readData, 'close');
    assert.match(await ftp.cmd('RETR tls.txt'), /^150/);
    await closed;
    assert.match(await ftp.nextReply(), /^226/);
    readData.destroy();
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'encrypted transfer');

    assert.match(await ftp.cmd('QUIT'), /^221/);
  } finally {
    try { secureControl?.destroy(); } catch {}
    try { raw?.destroy(); } catch {}
    await server.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('controller: auto-run starts uploaded executable and upload limit preserves existing file', { skip }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-upload-'));
  try {
    const workDir = path.join(temp, 'work');
    fs.mkdirSync(workDir);
    const virtDir = toVirtual(workDir);
    const runs = [];
    const controller = createFtpServer({
      host: '127.0.0.1',
      port: 2121,
      username: 'admin',
      password: 'test-password',
      settingsFile: path.join(temp, 'ftp-settings.json'),
      maxUploadBytes: 8,
      runFile: async (filePath, opts) => {
        runs.push({ filePath, trusted: opts?.trusted });
        return { ok: true, file: path.basename(filePath), trusted: opts?.trusted === true };
      },
      log: () => {},
    });

    controller.updateSettings({ autoRun: true, trusted: true });
    const execUpload = await controller.uploadFromRequest(virtDir + '/auto.exe', Readable.from([Buffer.from('x')]));
    assert.equal(execUpload.run.ok, true);
    assert.equal(execUpload.run.trusted, true);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].filePath, path.join(workDir, 'auto.exe'));
    assert.equal(runs[0].trusted, true);

    const textUpload = await controller.uploadFromRequest(virtDir + '/note.txt', Readable.from([Buffer.from('x')]));
    assert.equal(textUpload.run, null);
    assert.equal(runs.length, 1);

    const keep = path.join(workDir, 'keep.txt');
    await controller.uploadFromRequest(virtDir + '/keep.txt', Readable.from([Buffer.from('old')]));
    await assert.rejects(
      controller.uploadFromRequest(virtDir + '/keep.txt', Readable.from([Buffer.from('too-long-content')])),
      /boyut sinirini asiyor/
    );
    assert.equal(fs.readFileSync(keep, 'utf8'), 'old');
    assert.equal(fs.readdirSync(workDir).some((name) => name.includes('.uploading-')), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('FTP protocol: failed STOR keeps existing file and removes temp upload', { skip }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-stor-'));
  const workDir = path.join(temp, 'work');
  fs.mkdirSync(workDir);
  const keep = path.join(workDir, 'keep.txt');
  fs.writeFileSync(keep, 'old');
  const virtDir = toVirtual(workDir);
  const port = await getFreePort();
  const server = createFtpServer({
    host: '127.0.0.1',
    port,
    username: 'admin',
    password: 'test-password',
    maxUploadBytes: 8,
    runFile: async () => ({ ok: true }),
    log: () => {},
  });
  let sock;
  let ftp;
  try {
    await server.start();
    sock = net.connect(port, '127.0.0.1');
    ftp = new MiniFtp(sock);
    await once(sock, 'connect');
    assert.match(await ftp.nextReply(), /^220/);
    assert.match(await ftp.cmd('USER admin'), /^331/);
    assert.match(await ftp.cmd('PASS test-password'), /^230/);
    assert.match(await ftp.cmd('CWD ' + virtDir), /^250/);

    const data = await openPassive(ftp);
    assert.match(await ftp.cmd('STOR keep.txt'), /^150/);
    data.end('this is too long');
    assert.match(await ftp.nextReply(), /^426/);
    data.destroy();
    assert.equal(fs.readFileSync(keep, 'utf8'), 'old');
    assert.equal(fs.readdirSync(workDir).some((name) => name.includes('.uploading-')), false);

    await passiveStore(ftp, 'keep.txt', 'new');
    assert.equal(fs.readFileSync(keep, 'utf8'), 'new');
    await ftp.cmd('QUIT');
  } finally {
    try { sock?.destroy(); } catch {}
    await server.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('admin API: inaccessible folder returns error with requested path instead of root listing', { skip }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-admin-'));
  const workDir = path.join(temp, 'work');
  fs.mkdirSync(workDir);
  const virtDir = toVirtual(workDir);
  const missing = virtDir + '/does-not-exist-' + Date.now();
  const runs = [];
  const ftp = createFtpServer({
    host: '127.0.0.1',
    port: 2121,
    username: 'admin',
    password: 'test-password',
    settingsFile: path.join(temp, 'ftp-settings.json'),
    runFile: async (filePath, opts) => {
      runs.push({ filePath, trusted: opts?.trusted });
      return { ok: true, file: path.basename(filePath), trusted: opts?.trusted === true };
    },
    log: () => {},
  });
  const configFile = path.join(temp, 'admin-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ adminToken: 'test-token' }));
  const admin = startAdminServer({
    port: 0,
    token: 'test-token',
    configPath: configFile,
    logFile: path.join(temp, 'admin.log'),
    ftp,
    onLog: () => {},
  });
  try {
    const port = await admin.ready;
    const base = 'http://127.0.0.1:' + port;
    const headers = { 'X-Admin-Token': 'test-token' };

    const rootRes = await fetch(base + '/api/ftp/status?path=%2F', { headers });
    assert.equal(rootRes.status, 200);
    const root = await rootRes.json();
    assert.equal(root.ok, true);
    assert.equal(root.inaccessible, false);
    assert.equal(root.path, '/');
    assert.ok(root.entries.some((entry) => entry.drive));

    const okRes = await fetch(base + '/api/ftp/status?path=' + encodeURIComponent(virtDir), { headers });
    const okData = await okRes.json();
    assert.equal(okRes.status, 200);
    assert.equal(okData.ok, true);
    assert.equal(okData.inaccessible, false);
    assert.equal(okData.path, virtDir);

    const badRes = await fetch(base + '/api/ftp/status?path=' + encodeURIComponent(missing), { headers });
    assert.equal(badRes.status, 200);
    const bad = await badRes.json();
    assert.equal(bad.ok, true);
    assert.equal(bad.inaccessible, true);
    assert.equal(bad.path, missing);
    assert.deepEqual(bad.entries, []);
    assert.ok(bad.accessError);
    assert.notEqual(bad.path, '/');

    const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };
    const runPath = path.join(workDir, 'run-me.exe');
    fs.writeFileSync(runPath, 'dummy');
    const noPath = await fetch(base + '/api/ftp/run', { method: 'POST', headers: jsonHeaders, body: '{}' });
    assert.equal(noPath.status, 400);
    const runRes = await fetch(base + '/api/ftp/run', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: virtDir + '/run-me.exe' }),
    });
    assert.equal(runRes.status, 200);
    const runData = await runRes.json();
    assert.equal(runData.ok, true);
    assert.equal(runData.path, virtDir + '/run-me.exe');
    assert.equal(runs.length, 1);
    assert.equal(runs[0].filePath, runPath);
    assert.equal(runs[0].trusted, false);

    const settingsRes = await fetch(base + '/api/ftp/settings', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ autoRun: true, trusted: true }),
    });
    assert.equal(settingsRes.status, 200);
    const settingsData = await settingsRes.json();
    assert.equal(settingsData.settings.autoRun, true);
    assert.equal(settingsData.settings.trusted, true);

    await fetch(base + '/api/ftp/run', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ path: virtDir + '/run-me.exe', trusted: false }),
    });
    assert.equal(runs[1].trusted, false);
    await fetch(base + '/api/ftp/run', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: virtDir + '/run-me.exe' }),
    });
    assert.equal(runs[2].trusted, true);

    const mkdirRes = await fetch(base + '/api/ftp/mkdir', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ path: virtDir + '/api-folder' }),
    });
    assert.equal(mkdirRes.status, 200);
    assert.equal(fs.statSync(path.join(workDir, 'api-folder')).isDirectory(), true);
    const renameRes = await fetch(base + '/api/ftp/rename', {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ path: virtDir + '/api-folder', name: 'api-renamed' }),
    });
    assert.equal(renameRes.status, 200);
    assert.equal(fs.existsSync(path.join(workDir, 'api-renamed')), true);

    const uploadRes = await fetch(base + '/api/ftp/file?path=' + encodeURIComponent(virtDir + '/note.txt'), {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: 'file-content',
    });
    assert.equal(uploadRes.status, 200);
    const uploadData = await uploadRes.json();
    assert.equal(uploadData.entry.name, 'note.txt');
    assert.equal(fs.readFileSync(path.join(workDir, 'note.txt'), 'utf8'), 'file-content');
    const deleteRes = await fetch(base + '/api/ftp/file?path=' + encodeURIComponent(virtDir + '/note.txt'), {
      method: 'DELETE', headers,
    });
    assert.equal(deleteRes.status, 200);
    assert.equal(fs.existsSync(path.join(workDir, 'note.txt')), false);
  } finally {
    await admin.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
