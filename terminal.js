// Local command runner for the admin panel. Supports normal Administrator commands and
// TrustedInstaller commands (through scripts/trusted-run.ps1, which uses parent-process token inheritance).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TRUSTED_SCRIPT = path.join(ROOT, 'scripts', 'trusted-run.ps1');
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const PS_EXE = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CMD_EXE = path.join(SYSTEM_ROOT, 'System32', 'cmd.exe');
const TASKKILL_EXE = path.join(SYSTEM_ROOT, 'System32', 'taskkill.exe');
const TI_SID = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
const MAX_OUTPUT = 200000;
const MAX_COMMAND = 20000;
const EXEC_EXTS = new Set(['.exe', '.com', '.bat', '.cmd', '.ps1', '.msi']);

function truncate(text, max = MAX_OUTPUT) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}\n... (cikti kisaltildi)` : s;
}

function combine(out, err) {
  let text = String(out || '').replace(/\s+$/, '');
  const errorText = String(err || '').replace(/\s+$/, '');
  if (errorText) text += (text ? '\n' : '') + errorText;
  return truncate(text);
}

function batchQuote(value) {
  return `"${String(value).replace(/%/g, '%%')}"`;
}

function runProcess(file, args, { cwd, timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ error: 'Bu ozellik yalnizca Windows bilgisayarda calisir.' });
      return;
    }
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: env || process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ error: e?.message || String(e) });
      return;
    }
    let out = '';
    let err = '';
    let done = false;
    let timedOut = false;
    let killFallback = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      resolve(result);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (out.length < MAX_OUTPUT * 2) out += d;
    });
    child.stderr.on('data', (d) => {
      if (err.length < MAX_OUTPUT * 2) err += d;
    });
    child.on('error', (e) => finish({ error: e?.message || String(e) }));
    child.on('close', (code) => finish({ out, err, exitCode: code, timedOut }));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        spawn(TASKKILL_EXE, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {}
      killFallback = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish({ out, err, exitCode: null, timedOut: true });
      }, 3000);
    }, timeoutMs);
  });
}

function startLineFor(filePath, args, cwd) {
  const ext = path.extname(filePath).toLowerCase();
  const tail = args ? ` ${args}` : '';
  if (ext === '.ps1') {
    return `start "" /D ${batchQuote(cwd)} ${batchQuote(PS_EXE)} -NoProfile -ExecutionPolicy Bypass -File ${batchQuote(filePath)}${tail}`;
  }
  if (ext === '.msi') {
    return `start "" /D ${batchQuote(cwd)} msiexec.exe /i ${batchQuote(filePath)}${tail}`;
  }
  return `start "" /D ${batchQuote(cwd)} ${batchQuote(filePath)}${tail}`;
}

export function createTerminal({ trustedScript = DEFAULT_TRUSTED_SCRIPT } = {}) {
  let cwd = os.homedir();

  function resolveDirectory(command) {
    const raw = String(command || '').trim();
    if (/^(?:cd|chdir|set-location|sl)$/i.test(raw)) {
      return { matched: true, target: cwd };
    }
    const m = /^(?:cd(?:\s+\/d)?|chdir|set-location|sl)\s+(.+)$/i.exec(raw);
    if (!m) return { matched: false };
    if (/[\r\n;&|<>]/.test(m[1])) return { matched: false };
    let target = m[1].trim();
    if ((target.startsWith('"') && target.endsWith('"')) || (target.startsWith("'") && target.endsWith("'"))) {
      target = target.slice(1, -1);
    }
    if (!target) return { matched: true, target: cwd };
    target = target.replace(/%([^%]+)%/g, (all, name) => process.env[name] ?? all);
    if (target === '~') target = os.homedir();
    const next = path.resolve(cwd, target);
    try {
      if (fs.existsSync(next) && fs.statSync(next).isDirectory()) return { matched: true, target: next };
    } catch {}
    return { matched: false };
  }

  async function runTrusted(command, shell, timeoutSeconds) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ti-'));
    try {
      const verifyPath = path.join(dir, 'verify.ps1');
      const bodyPath = path.join(dir, shell === 'cmd' ? 'body.cmd' : 'body.ps1');
      const wrapperPath = path.join(dir, 'run.cmd');
      const outPath = path.join(dir, 'out.txt');
      const errPath = path.join(dir, 'err.txt');
      fs.writeFileSync(
        verifyPath,
        `$sid=[System.Security.Principal.SecurityIdentifier]'${TI_SID}'\n` +
          `$id=[System.Security.Principal.WindowsIdentity]::GetCurrent()\n` +
          `$ok=($id.User -eq $sid) -or ([System.Security.Principal.WindowsPrincipal]$id).IsInRole($sid)\n` +
          `if (-not $ok) { exit 1 }\n`,
        'utf8'
      );
      let invoke;
      if (shell === 'cmd') {
        fs.writeFileSync(bodyPath, `${command}\r\n`, 'utf8');
        invoke = `call ${batchQuote(bodyPath)} > ${batchQuote(outPath)} 2> ${batchQuote(errPath)}\r\nexit /b %errorlevel%`;
      } else {
        const body =
          `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\n` +
          `$OutputEncoding=[System.Text.Encoding]::UTF8\n` +
          `${command}\n` +
          `if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }\n`;
        fs.writeFileSync(bodyPath, `\uFEFF${body}`, 'utf8');
        invoke = `${batchQuote(PS_EXE)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${batchQuote(bodyPath)} > ${batchQuote(outPath)} 2> ${batchQuote(errPath)}\r\nexit /b %errorlevel%`;
      }
      const wrapper = [
        '@echo off',
        'chcp 65001 >nul',
        `${batchQuote(PS_EXE)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${batchQuote(verifyPath)} >nul 2>&1`,
        'if errorlevel 1 (',
        `  echo TrustedInstaller kimligi dogrulanamadi.> ${batchQuote(errPath)}`,
        '  exit /b 90',
        ')',
        `cd /d ${batchQuote(cwd)} 2> ${batchQuote(errPath)}`,
        'if errorlevel 1 exit /b 91',
        invoke,
        '',
      ].join('\r\n');
      fs.writeFileSync(wrapperPath, wrapper, 'utf8');
      const helper = await runProcess(
        PS_EXE,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', trustedScript, '-Wrapper', wrapperPath, '-TimeoutSeconds', String(timeoutSeconds)],
        { cwd: dir, timeoutMs: (timeoutSeconds + 25) * 1000 }
      );
      if (helper.error) return { error: helper.error };
      let info = null;
      for (const line of String(helper.out || '').split(/\r?\n/).reverse()) {
        const s = line.trim();
        if (!s) continue;
        if (s.startsWith('{')) {
          try { info = JSON.parse(s); } catch {}
          break;
        }
      }
      if (!info) {
        const detail = (helper.err || helper.out || '').trim();
        return { error: detail || 'TrustedInstaller yardimcisi yanit vermedi.' };
      }
      if (!info.ok) return { error: info.error || 'TrustedInstaller baslatilamadi.' };
      let out = '';
      let err = '';
      try { out = fs.readFileSync(outPath, 'utf8'); } catch {}
      try { err = fs.readFileSync(errPath, 'utf8'); } catch {}
      return {
        output: combine(out, err),
        exitCode: info.exitCode,
        timedOut: info.timedOut === true || helper.timedOut === true,
      };
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  async function run(input = {}) {
    if (process.platform !== 'win32') return { ok: false, error: 'Bu ozellik yalnizca Windows bilgisayarda calisir.' };
    const command = String(input.command ?? '').replace(/\r\n/g, '\n');
    if (!command.trim()) return { ok: false, error: 'Komut bos.' };
    if (command.length > MAX_COMMAND) return { ok: false, error: 'Komut cok uzun.' };
    const shell = input.shell === 'cmd' ? 'cmd' : 'powershell';
    const trusted = input.trusted === true;
    const timeoutValue = Number(input.timeoutSeconds);
    const timeoutSeconds = Number.isFinite(timeoutValue) ? Math.min(600, Math.max(1, Math.round(timeoutValue))) : 120;
    const startedAt = Date.now();

    const cd = resolveDirectory(command);
    if (cd.matched) {
      cwd = cd.target;
      return {
        ok: true,
        output: cwd,
        exitCode: 0,
        timedOut: false,
        trusted,
        shell,
        cwd,
        durationMs: Date.now() - startedAt,
      };
    }

    try {
      if (trusted) {
        const result = await runTrusted(command, shell, timeoutSeconds);
        if (result.error) return { ok: false, error: result.error };
        return {
          ok: true,
          output: result.output,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          trusted: true,
          shell,
          cwd,
          durationMs: Date.now() - startedAt,
        };
      }
      let result;
      if (shell === 'cmd') {
        result = await runProcess(CMD_EXE, ['/d', '/s', '/c', `chcp 65001>nul & ${command}`], {
          cwd,
          timeoutMs: timeoutSeconds * 1000,
        });
      } else {
        const script =
          '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ' +
          command;
        result = await runProcess(
          PS_EXE,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { cwd, timeoutMs: timeoutSeconds * 1000 }
        );
      }
      if (result.error) return { ok: false, error: result.error };
      return {
        ok: true,
        output: combine(result.out, result.err),
        exitCode: result.exitCode,
        timedOut: result.timedOut === true,
        trusted: false,
        shell,
        cwd,
        durationMs: Date.now() - startedAt,
      };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  async function runFile(filePath, { trusted = false, args = '', cwd: runCwd, detached = true } = {}) {
    if (process.platform !== 'win32') throw new Error('Bu ozellik yalnizca Windows bilgisayarda calisir.');
    const fullPath = path.resolve(String(filePath || ''));
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      throw new Error('Dosya bulunamadi.');
    }
    if (!st.isFile()) throw new Error('Hedef bir dosya degil.');
    if (!EXEC_EXTS.has(path.extname(fullPath).toLowerCase())) {
      throw new Error('Bu dosya turu calistirilamaz.');
    }
    const workDir = runCwd ? path.resolve(runCwd) : path.dirname(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const argumentText = String(args || '').trim();
    const argList = argumentText ? argumentText.split(/\s+/) : [];
    const startLine = startLineFor(fullPath, argumentText, workDir);
    if (!trusted) {
      let child;
      if (ext === '.ps1') {
        child = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fullPath, ...argList], {
          cwd: workDir, detached: true, stdio: 'ignore', windowsHide: true,
        });
      } else if (ext === '.msi') {
        child = spawn(path.join(SYSTEM_ROOT, 'System32', 'msiexec.exe'), ['/i', fullPath, ...argList], {
          cwd: workDir, detached: true, stdio: 'ignore', windowsHide: true,
        });
      } else if (ext === '.cmd' || ext === '.bat') {
        child = spawn(CMD_EXE, ['/d', '/c', fullPath, ...argList], {
          cwd: workDir, detached: true, stdio: 'ignore', windowsHide: true,
        });
      } else {
        child = spawn(fullPath, argList, {
          cwd: workDir, detached: true, stdio: 'ignore', windowsHide: true,
        });
      }
      child.unref();
      return { ok: true, trusted: false, detached: true, file: path.basename(fullPath) };
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ti-'));
    try {
      const verifyPath = path.join(dir, 'verify.ps1');
      const wrapperPath = path.join(dir, 'run.cmd');
      fs.writeFileSync(
        verifyPath,
        `$sid=[System.Security.Principal.SecurityIdentifier]'${TI_SID}'\n` +
          `$id=[System.Security.Principal.WindowsIdentity]::GetCurrent()\n` +
          `$ok=($id.User -eq $sid) -or ([System.Security.Principal.WindowsPrincipal]$id).IsInRole($sid)\n` +
          `if (-not $ok) { exit 1 }\n`,
        'utf8'
      );
      const wrapper = [
        '@echo off',
        'chcp 65001 >nul',
        `${batchQuote(PS_EXE)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${batchQuote(verifyPath)} >nul 2>&1`,
        'if errorlevel 1 exit /b 90',
        startLine,
        'exit /b %errorlevel%',
        '',
      ].join('\r\n');
      fs.writeFileSync(wrapperPath, wrapper, 'utf8');
      const helper = await runProcess(
        PS_EXE,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', trustedScript, '-Wrapper', wrapperPath, '-TimeoutSeconds', '30'],
        { cwd: dir, timeoutMs: 55000 }
      );
      if (helper.error) throw new Error(helper.error);
      let info = null;
      for (const line of String(helper.out || '').split(/\r?\n/).reverse()) {
        const s = line.trim();
        if (!s) continue;
        if (s.startsWith('{')) {
          try { info = JSON.parse(s); } catch {}
          break;
        }
      }
      if (!info || !info.ok) throw new Error(info?.error || (helper.err || helper.out || 'TrustedInstaller calistirilamadi.').trim());
      if (info.exitCode !== 0) throw new Error(`TrustedInstaller calisma kodu: ${info.exitCode}`);
      return { ok: true, trusted: true, detached: true, file: path.basename(fullPath) };
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  return {
    run,
    runFile,
    status: () => ({ cwd, platform: process.platform }),
    cwd: () => cwd,
  };
}
