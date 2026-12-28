// Persistent tests for the admin terminal module and its HTTP endpoints.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTerminal } from '../terminal.js';
import { startAdminServer } from '../admin.js';

const isWindows = process.platform === 'win32';
const skip = isWindows ? false : 'Windows terminal tests';

test('terminal: PowerShell, CMD, cd and runFile validation', { skip }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-term-'));
  const term = createTerminal();
  try {
    const status = term.status();
    assert.equal(status.platform, 'win32');
    assert.ok(status.cwd);

    const cd = await term.run({ command: `cd "${temp}"` });
    assert.equal(cd.ok, true);
    assert.equal(cd.cwd, temp);
    assert.equal(term.status().cwd, temp);

    const ps = await term.run({ command: 'Write-Output "ps-ok"', shell: 'powershell', timeoutSeconds: 20 });
    assert.equal(ps.ok, true);
    assert.equal(ps.exitCode, 0);
    assert.match(ps.output, /ps-ok/);
    assert.equal(ps.trusted, false);
    assert.equal(ps.cwd, temp);

    const cmd = await term.run({ command: 'echo cmd-ok', shell: 'cmd', timeoutSeconds: 20 });
    assert.equal(cmd.ok, true);
    assert.equal(cmd.exitCode, 0);
    assert.match(cmd.output, /cmd-ok/);
    assert.equal(cmd.shell, 'cmd');

    assert.equal((await term.run({ command: '   ' })).ok, false);
    const tooLong = await term.run({ command: 'x'.repeat(20001) });
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.error, 'Komut cok uzun.');

    const okFile = path.join(temp, 'ok.cmd');
    fs.writeFileSync(okFile, '@echo off\r\nexit /b 0\r\n');
    const started = await term.runFile(okFile);
    assert.equal(started.ok, true);
    assert.equal(started.detached, true);
    assert.equal(started.file, 'ok.cmd');

    const textFile = path.join(temp, 'note.txt');
    fs.writeFileSync(textFile, 'x');
    await assert.rejects(term.runFile(textFile), /Bu dosya turu calistirilamaz/);
    await assert.rejects(term.runFile(path.join(temp, 'missing.exe')), /Dosya bulunamadi/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('admin terminal API: auth, input validation and audit logging', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-term-admin-'));
  const configFile = path.join(temp, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ adminToken: 'test-token' }));
  const calls = [];
  const logs = [];
  const terminal = {
    status: () => ({ cwd: 'C:\\Work', platform: 'win32' }),
    async run(input) {
      calls.push(input);
      if (input.command === 'fail') return { ok: false, error: 'boom', trusted: false };
      return {
        ok: true,
        output: 'done',
        exitCode: 0,
        timedOut: false,
        trusted: input.trusted === true,
        shell: input.shell === 'cmd' ? 'cmd' : 'powershell',
        cwd: 'C:\\Work',
        durationMs: 1,
      };
    },
  };
  const admin = startAdminServer({
    port: 0,
    token: 'test-token',
    configPath: configFile,
    logFile: path.join(temp, 'admin.log'),
    terminal,
    onLog: (key, vars) => logs.push({ key, vars }),
  });
  try {
    const port = await admin.ready;
    const base = 'http://127.0.0.1:' + port;
    const auth = { 'X-Admin-Token': 'test-token' };
    const jsonHeaders = { ...auth, 'Content-Type': 'application/json' };

    const pageText = await (await fetch(base + '/')).text();
    const scriptStart = pageText.indexOf('<script>') + '<script>'.length;
    const scriptEnd = pageText.lastIndexOf('</script>');
    assert.ok(scriptStart > 0 && scriptEnd > scriptStart);
    assert.doesNotThrow(() => new Function(pageText.slice(scriptStart, scriptEnd)));
    assert.ok(pageText.includes('terminalTrustedConfirm'));
    assert.ok(!pageText.includes("localStorage.getItem('adminTermTrusted')"));
    assert.ok(!pageText.includes("localStorage.setItem('adminTermTrusted'"));

    assert.equal((await fetch(base + '/api/terminal/status')).status, 401);
    const statusRes = await fetch(base + '/api/terminal/status', { headers: auth });
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), { ok: true, cwd: 'C:\\Work', platform: 'win32' });

    assert.equal((await fetch(base + '/api/terminal/run', { method: 'POST', body: '{}' })).status, 401);
    const badJson = await fetch(base + '/api/terminal/run', {
      method: 'POST', headers: jsonHeaders, body: '{bad',
    });
    assert.equal(badJson.status, 400);
    const badArray = await fetch(base + '/api/terminal/run', {
      method: 'POST', headers: jsonHeaders, body: '[]',
    });
    assert.equal(badArray.status, 400);

    const okRes = await fetch(base + '/api/terminal/run', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ command: 'echo hi', shell: 'cmd', trusted: true }),
    });
    assert.equal(okRes.status, 200);
    const okData = await okRes.json();
    assert.equal(okData.ok, true);
    assert.equal(okData.trusted, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'echo hi');
    const okLog = logs.find((entry) => entry.key === 'logs.terminalRun');
    assert.ok(okLog);
    assert.equal(okLog.vars.command, 'echo hi');
    assert.equal(okLog.vars.shell, 'CMD');
    assert.equal(okLog.vars.mode, 'TrustedInstaller');
    assert.match(okLog.vars.result, /^cikis 0$/);

    const failRes = await fetch(base + '/api/terminal/run', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ command: 'fail' }),
    });
    assert.equal(failRes.status, 400);
    const failData = await failRes.json();
    assert.equal(failData.ok, false);
    const failLog = logs.filter((entry) => entry.key === 'logs.terminalRun').at(-1);
    assert.equal(failLog.vars.mode, 'Administrator');
    assert.match(failLog.vars.result, /^hata: boom$/);
  } finally {
    await admin.stop();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
