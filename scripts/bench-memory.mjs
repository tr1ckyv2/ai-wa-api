// Run a repeatable storage benchmark without opening the bot's own database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../memory-store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-wa-memory-'));
const samples = 51;

function measure(label, operation) {
  operation(); // Warm the database pages and SQLite caches.
  const times = Array.from({ length: samples }, () => {
    const start = performance.now();
    operation();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  const percentile = p => times[Math.ceil(samples * p) - 1].toFixed(3);
  console.log(label.padEnd(32), 'median', percentile(0.5), 'ms   p95', percentile(0.95), 'ms');
}

let store;
try {
  const archive = Array.from({ length: 100_000 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: 'Merhaba nasılsın bugün günlerden ' + i + (i % 10007 === 0 ? ' İzmir çarşı' : ''),
  }));
  const recent = archive.slice(-8);
  fs.writeFileSync(path.join(root, 'arsiv.json'), JSON.stringify({ chat: archive }));
  fs.writeFileSync(path.join(root, 'memory.json'), JSON.stringify({ chat: recent }));
  const start = performance.now();
  store = new MemoryStore(root);
  const elapsed = performance.now() - start;
  const { messages, bytes } = store.stats();
  console.log('Synthetic messages:', messages, '   Import:', elapsed.toFixed(0), 'ms   SQLite:', (bytes / 1048576).toFixed(1), 'MiB');
  console.log('Warm operations per test:', samples);
  measure('Archive page, common word', () => store.search({ jid: 'chat', query: 'merhaba' }));
  measure('Archive page, rare word', () => store.search({ jid: 'chat', query: 'İzmir' }));
  measure('Recall, exact match', () => store.recall('chat', 'İzmir', recent.length));
  measure('Recall, partial matches', () => store.recall('chat', 'merhaba başka nasılsın', recent.length));
  measure('Write two messages', () => store.append('chat', 'slot', recent.slice(-2), recent));
} finally {
  store?.close();
  fs.rmSync(root, { recursive: true, force: true });
}
