import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Backups, restoreBackup } from '../backups.js';
import { MemoryStore } from '../memory-store.js';
import { summarize, completion, systemMetrics } from '../performance.js';
import { SemanticMemory, combineRecall } from '../semantic.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-features-'));
  const store = new MemoryStore(root);
  t.after(() => {
    if (store.db.open) store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store };
}

async function until(check, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() > end) assert.fail('Timed out waiting for background work');
    await wait(30);
  }
}

const msg = content => ({ role: 'user', content });

test('online backup includes WAL transactions, handles concurrent requests and restores into empty target only', async t => {
  const { root, store } = fixture(t);
  const backups = new Backups(store.db, root, { backupKeep: 2, backupIntervalHours: 0 });
  await backups.start();
  assert.equal(backups.nextAt, null);
  store.db.pragma('wal_autocheckpoint=0');
  const turn = [msg('İzmir sahili')];
  store.append('a', 'a', turn, turn);
  store.setNotes('a', 'summary', turn);
  store.db.exec("INSERT INTO models VALUES('id','name','alias','http://localhost',0)");
  const [name, same] = await Promise.all([backups.run(), backups.run()]);
  assert.equal(name, same);
  assert.equal((await backups.list()).length, 1);
  await assert.rejects(restoreBackup(root, name), /Stop the bot/);
  await assert.rejects(restoreBackup(root, '../' + name), /filename/);
  store.close();
  fs.renameSync(path.join(root, 'memory.sqlite'), path.join(root, 'previous.sqlite'));
  await restoreBackup(root, name);
  const restored = new MemoryStore(root);
  try {
    assert.equal(restored.search({ query: 'İzmir' })[0].jid, 'a');
    assert.deepEqual(restored.history('a'), turn);
    assert.deepEqual(restored.notes('a'), { summary: 'summary', pending: turn });
    assert.equal(restored.db.prepare('SELECT model FROM models').pluck().get(), 'alias');
  } finally { restored.close(); }
});

test('automatic backup runs when due, survives restart, rotates managed files only and keeps good copies on failure', async t => {
  const { root, store } = fixture(t);
  const backups = new Backups(store.db, root, { backupKeep: 2 });
  try {
    await backups.start();
    await until(async () => (await backups.list()).length && !backups.inFlight);
    const [first] = await backups.list();
    backups.stop();
    await backups.start();
    assert.ok(backups.nextAt - Date.now() > 23 * 3600_000);
    fs.writeFileSync(path.join(backups.dir, 'other.sqlite'), 'keep');
    await backups.run();
    await backups.run();
    const valid = await backups.list();
    assert.equal(valid.length, 2);
    assert.ok(valid.every(f => f.name !== first.name));
    assert.equal(fs.readFileSync(path.join(backups.dir, 'other.sqlite'), 'utf8'), 'keep');
    store.db.pragma('user_version = 999');
    await assert.rejects(backups.run(), /Invalid SQLite backup/);
    assert.deepEqual(await backups.list(), valid);
    assert.equal((await backups.status()).failed, true);
    assert.ok(!fs.readdirSync(backups.dir).some(f => f.includes('.partial')));
  } finally { backups.stop(); }
});

test('a corrupt snapshot cannot create a live database', async t => {
  const { root, store } = fixture(t);
  store.close();
  const name = 'memory-1234567890000-1fabc123.sqlite';
  fs.mkdirSync(path.join(root, 'backups'));
  fs.writeFileSync(path.join(root, 'backups', name), 'broken');
  fs.renameSync(path.join(root, 'memory.sqlite'), path.join(root, 'original'));
  await assert.rejects(restoreBackup(root, name));
  assert.equal(fs.existsSync(path.join(root, 'memory.sqlite')), false);
});

