import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

// Keep strong literal matches and leave space for related messages that share
// no vocabulary. Only merge results that were already scoped to the same chat.
export function combineRecall(literal, related, limit) {
  const unique = new Map();
  for (let i = 0; i < Math.max(literal.length, related.length); i++) {
    for (const item of [literal[i], related[i]]) {
      if (item && !unique.has(item.id) && unique.size < limit) unique.set(item.id, item);
    }
  }
  return [...unique.values()].sort((a, b) => a.id - b.id);
}

export class SemanticMemory {
  constructor(root, enabled = true) {
    this.root = root;
    this.requests = new Map();
    this.seq = 0;
    const installed = ['tokenizer_config.json', 'tokenizer.json', 'model_quantized.onnx']
      .every(name => fs.existsSync(path.join(root, 'semantic-model', name)));
    this.status = { state: !enabled ? 'off' : installed ? 'loading' : 'missing', pending: null };
  }

  start() {
    if (this.status.state !== 'loading' || this.worker) return;
    const worker = new Worker(new URL('./semantic-worker.js', import.meta.url), {
      workerData: { root: this.root }, execArgv: [],
    });
    this.worker = worker;
    worker.on('message', data => {
      if (data.state) this.status = data;
      else this.requests.get(data.id)?.(data.hits);
    });
    worker.on('error', e => console.error('Semantic memory:', e.message));
    worker.on('exit', () => {
      for (const finish of this.requests.values()) finish(null);
      if (this.worker) this.status = { state: 'error', pending: null };
      this.worker = null;
    });
    worker.unref();
  }

  pause(value) {
    this.worker?.postMessage({ pause: value });
  }

  // Bot turns use a short deadline and fall back to FTS. The panel can wait
  // longer and distinguishes an unavailable index from an empty result set.
  async search({ query, jid, excludeRecent = 0, limit = 6, threshold = 0.48, timeout = 350 }) {
    if (this.status.state !== 'ready' || this.requests.size >= 4 || !query.trim()) return null;
    const id = ++this.seq;
    return new Promise(resolve => {
      const finish = hits => {
        clearTimeout(timer);
        this.requests.delete(id);
        resolve(hits);
      };
      const timer = setTimeout(() => finish(null), timeout);
      this.requests.set(id, finish);
      this.worker.postMessage({ id, query, jid, excludeRecent, limit, threshold, deadline: Date.now() + timeout });
    });
  }

  async close() {
    const worker = this.worker;
    this.status = { state: 'off', pending: null };
    this.worker = null;
    await worker?.terminate();
  }
}
