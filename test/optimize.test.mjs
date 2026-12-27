import assert from 'node:assert/strict';
import test from 'node:test';
import { tune, cpuFlags } from '../scripts/optimize.mjs';

test('CPU tuning measures generation and prompt independently, then tests batch sizes', () => {
  const calls = [];
  const settings = tune(args => {
    calls.push(args);
    if (calls.length === 1) {
      assert.equal(args[1], '4,5,6');
      return [4, 5, 6, 8, 12].flatMap(n_threads => [
        { n_threads, n_prompt: 512, n_gen: 0, avg_ts: 10 * n_threads },
        { n_threads, n_prompt: 0, n_gen: 64, avg_ts: n_threads === 6 ? 27 : 20 },
      ]);
    }
    if (calls.length === 2) {
      assert.equal(args[1], '4,5,6,8,12');
      return [4, 5, 6, 8, 12].flatMap(n_threads => [
        { n_threads, n_prompt: 512, n_gen: 0, avg_ts: 10 * n_threads },
        { n_threads, n_prompt: 0, n_gen: 64, avg_ts: n_threads === 6 ? 27 : 20 },
      ]);
    }
    assert.equal(args[1], '12');
    return [512, 1024].flatMap(n_batch => [256, 512].map(n_ubatch => ({
      n_threads: 12, n_batch, n_ubatch, n_prompt: 1024, n_gen: 0,
      avg_ts: n_batch === 512 && n_ubatch === 256 ? 130 : 110,
    })));
  }, 12);
  assert.equal(calls.length, 3);
  assert.equal(settings.threads, 6);
  assert.equal(settings.batchThreads, 12);
  assert.equal(settings.cpuMask, '0x555');
  assert.equal(settings.batchMask, '0xFFF');
  assert.equal(cpuFlags(settings, 12),
    '-ngl 0 -t 6 -tb 12 -b 512 -ub 256 -C 0x555 -Cb 0xFFF --cpu-strict 1 --cpu-strict-batch 1');
  assert.throws(() => cpuFlags({ ...settings, threads: '6 & echo' }, 12));
  assert.throws(() => cpuFlags(settings, 6));
  assert.throws(() => cpuFlags({ ...settings, cpuMask: '0x555 & calc' }, 12));
});

test('generation threads are capped by the CPUs in the generation mask', () => {
  const calls = [];
  const settings = tune(args => {
    calls.push(args);
    const threads = args[1].split(',').map(Number);
    if (calls.length === 1) {
      return threads.map(n_threads => ({ n_threads, n_prompt: 0, n_gen: 64, avg_ts: 20 - n_threads }));
    }
    if (calls.length === 2) {
      return threads.flatMap(n_threads => [
        { n_threads, n_prompt: 512, n_gen: 0, avg_ts: 10 * n_threads },
        { n_threads, n_prompt: 0, n_gen: 64, avg_ts: 20 },
      ]);
    }
    return [512, 1024].flatMap(n_batch => [256, 512].map(n_ubatch => ({
      n_threads: 12, n_batch, n_ubatch, n_prompt: 1024, n_gen: 0, avg_ts: 110,
    })));
  }, 12, { cpuMask: '0x3', batchMask: '0xFFF' });
  assert.equal(calls[0][1], '2');
  assert.equal(settings.threads, 2);
  assert.equal(settings.batchThreads, 12);
  assert.match(cpuFlags(settings, 12), /-t 2 -tb 12 /);
});

test('incomplete or invalid benchmark results cannot generate a profile', () => {
  assert.throws(() => tune(() => [], 12), /Missing or invalid/);
  assert.throws(() => tune(() => [{ n_threads: 4, n_prompt: 0, n_gen: 64, avg_ts: 0 }], 4), /Missing or invalid/);
});