function sse(chunks) {
  const bytes = new TextEncoder().encode(chunks.map(c => 'data: ' + (typeof c === 'string' ? c : JSON.stringify(c)) + '\r\n\r\n').join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}
const choice = delta => ({ choices: [{ delta }] });

test('SSE timing ignores metadata, reconstructs UTF-8 and preserves final usage', async () => {
  const started = Date.now();
  const r = await completion(sse([
    choice({ role: 'assistant' }), choice({ content: 'İyi' }), choice({ content: ' günler 🌻' }),
    { choices: [], timings: { cache_n: 40 }, usage: { completion_tokens: 2 } }, '[DONE]',
  ]));
  assert.equal(r.choices[0].message.content, 'İyi günler 🌻');
  assert.ok(r.firstTextAt >= started);
  assert.equal(r.usage.completion_tokens, 2);
  assert.equal(r.timings.cache_n, 40);
  assert.deepEqual(await completion(Response.json({ answer: 'OK' })), { answer: 'OK' });
  await assert.rejects(completion(sse([choice({ content: 'partial' })])), /Incomplete/);
});

test('interleaved tool calls retain ids, names and fragmented arguments, without a fake first token', async () => {
  const part = (index, id, name, args) => choice({ tool_calls: [{ index, id, function: { name, arguments: args } }] });
  const r = await completion(sse([
    part(0, 'one', 'web_', '{"query":'), part(1, 'two', 'recall_memory', '{}'),
    part(0, undefined, 'search', '"izmir"}'), '[DONE]',
  ]));
  assert.equal(r.firstTextAt, undefined);
  const [a, b] = r.choices[0].message.tool_calls;
  assert.equal(a.function.name, 'web_search');
  assert.equal(a.id, 'one');
  assert.deepEqual(JSON.parse(a.function.arguments), { query: 'izmir' });
  assert.equal(b.id, 'two');
});

test('nearest-rank percentiles ignore unavailable timings and report real system memory', () => {
  assert.equal(summarize([]).p95Ms, null);
  const metrics = summarize(Array.from({ length: 20 }, (_, i) => ({
    totalMs: 20 - i, firstTokenMs: i === 1 ? 123 : null,
  })));
  assert.deepEqual(metrics, { samples: 20, p50Ms: 10, p95Ms: 19, firstTokenP50Ms: 123, firstTokenP95Ms: 123 });
  const system = systemMetrics();
  assert.ok(system.totalBytes >= system.usedBytes && system.botBytes > 0);
});

test('semantic search fails open to keyword recall without model files, merging deduplicates ids', async t => {
  const { root } = fixture(t);
  const m = new SemanticMemory(root);
  m.start();
  assert.equal(m.status.state, 'missing');
  assert.equal(new SemanticMemory(root, false).status.state, 'off');
  assert.equal(await m.search({ query: 'test', jid: 'a' }), null);
  const hits = combineRecall([{ id: 1 }, { id: 3 }], [{ id: 3 }, { id: 2 }], 3);
  assert.deepEqual(hits.map(m => m.id), [1, 2, 3]);
  const ranked = combineRecall([{ id: 1 }, { id: 50 }], [{ id: 9 }], 2);
  assert.deepEqual(ranked.map(m => m.id), [1, 9]);
});

// No network in tests. With npm run setup:semantic installed, exercise actual
// quantized inference, cross-chat privacy, exclusion and durable vectors.
const assets = fileURLToPath(new URL('../semantic-model/', import.meta.url));
if (fs.existsSync(path.join(assets, 'model_quantized.onnx'))) {
  test('real MiniLM finds a Turkish paraphrase, respects scope, excludes recent and removes forgotten vectors', async t => {
    const { root, store } = fixture(t);
    fs.symlinkSync(assets, path.join(root, 'semantic-model'), 'junction');
    const original = 'Otomobili apartmanın önüne bıraktım.';
    const query = 'Arabamı nereye park ettim?';
    store.append('a', 'a', [msg(original), msg('Yarın müzeye gidelim.')], []);
    store.append('b', 'b', [msg(query)], []);
    const m = new SemanticMemory(root);
    m.start();
    try {
      await until(() => m.status.state === 'ready' && m.status.pending === 0, 20000);
      assert.deepEqual(store.search({ jid: 'a', query }), []);
      const hits = await m.search({ jid: 'a', query, timeout: 3000 });
      assert.equal(hits[0].content, original);
      assert.ok(hits.every(h => h.jid === 'a'));
      assert.deepEqual(await m.search({ query, jid: 'a', excludeRecent: 2, timeout: 3000 }), []);
      store.clear('a', 'a');
      assert.equal(store.db.prepare('SELECT count(*) FROM minilm_v1').pluck().get(), 1);
      store.append('a', 'a', [msg(original)], []);
      await until(() => store.db.prepare('SELECT count(*) FROM minilm_v1 WHERE vector IS NOT NULL').pluck().get() === 2);
      assert.equal((await m.search({ query, jid: 'a', timeout: 3000 }))[0].content, original);
    } finally { await m.close(); }
  });
}
