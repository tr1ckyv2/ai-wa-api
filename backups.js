import Database from 'better-sqlite3';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, workerData, parentPort } from 'node:worker_threads';

const pattern = /^memory-(\d{13})-[a-f0-9]{8}\.sqlite$/;

function verify(file) {
  const db = new Database(file, { fileMustExist: true, readonly: true });
  try {
    if (db.pragma('user_version', { simple: true }) !== 1 ||
        db.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('Invalid SQLite backup');
    db.prepare('SELECT id, jid, content FROM messages LIMIT 1').get();
    db.prepare('SELECT rowid FROM message_fts WHERE message_fts MATCH ? LIMIT 1').get('check');
    db.prepare('SELECT * FROM chats JOIN notes ON chats.slot=notes.slot LIMIT 0').get();
    db.prepare('SELECT * FROM models, preferences LIMIT 0').get();
  } finally { db.close(); }
}

// A read transaction pins one WAL snapshot. Otherwise writes from the
// semantic indexer can repeatedly restart a large backup. Both the copy
// and the full database check run off the WhatsApp event loop.
if (workerData?.backupSource) {
  const db = new Database(workerData.backupSource, { fileMustExist: true, readonly: true });
  try {
    db.exec('BEGIN');
    db.prepare('SELECT id FROM messages LIMIT 1').get();
    await db.backup(workerData.destination, { progress: () => 64 });
  } finally { db.close(); }
  await fs.chmod(workerData.destination, 0o600);
  verify(workerData.destination);
  parentPort.postMessage('ok');
}

async function snapshot(backupSource, destination) {
  await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { backupSource, destination }, execArgv: [] });
    let checked = false;
    worker.once('message', value => { checked = value === 'ok'; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (!code && checked) resolve();
      else reject(new Error('SQLite backup check failed'));
    });
  });
}

export class Backups {
  constructor(db, root, { backupIntervalHours = 24, backupKeep = 7 } = {}) {
    this.db = db;
    this.dir = path.join(root, 'backups');
    this.interval = Number.isInteger(backupIntervalHours) && backupIntervalHours >= 0 && backupIntervalHours <= 168
      ? backupIntervalHours : 24;
    this.keep = Number.isInteger(backupKeep) && backupKeep >= 1 && backupKeep <= 90 ? backupKeep : 7;
    this.nextAt = null;
    this.failed = false;
  }

  async list() {
    let entries;
    try { entries = await fs.readdir(this.dir, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return entries.filter(e => e.isFile() && pattern.test(e.name))
      .map(e => ({ name: e.name, time: Number(pattern.exec(e.name)[1]) }))
      .sort((a, b) => b.time - a.time);
  }

  async status() {
    const files = await this.list();
    return { files, interval: this.interval, keep: this.keep, nextAt: this.nextAt,
      running: !!this.inFlight, failed: this.failed };
  }

  async create() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const name = 'memory-' + Date.now() + '-' + randomUUID().slice(0, 8) + '.sqlite';
    const tmp = path.join(this.dir, name + '.partial');
    try {
      // A live SQLite backup also includes committed changes in the WAL.
      await snapshot(this.db.name, tmp);
      await fs.rename(tmp, path.join(this.dir, name));
    } finally {
      for (const suffix of ['', '-wal', '-shm']) await fs.rm(tmp + suffix, { force: true });
    }
    // Prune only managed snapshots and only after a new one passed validation.
    const previous = (await this.list()).filter(file => file.name !== name);
    for (const file of previous.slice(this.keep - 1)) await fs.unlink(path.join(this.dir, file.name));
    return name;
  }

  run() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.create().then(name => {
      this.failed = false;
      return name;
    }).catch(e => {
      this.failed = true;
      throw e;
    }).finally(() => {
      this.inFlight = null;
      if (this.active) this.schedule(this.failed ? 300_000 : this.interval * 3600_000);
    });
    return this.inFlight;
  }

  schedule(delay) {
    clearTimeout(this.timer);
    this.nextAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.run().catch(e => console.error('SQLite backup:', e.message));
    }, delay);
    this.timer.unref();
  }

  async start() {
    if (!this.interval) return;
    this.active = true;
    try {
      const [latest] = await this.list();
      if (!this.active) return;
      const delay = latest ? latest.time + this.interval * 3600_000 - Date.now() : 0;
      this.schedule(Math.max(0, Math.min(delay, this.interval * 3600_000)));
    } catch (e) {
      this.failed = true;
      console.error('SQLite backup:', e.message);
      if (this.active) this.schedule(300_000);
    }
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    this.nextAt = null;
  }
}

// Restore only into an empty location. Never replace a live database or
// overlay WAL files from a different snapshot.
export async function restoreBackup(root, name) {
  if (!pattern.test(name)) throw new Error('Pass the backup filename shown in the panel.');
  const target = path.join(root, 'memory.sqlite');
  const source = path.join(root, 'backups', name);
  const entries = await fs.readdir(root);
  if (entries.some(n => /^memory\.sqlite(?:-wal|-shm|-journal)?$/i.test(n))) {
    throw new Error('Stop the bot and move memory.sqlite and its sidecar files to a safe folder first.');
  }
  if (!(await fs.lstat(source)).isFile()) throw new Error('Invalid backup file');
  const tmp = target + '.' + randomUUID() + '.partial';
  try {
    await fs.copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
    verify(tmp);
    await fs.link(tmp, target);
  } finally {
    for (const suffix of ['', '-wal', '-shm']) await fs.rm(tmp + suffix, { force: true });
  }
}
