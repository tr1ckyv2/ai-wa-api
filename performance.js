import os from 'node:os';

function cpuTimes() {
  const cores = os.cpus();
  let idle = 0, total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.idle + times.user + times.sys + times.irq + times.nice;
  }
  return { idle, total };
}

let last = cpuTimes();
let sampledAt = Date.now();
let cpuPercent = null;
export function systemMetrics() {
  if (Date.now() - sampledAt >= 1000) {
    const current = cpuTimes();
    const elapsed = current.total - last.total;
    if (elapsed > 0) {
      cpuPercent = Math.max(0, Math.min(100, Math.round(100 * (1 - (current.idle - last.idle) / elapsed))));
    }
    last = current;
    sampledAt = Date.now();
  }
  const totalBytes = os.totalmem();
  return { cpuPercent, totalBytes, usedBytes: totalBytes - os.freemem(), botBytes: process.memoryUsage.rss() };
}

export function summarize(samples) {
  function percentile(key, p) {
    const sorted = samples.map(s => s[key]).filter(Number.isFinite).sort((a, b) => a - b);
    return sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  }
  return {
    samples: samples.length,
    p50Ms: percentile('totalMs', .5),
    p95Ms: percentile('totalMs', .95),
    firstTokenP50Ms: percentile('firstTokenMs', .5),
    firstTokenP95Ms: percentile('firstTokenMs', .95),
  };
}

// Observe the first text delta without sending partial replies to WhatsApp.
// Support both llama.cpp SSE and endpoints that still return one JSON object.
export async function completion(res) {
  if (!res.headers.get('content-type')?.includes('text/event-stream')) return res.json();
  const message = { role: 'assistant', content: '' };
  const result = { choices: [{ message }] };
  const calls = new Map();
  let finished = false;
  let done = false;
  let pending = '';
  function consume(line) {
    if (!line.startsWith('data:')) return;
    const body = line.slice(5).trim();
    if (body === '[DONE]') { done = true; return; }
    if (!body) return;
    const chunk = JSON.parse(body);
    if (chunk.error) throw new Error('LLM stream error');
    if (chunk.timings) result.timings = chunk.timings;
    if (chunk.usage) result.usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason != null) finished = true;
    const delta = choice.delta || {};
    if (delta.content) {
      result.firstTextAt ??= Date.now();
      message.content += delta.content;
    }
    for (const part of delta.tool_calls || []) {
      const n = part.index ?? 0;
      const call = calls.get(n) || { type: 'function', function: { name: '', arguments: '' } };
      if (part.id) call.id = part.id;
      call.function.name += part.function?.name || '';
      call.function.arguments += part.function?.arguments || '';
      calls.set(n, call);
    }
  }
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line);
    if (done) break;
  }
  if (!done) consume(pending);
  if (!finished && !done) throw new Error('Incomplete LLM stream');
  if (calls.size) message.tool_calls = [...calls.values()];
  return result;
}
