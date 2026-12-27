// One SQLite writer. Keep a bounded prompt window per chat and index the full
// archive by rowid so neither startup nor a new reply reads the entire history.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

function normalize(text) {
  return text.normalize('NFC').toLocaleLowerCase('tr-TR');
}

function terms(query, stems) {
  const words = normalize(query).match(/[\p{L}\p{N}]{3,}/gu) || [];
  return [...new Set(words.map(w => stems && w.length >= 5 ? w.slice(0, 4) : w))].slice(0, 16);
}

function readLegacy(root) {
  function json(name, fallback) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error('Cannot import ' + name + ': ' + e.message);
    }
  }
  function check(messages, file) {
    if (!Array.isArray(messages) || messages.some(m => typeof m?.role !== 'string' || typeof m.content !== 'string')) {
      throw new Error('Invalid message list in ' + file);
    }
    return messages;
  }
  function history(name) {
    const obj = json(name, {});
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Invalid archive in ' + name);
    return new Map(Object.entries(obj).map(([jid, messages]) => [jid, check(messages, name)]));
  }
  const recent = history('memory.json');
  const archive = history('arsiv.json');
  const notes = new Map();
  for (const name of fs.readdirSync(root)) {
    const match = /^hafiza-(?:ozet-([\w-]+)\.txt|bekleyen-([\w-]+)\.json)$/.exec(name);
    if (!match) continue;
    const key = match[1] || match[2];
    const note = notes.get(key) || { summary: '', pending: [] };
    if (match[1]) note.summary = fs.readFileSync(path.join(root, name), 'utf8').trim();
    else note.pending = check(json(name), name);
    notes.set(key, note);
  }
  return { recent, archive, notes };
}

