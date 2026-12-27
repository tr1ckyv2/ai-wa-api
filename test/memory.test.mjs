import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../memory-store.js';
import { ModelProfiles, cacheTag } from '../models.js';

function temp(t) {
  const dir = fs.mkdtempSync(fileURLToPath(new URL('./.tmp-store-', import.meta.url)));
  const stores = [];
  t.after(() => {
    for (const store of stores) if (store.db.open) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    write(name, value) { fs.writeFileSync(path.join(dir, name), value); },
    read(name) { return fs.readFileSync(path.join(dir, name), 'utf8'); },
    open() {
      const store = new MemoryStore(dir);
      stores.push(store);
      return store;
    },
  };
}

const msg = content => ({ role: 'user', content });

test('migration is atomic, supports memory-only chats and never resurrects a cleared archive', t => {
  const files = temp(t);
  const source = JSON.stringify({ a: [msg('İzmir sahili'), msg('Öğle yemeği')] });
  files.write('arsiv.json', source);
  files.write('memory.json', JSON.stringify({ a: [msg('Öğle yemeği')], b: [msg('IĞDIR')] }));
  files.write('hafiza-ozet-a.txt', 'Görüşme özeti');
  files.write('hafiza-bekleyen-a.json', JSON.stringify([msg('Bekliyor')]));
  let store = files.open();
  assert.equal(store.stats().messages, 3);
  assert.equal(store.history('a').length, 1);
  assert.deepEqual(store.notes('a'), { summary: 'Görüşme özeti', pending: [msg('Bekliyor')] });
  assert.equal(store.recall('a', 'öğle', 1).length, 0);
  assert.equal(store.recall('a', 'İzmir', 1).length, 1);
  assert.equal(store.search({ query: 'ığdır' })[0].jid, 'b');
  assert.equal(store.recall('a', 'ığdır').length, 0);
  store.close();
  store = files.open();
  assert.equal(store.stats().messages, 3);
  store.clear('a','a');
  store.close();
  store = files.open();
  assert.equal(files.read('arsiv.json'), source);
  assert.deepEqual(store.notes('a'), { summary: '', pending: [] });
  assert.deepEqual(store.search({ query: 'İzmir' }), []);
  assert.equal(store.db.prepare('SELECT count(*) FROM message_fts').pluck().get(), 1);
  assert.equal(store.stats().messages, 1);
});

test('invalid source aborts migration, then correction allows clean retry', t => {
  const files = temp(t);
  files.write('arsiv.json', '{"x":');
  assert.throws(files.open, /arsiv.json/);
  files.write('arsiv.json', JSON.stringify({ a: [null] }));
  assert.throws(files.open, /arsiv.json/);
  files.write('arsiv.json', JSON.stringify({ a: [msg('Deneme')] }));
  const store = files.open();
  assert.equal(store.stats().messages, 1);
  assert.throws(() => store.append('a', 'a', [msg('Birinci'), {}], []));
  assert.equal(store.search({ query: 'birinci' }).length, 0);
  assert.equal(store.stats().messages, 1);
});

test('FTS uses literal terms, paginates in reverse order and scopes by chat', t => {
  const store = temp(t).open();
  const turn = Array.from({ length: 50 }, (_, i) => msg('Ankara İzmir ' + i));
  store.append('a', 'a', turn, turn.slice(-4));
  store.append('b', 'b', [msg('Ankara')], []);
  const hits = store.search({ query: '"Ankara" * İzmir' });
  assert.equal(hits.length, 40);
  assert.equal(hits[0].content, 'Ankara İzmir 49');
  assert.equal(store.search({ query: 'ankara', jid: 'a', before: hits[39].id }).length, 10);
  assert.equal(store.search({ query: 'ankara', jid: 'b' }).length, 1);
  assert.deepEqual(store.search({ query: '*""' }), []);
  assert.equal(store.recall('a', 'Ankarada', 4)[9].content, 'Ankara İzmir 45');
  assert.equal(store.chats()[0].jid, 'b');
});

test('recall keeps older exact matches and finds rare terms despite many common matches', t => {
  const store = temp(t).open();
  const turn = [msg('Ankara kış güneş'), msg('Ankara kış'), ...Array.from({ length: 100 }, () => msg('Ankara'))];
  store.append('a', 'a', turn, []);
  store.append('b', 'b', [msg('Ankara kış başka sohbet')], []);
  assert.deepEqual(store.recall('a', 'ankara kış güneş', 0, 2).map(m => m.content), ['Ankara kış güneş', 'Ankara kış']);
  assert.deepEqual(store.recall('a', 'ankara kış', 0, 1).map(m => m.content), ['Ankara kış']);
});

test('model selection persists, only local endpoints are accepted and profiles isolate cache files', t => {
  const files = temp(t);
  const config = { serverUrl: 'http://127.0.0.1:8080', model: 'large' };
  const store = files.open();
  const profiles = new ModelProfiles(store.db, config);
  const input = { name: 'Small', model: 'small', serverUrl: 'http://localhost:8089/', cache: false };
  for (const serverUrl of ['https://example.com', 'file:///test', 'http://localhost/other', 'http://user@localhost']) {
    assert.throws(() => profiles.save({ ...input, serverUrl }), /badModel/);
  }
  profiles.save(input);
  const second = profiles.list()[1];
  assert.notEqual(cacheTag(second), cacheTag(profiles.base));
  profiles.select(second);
  assert.throws(() => profiles.remove(second.id), /modelLocked/);
  store.close();
  const next = new ModelProfiles(files.open().db, config);
  assert.equal(next.active.id, second.id);
  next.select(next.base);
  next.save({ ...input, id: second.id, model: 'new' });
  assert.notEqual(cacheTag(next.find(second.id)), cacheTag(second));
  next.remove(second.id);
  assert.equal(next.list().length, 1);
});
