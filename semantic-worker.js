// One CPU thread for both indexing and search. Only local files are used.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as ort from 'onnxruntime-web/wasm';
import { Tokenizer } from '@huggingface/tokenizers';

const modelPath = name => path.join(workerData.root, 'semantic-model', name);
const read = name => JSON.parse(fs.readFileSync(modelPath(name), 'utf8'));
const tokenizer = new Tokenizer(read('tokenizer.json'), read('tokenizer_config.json'));
ort.env.wasm.numThreads = 1;
const session = await ort.InferenceSession.create(fs.readFileSync(modelPath('model_quantized.onnx')), {
  executionProviders: ['wasm'],
});
const width = 384;

async function embed(text) {
  const { ids } = tokenizer.encode(text.slice(0, 2048));
  // Preserve the final separator at the MiniLM sentence length limit.
  if (ids.length > 128) ids.splice(127, ids.length - 128);
  const input = {};
  for (const name of session.inputNames) {
    const data = BigInt64Array.from(ids, n => BigInt(name === 'input_ids' ? n : name === 'attention_mask' ? 1 : 0));
    input[name] = new ort.Tensor('int64', data, [1, ids.length]);
  }
  const { last_hidden_state: output } = await session.run(input);
  // No padding for a single sentence. Sum pooling followed by normalization
  // gives the same unit vector as mean pooling.
  const vector = new Float32Array(width);
  for (let i = 0; i < output.data.length; i++) vector[i % width] += output.data[i];
  const length = Math.hypot(...vector);
  if (!(length > 0)) throw new Error('Invalid MiniLM embedding');
  return vector.map(x => x / length);
}

const db = new Database(path.join(workerData.root, 'memory.sqlite'), { fileMustExist: true });
db.pragma('foreign_keys = ON');
// Version the vector space separately from the conversation schema. NULL
// vectors are durable pending jobs, including those imported from JSON.
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='minilm_v1'").get()) {
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS minilm_v1(
      id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, vector BLOB, norm REAL
    );
    CREATE INDEX IF NOT EXISTS minilm_pending ON minilm_v1(id) WHERE vector IS NULL;
    CREATE TRIGGER IF NOT EXISTS minilm_enqueue AFTER INSERT ON messages BEGIN
      INSERT INTO minilm_v1(id) VALUES(new.id);
    END;
    INSERT OR IGNORE INTO minilm_v1(id) SELECT id FROM messages;
    COMMIT;
  `);
}
const next = db.prepare(`SELECT v.id, m.jid, m.content FROM minilm_v1 v CROSS JOIN messages m ON m.id=v.id
  WHERE v.vector IS NULL ORDER BY v.id DESC LIMIT 1`);
const pending = db.prepare('SELECT count(*) FROM minilm_v1 WHERE vector IS NULL').pluck();
// A chat can be deleted and its last rowid reused during inference.
const save = db.prepare(`UPDATE minilm_v1 SET vector=?, norm=? WHERE id=? AND EXISTS
  (SELECT 1 FROM messages WHERE id=? AND jid=? AND content=?)`);
const cutoff = db.prepare('SELECT id FROM messages WHERE jid=? ORDER BY id DESC LIMIT 1 OFFSET ?').pluck();
const all = db.prepare('SELECT id, vector, norm FROM minilm_v1 WHERE vector IS NOT NULL');
const scoped = db.prepare(`SELECT v.id, v.vector, v.norm FROM messages m JOIN minilm_v1 v ON v.id=m.id
  WHERE m.jid=? AND m.id<=? AND v.vector IS NOT NULL`);
const message = db.prepare('SELECT * FROM messages WHERE id=?');

async function search({ query, jid, excludeRecent, threshold, limit, deadline }) {
  if (Date.now() > deadline) return null;
  const until = jid && cutoff.get(jid, excludeRecent);
  if (jid && !until) return [];
  const q = await embed(query);
  const rows = jid ? scoped.iterate(jid, until) : all.iterate();
  const hits = [];
  let count = 0;
  for (const { id, vector, norm } of rows) {
    if (++count % 512 === 0 && Date.now() > deadline) return null;
    const bytes = new Int8Array(vector.buffer, vector.byteOffset, vector.byteLength);
    let dot = 0;
    for (let i = 0; i < width; i++) dot += q[i] * bytes[i];
    const score = dot / norm;
    if (score < threshold || (hits.length === limit && score <= hits.at(-1).score)) continue;
    hits.push({ id, score });
    hits.sort((a, b) => b.score - a.score || b.id - a.id);
    if (hits.length > limit) hits.pop();
  }
  return hits.map(({ id, score }) => ({ ...message.get(id), score })).filter(m => m.id && (!jid || m.jid === jid));
}

let paused = false;
let queue = Promise.resolve();
let lastReport = 0;
function report() {
  lastReport = Date.now();
  parentPort.postMessage({ state: 'ready', pending: pending.get() });
}

async function indexOne() {
  if (Date.now() - lastReport >= 2000) report();
  const row = paused ? null : next.get();
  if (row) {
    const unit = await embed(row.content.replace(/^\[[^\]\n]{1,60}\]:\s*/, ''));
    // Per-vector symmetric quantization keeps a message at 384 bytes.
    const scale = 127 / Math.max(...unit.map(Math.abs));
    const bytes = Int8Array.from(unit, x => Math.round(x * scale));
    save.run(Buffer.from(bytes.buffer), Math.hypot(...bytes), row.id, row.id, row.jid, row.content);
  }
  setTimeout(() => { queue = queue.then(indexOne); }, row ? 35 : 750);
}

parentPort.on('message', job => {
  if ('pause' in job) { paused = job.pause; return; }
  queue = queue.then(async () => {
    const hits = await search(job);
    parentPort.postMessage({ id: job.id, hits });
  });
});
report();
queue = queue.then(indexOne);