export class MemoryStore {
  constructor(root, textOf = m => m.content) {
    this.db = new Database(path.join(root, 'memory.sqlite'));
    this.textOf = textOf;
    const db = this.db;
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 3000');
      db.pragma('foreign_keys = ON');
      if (!db.pragma('user_version', { simple: true })) {
        db.transaction(() => this.migrate(root)).immediate();
      }
      if (db.pragma('user_version', { simple: true }) !== 1) throw new Error('Unsupported memory.sqlite version');
      this.append = db.transaction((jid, slot, turn, recent, pending) => {
        const last = this.insert(jid, turn, Date.now());
        db.prepare(`INSERT INTO chats(jid, slot, recent, n, last_id) VALUES(?,?,?,?,?)
          ON CONFLICT(jid) DO UPDATE SET slot=excluded.slot, recent=excluded.recent,
          n=chats.n+excluded.n, last_id=excluded.last_id`)
          .run(jid, slot, JSON.stringify(recent), turn.length, last);
        if (pending?.length) {
          const note = this.notes(slot);
          this.setNotes(slot, note.summary, note.pending.concat(pending));
        }
      });
      this.clear = db.transaction((jid, slot) => {
        db.prepare('DELETE FROM messages WHERE jid=?').run(jid);
        db.prepare('DELETE FROM chats WHERE jid=?').run(jid);
        db.prepare('DELETE FROM notes WHERE slot=?').run(slot);
      });
    } catch (e) {
      db.close();
      throw e;
    }
  }

  migrate(root) {
    const { recent, archive, notes } = readLegacy(root);
    this.db.exec(`
      CREATE TABLE chats(jid TEXT PRIMARY KEY, slot TEXT, recent TEXT NOT NULL, n INTEGER NOT NULL, last_id INTEGER);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, jid TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, created INTEGER);
      CREATE INDEX by_chat ON messages(jid, id);
      CREATE VIRTUAL TABLE message_fts USING fts5(body, tokenize='trigram case_sensitive 1');
      CREATE TRIGGER forget AFTER DELETE ON messages BEGIN
        DELETE FROM message_fts WHERE rowid=old.id;
      END;
      CREATE TABLE notes(slot TEXT PRIMARY KEY, summary TEXT NOT NULL, pending TEXT NOT NULL);
      CREATE TABLE models(id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT NOT NULL, serverUrl TEXT NOT NULL, cache INTEGER NOT NULL);
      CREATE TABLE preferences(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const addChat = this.db.prepare('INSERT INTO chats(jid,recent,n,last_id) VALUES(?,?,?,?)');
    for (const jid of new Set([...archive.keys(), ...recent.keys()])) {
      const window = recent.get(jid) || [];
      const all = archive.get(jid)?.length ? archive.get(jid) : window;
      const last = this.insert(jid, all, null);
      addChat.run(jid, JSON.stringify(window), all.length, last);
    }
    for (const [slot, note] of notes) this.setNotes(slot, note.summary, note.pending);
    this.db.pragma('user_version = 1');
  }

  insert(jid, messages, created) {
    const add = this.db.prepare('INSERT INTO messages(jid,role,content,created) VALUES(?,?,?,?)');
    const index = this.db.prepare('INSERT INTO message_fts(rowid,body) VALUES(?,?)');
    let id = null;
    for (const m of messages) {
      id = add.run(jid, m.role, m.content, created).lastInsertRowid;
      index.run(id, normalize(this.textOf(m)));
    }
    return id;
  }

  history(jid) {
    return JSON.parse(this.db.prepare('SELECT recent FROM chats WHERE jid=?').pluck().get(jid) || '[]');
  }

  chat(jid) {
    return this.db.prepare('SELECT slot, n AS archived, json_array_length(recent) AS recent FROM chats WHERE jid=?').get(jid);
  }

  chats() {
    return this.db.prepare(`SELECT c.jid, json_array_length(c.recent) AS recent, c.n AS archived,
      m.role AS lastRole, substr(m.content,1,120) AS lastMessage, m.created AS updated
      FROM chats c LEFT JOIN messages m ON m.id=c.last_id ORDER BY c.last_id DESC`).all();
  }

  stats() {
    const stats = this.db.prepare(`SELECT count(*) AS chats, coalesce(sum(n),0) AS messages,
      count(*) FILTER (WHERE recent != '[]') AS recentChats FROM chats`).get();
    stats.bytes = this.db.pragma('page_size', { simple: true }) * this.db.pragma('page_count', { simple: true });
    return stats;
  }

  summary(slot) {
    return this.db.prepare('SELECT summary FROM notes WHERE slot=?').pluck().get(slot) || '';
  }

  pendingCount(slot) {
    return this.db.prepare('SELECT json_array_length(pending) FROM notes WHERE slot=?').pluck().get(slot) || 0;
  }

  notes(slot) {
    const row = this.db.prepare('SELECT summary, pending FROM notes WHERE slot=?').get(slot);
    return row ? { summary: row.summary, pending: JSON.parse(row.pending) } : { summary: '', pending: [] };
  }

  setNotes(slot, summary, pending) {
    this.db.prepare('INSERT OR REPLACE INTO notes VALUES(?,?,?)').run(slot, summary, JSON.stringify(pending));
  }

  // Whitelist literal terms only. FTS operators, punctuation and wildcards in a
  // message never become part of the query language.
  search({ jid, query = '', before = null, limit = 40 }) {
    const tokens = terms(query, false);
    if (query.trim() && !tokens.length) return [];
    const where = [], args = [];
    if (tokens.length) {
      where.push('message_fts MATCH ?');
      args.push(tokens.map(w => '"' + w + '"').join(' AND '));
    }
    if (jid) { where.push('m.jid=?'); args.push(jid); }
    // Let FTS read the index backwards and stop as soon as a page is full.
    const id = tokens.length ? 'message_fts.rowid' : 'm.id';
    const from = tokens.length ? 'message_fts CROSS JOIN messages m ON m.id=message_fts.rowid' : 'messages m';
    if (before) { where.push(id + '<?'); args.push(before); }
    return this.db.prepare(`SELECT m.* FROM ${from}
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${id} DESC LIMIT ?`)
      .all(...args, limit);
  }

  // First collect exact matches across the whole chat. For partial matches,
  // rank a bounded set per stem so a common word cannot crowd out a rare one.
  recall(jid, query, excludeRecent = 0, limit = 10, ranked = false) {
    const words = terms(query, true);
    if (!words.length) return null;
    const until = this.db.prepare(
      'SELECT id FROM messages WHERE jid=? ORDER BY id DESC LIMIT 1 OFFSET ?'
    ).pluck().get(jid, excludeRecent);
    if (!until) return [];
    const tokens = words.map(w => '"' + w + '"');
    const lookup = this.db.prepare(`SELECT m.id, m.content, m.role FROM message_fts
      CROSS JOIN messages m ON m.id=message_fts.rowid
      WHERE message_fts MATCH ? AND message_fts.rowid<=? AND m.jid=?
      ORDER BY message_fts.rowid DESC LIMIT ?`);
    const hits = lookup.all(tokens.join(' AND '), until, jid, limit);
    if (words.length > 1 && hits.length < limit) {
      const seen = new Set(hits.map(m => m.id));
      const candidates = [];
      for (const term of tokens) {
        for (const message of lookup.all(term, until, jid, limit * 3)) {
          if (seen.has(message.id)) continue;
          seen.add(message.id);
          const body = normalize(this.textOf(message));
          candidates.push({ message, score: words.filter(w => body.includes(w)).length });
        }
      }
      candidates.sort((a, b) => b.score - a.score || b.message.id - a.message.id);
      hits.push(...candidates.slice(0, limit - hits.length).map(c => c.message));
    }
    return ranked ? hits : hits.sort((a, b) => a.id - b.id);
  }

  close() {
    this.db.close();
  }
}
