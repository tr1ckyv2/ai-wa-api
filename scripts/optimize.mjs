// Measure the GGUF on the machine that runs llama-server. No model downloads.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const profile = path.resolve(path.dirname(script), '../llama-cpu.json');
const model = process.env.MODEL || 'C:/LocalAI/models/gemma-4-26B-A4B-it-uncensored-Q4_K_M.gguf';
const bench = process.env.LLAMA_BENCH || (process.platform === 'win32'
  ? 'C:/LocalAI/llama.cpp/llama-bench.exe' : 'llama-bench');

function candidates(limit) {
  const values = [4, 5, 6, 8, 12].filter(n => n <= limit);
  return values.length ? values : [limit];
}

function best(rows, options) {
  const measured = options.map(option => {
    const row = rows.find(item => Object.entries(option).every(([key, value]) => item[key] === value));
    if (!Number.isFinite(row?.avg_ts) || row.avg_ts <= 0) {
      throw new Error('Missing or invalid llama-bench result: ' + JSON.stringify(option));
    }
    return { ...option, avg_ts: row.avg_ts };
  });
  console.table(measured);
  return measured.sort((a, b) => b.avg_ts - a.avg_ts)[0];
}

export function tune(run, limit) {
  const threads = candidates(limit);
  const rows = run(['-t', threads.join(','), '-b', '1024', '-ub', '512', '-p', '512', '-n', '64']);
  const gen = best(rows, threads.map(n_threads => ({ n_threads, n_prompt: 0, n_gen: 64 })));
  const pp = best(rows, threads.map(n_threads => ({ n_threads, n_prompt: 512, n_gen: 0 })));
  // Test batch sizes at a prompt length that actually exercises the larger batch.
  const batches = run(['-t', String(pp.n_threads), '-b', '512,1024', '-ub', '256,512', '-p', '1024', '-n', '0']);
  const batch = best(batches, [512, 1024].flatMap(n_batch => [256, 512].map(n_ubatch => ({
    n_threads: pp.n_threads, n_prompt: 1024, n_gen: 0, n_batch, n_ubatch,
  }))));
  return { threads: gen.n_threads, batchThreads: pp.n_threads, batch: batch.n_batch, ubatch: batch.n_ubatch };
}

// Only whitelisted integers may reach a Windows command line.
export function cpuFlags(settings, limit) {
  const { threads, batchThreads, batch, ubatch } = settings;
  if (![threads, batchThreads].every(n => candidates(limit).includes(n)) ||
      ![512, 1024].includes(batch) || ![256, 512].includes(ubatch)) {
    throw new Error('Invalid CPU profile');
  }
  return `-ngl 0 -t ${threads} -tb ${batchThreads} -b ${batch} -ub ${ubatch}`;
}

function main() {
  const limit = os.availableParallelism();
  const cpu = os.cpus()[0].model;
  const modelPath = path.resolve(model);
  if (!fs.existsSync(modelPath)) throw new Error('Set MODEL to your GGUF file. Missing: ' + modelPath);
  const modelBytes = fs.statSync(modelPath).size;
  if (process.argv[2] === '--flags') {
    const saved = JSON.parse(fs.readFileSync(profile, 'utf8'));
    if (saved.cpu !== cpu || saved.modelPath !== modelPath || saved.modelBytes !== modelBytes) {
      throw new Error('CPU or GGUF changed. Run npm run optimize again.');
    }
    console.log(cpuFlags(saved, limit));
    return;
  }

  console.log(cpu, limit, 'logical CPUs,', Math.round(os.totalmem() / 2 ** 30), 'GiB RAM');
  console.log('CPU benchmark (3 repetitions). Keep the bot and llama-server stopped until completion.');
  const settings = tune(args => {
    const output = execFileSync(bench, ['-m', modelPath, '-ngl', '0', '-ctk', 'q8_0', '-ctv', 'q8_0',
      '-fa', 'on', '-r', '3', '-o', 'json', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    return JSON.parse(output);
  }, limit);
  const flags = cpuFlags(settings, limit);
  fs.writeFileSync(profile + '.tmp', JSON.stringify({ cpu, modelPath, modelBytes, ...settings }, null, 2) + '\n');
  fs.renameSync(profile + '.tmp', profile);
  console.log('Saved llama-cpu.json for the Windows launchers:', flags);
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
