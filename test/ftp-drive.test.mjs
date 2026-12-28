// Persistent tests for full-disk FTP/web access and inaccessible-folder errors.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFtpServer } from '../ftp.js';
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
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\r\n')) >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        this.push(line);
      }
    });
    socket.on('error', () => {});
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

async function openPassive(ftp) {
  const reply = await ftp.cmd('PASV');
  const m = /\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(reply);
  assert.ok(m, 'PASV reply: ' + reply);
  const port = Number(m[5]) * 256 + Number(m[6]);
  const data = net.connect(port, '127.0.0.1');
  await once(data, 'connect');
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
  const unusedRoot = path.join(temp, 'unused-ftp-root');
  const workDir = path.join(temp, 'work');
  const virtDir = toVirtual(workDir);
  const controller = createFtpServer({
    root: unusedRoot,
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
  const unusedRoot = path.join(temp, 'unused-ftp-root');
  const port = await getFreePort();
  const server = createFtpServer({
    root: unusedRoot,
    host: '127.0.0.1',
    port,
    username: 'admin',
    password: 'test-password',
    runFile: async () => ({ ok: true }),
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

test('admin API: inaccessible folder returns error with requested path instead of root listing', { skip }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ftp-admin-'));
  const workDir = path.join(temp, 'work');
  fs.mkdirSync(workDir);
  const virtDir = toVirtual(workDir);
  const missing = virtDir + '/does-not-exist-' + Date.now();
  const unusedRoot = path.join(temp, 'unused-ftp-root');
  const ftp = createFtpServer({
    root: unusedRoot,
    host: '127.0.0.1',
    port: 2121,
    username: 'admin',
    password: 'test-password',
    runFile: async () => ({ ok: true }),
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
  } finally {
    await admin.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
