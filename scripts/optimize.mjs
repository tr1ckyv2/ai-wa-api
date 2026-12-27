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

// Core pinning written into the profile and used by the Windows launchers.
// Generation runs on the CPU mask, batch/prompt processing on the batch mask.
// Override with CPU_MASK and BATCH_CPU_MASK on a CPU with a different layout.
const MASK_RE = /^0x[0-9a-fA-F]{1,16}$/;

function readMasks() {
  const cpuMask = process.env.CPU_MASK || '0x555';
  const batchMask = process.env.BATCH_CPU_MASK || '0xFFF';
  if (!MASK_RE.test(cpuMask) || !MASK_RE.test(batchMask)) {
    throw new Error('CPU_MASK and BATCH_CPU_MASK must be hex masks such as 0x555 and 0xFFF');
  }
  return { cpuMask, batchMask };
}

function maskCpus(mask) {
  let bits = BigInt(mask);
  let count = 0;
  while (bits) {
    if (bits & 1n) count++;
    bits >>= 1n;
  }
  return count;
}

function candidates(limit) {
  const values = [4, 5, 6, 8, 12].filter(n => n <= limit);
  return values.length ? values : [limit];
}

// Never ask for more threads than the mask has CPUs: extra threads pile up on
// the same cores (HT) and slowed generation on the i7-4930K in server tests.
function threadCandidates(limit, mask) {
  const cpus = maskCpus(mask);
  if (!cpus) return candidates(limit);
  const values = candidates(limit).filter(n => n <= cpus);
  return values.length ? values : [Math.min(limit, cpus)];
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

export function tune(run, limit, masks = { cpuMask: '0x555', batchMask: '0xFFF' }) {
  const genThreads = threadCandidates(limit, masks.cpuMask);
  const ppThreads = threadCandidates(limit, masks.batchMask);
  const gen = best(run(['-t', genThreads.join(','), '-b', '1024', '-ub', '512', '-p', '512', '-n', '64']),
    genThreads.map(n_threads => ({ n_threads, n_prompt: 0, n_gen: 64 })));
  const pp = best(run(['-t', ppThreads.join(','), '-b', '1024', '-ub', '512', '-p', '512', '-n', '64']),
    ppThreads.map(n_threads => ({ n_threads, n_prompt: 512, n_gen: 0 })));
  // Test batch sizes at a prompt length that actually exercises the larger batch.
  const batches = run(['-t', String(pp.n_threads), '-b', '512,1024', '-ub', '256,512', '-p', '1024', '-n', '0']);
  const batch = best(batches, [512, 1024].flatMap(n_batch => [256, 512].map(n_ubatch => ({
    n_threads: pp.n_threads, n_prompt: 1024, n_gen: 0, n_batch, n_ubatch,
  }))));
  return {
    threads: gen.n_threads,
    batchThreads: pp.n_threads,
    batch: batch.n_batch,
    ubatch: batch.n_ubatch,
    cpuMask: masks.cpuMask,
    batchMask: masks.batchMask,
  };
}

// Only whitelisted integers and hex masks may reach a Windows command line.
export function cpuFlags(settings, limit) {
  const { threads, batchThreads, batch, ubatch, cpuMask, batchMask } = settings;
  if (!MASK_RE.test(String(cpuMask)) || !MASK_RE.test(String(batchMask)) ||
      !threadCandidates(limit, cpuMask).includes(threads) ||
      !threadCandidates(limit, batchMask).includes(batchThreads) ||
      ![512, 1024].includes(batch) || ![256, 512].includes(ubatch)) {
    throw new Error('Invalid CPU profile');
  }
  return `-ngl 0 -t ${threads} -tb ${batchThreads} -b ${batch} -ub ${ubatch} -C ${cpuMask} -Cb ${batchMask} --cpu-strict 1 --cpu-strict-batch 1`;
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
  const masks = readMasks();
  const settings = tune(args => {
    const output = execFileSync(bench, ['-m', modelPath, '-ngl', '0', '-ctk', 'q8_0', '-ctv', 'q8_0',
      '-fa', 'on', '-r', '3', '-o', 'json', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    return JSON.parse(output);
  }, limit, masks);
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
