import { createHash, randomUUID } from 'node:crypto';

export function modelError(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

export function cacheTag(profile) {
  return createHash('sha256').update(JSON.stringify([profile.id, profile.serverUrl, profile.model])).digest('hex').slice(0, 16);
}

function localOrigin(serverUrl) {
  if (typeof serverUrl !== 'string' || serverUrl.length > 256) throw modelError('badModel');
  let url;
  try { url = new URL(serverUrl); } catch { throw modelError('badModel'); }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw modelError('badModel');
  return url.origin;
}

function validate(input) {
  const { name, model, serverUrl, cache } = input;
  if (![name, model].every(v => typeof v === 'string' && v.trim() && v.length <= 256) ||
      typeof cache !== 'boolean') throw modelError('badModel');
  return { name: name.trim(), model: model.trim(), serverUrl: localOrigin(serverUrl), cache: Number(cache) };
}

async function listAliases(origin) {
  const started = Date.now();
  try {
    const res = await fetch(origin + '/v1/models', { redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw modelError('modelOffline', 502);
    const { data } = await res.json();
    if (!Array.isArray(data)) throw modelError('modelOffline', 502);
    const names = data.flatMap(m => [m?.id, ...(Array.isArray(m?.aliases) ? m.aliases : [])]);
    const aliases = [...new Set(names.filter(name => typeof name === 'string' && name.trim() && name.length <= 256))];
    return { ms: Date.now() - started, aliases };
  } catch {
    throw modelError('modelOffline', 502);
  }
}

export class ModelProfiles {
  constructor(db, config) {
    this.db = db;
    this.base = { id: 'default', name: 'config.json', model: config.model,
      serverUrl: config.serverUrl.replace(/\/+$/, ''), cache: true };
    const saved = db.prepare("SELECT value FROM preferences WHERE key='activeModel'").pluck().get();
    this.active = this.list().find(p => p.id === saved) || this.base;
  }

  list() {
    const profiles = this.db.prepare('SELECT * FROM models ORDER BY name').all();
    return [this.base, ...profiles.map(p => ({ ...p, cache: !!p.cache }))];
  }

  find(id) {
    const profile = this.list().find(p => p.id === id);
    if (!profile) throw modelError('modelMissing', 404);
    return profile;
  }

  save(input) {
    const values = validate(input);
    if (input.id) {
      this.assertEditable(input.id);
      this.db.prepare('UPDATE models SET name=@name, model=@model, serverUrl=@serverUrl, cache=@cache WHERE id=@id')
        .run({ ...values, id: input.id });
    } else {
      this.db.prepare('INSERT INTO models VALUES(@id,@name,@model,@serverUrl,@cache)')
        .run({ ...values, id: randomUUID() });
    }
  }

  assertEditable(id) {
    this.find(id);
    if (id === 'default' || id === this.active.id) throw modelError('modelLocked', 409);
  }

  remove(id) {
    this.assertEditable(id);
    this.db.prepare('DELETE FROM models WHERE id=?').run(id);
  }

  select(profile) {
    this.db.prepare("INSERT OR REPLACE INTO preferences VALUES('activeModel', ?)").run(profile.id);
    this.active = profile;
  }

  discover(serverUrl) {
    return listAliases(localOrigin(serverUrl));
  }

  async check(profile) {
    const { aliases, ms } = await listAliases(profile.serverUrl);
    if (!aliases.includes(profile.model)) throw modelError('wrongAlias', 409);
    return { ms, model: profile.model };
  }
}
