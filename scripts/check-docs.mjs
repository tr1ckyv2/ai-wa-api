#!/usr/bin/env node
// Documentation consistency checks for README.md, README.tr.md, example configs and helper files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
const pass = (msg) => (passed++, console.log(`[OK]   ${msg}`));
const fail = (msg) => (failed++, console.log(`[FAIL] ${msg}`));
const check = (cond, okMsg, failMsg = okMsg) => (cond ? pass(okMsg) : fail(failMsg));
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(repoRoot, rel));

const en = read('README.md');
const tr = read('README.tr.md');

// 1. Language switcher and document structure.
check(en.includes('[Türkçe](README.tr.md)'), 'README.md links to README.tr.md');
check(tr.includes('[English](README.md)'), 'README.tr.md links to README.md');

const h2 = (text) => [...text.matchAll(/^## .+$/gm)].map((m) => m[0]);
const fences = (text) => text.split('\n').filter((line) => line.trim().startsWith('```')).length;
check(
  h2(en).length === h2(tr).length,
  `Both READMEs have ${h2(en).length} level-2 sections`,
  `Level-2 section count differs: README.md=${h2(en).length}, README.tr.md=${h2(tr).length}`
);
check(
  fences(en) === fences(tr),
  `Both READMEs have ${fences(en)} code fence lines`,
  `Code fence line count differs: README.md=${fences(en)}, README.tr.md=${fences(tr)}`
);

// 2. Local links and heading anchors.
const slug = (text) =>
  text
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
const headingSlugs = (text) => new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1])));
const brokenLinks = [];
for (const [name, text] of [['README.md', en], ['README.tr.md', tr]]) {
  const anchors = headingSlugs(text);
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const target = match[1].trim();
    if (/^(https?:|mailto:)/.test(target)) continue;
    if (target.startsWith('#')) {
      if (!anchors.has(target.slice(1))) brokenLinks.push(`${name}: ${target}`);
      continue;
    }
    const file = target.split('#')[0];
    if (file && !exists(file)) brokenLinks.push(`${name}: ${target}`);
  }
}
check(brokenLinks.length === 0, 'All local links and anchors resolve', `Broken links: ${brokenLinks.join(', ')}`);

// 3. Helper and example files exist and are mentioned in both READMEs.
const documentedFiles = [
  'index.js',
  'web.js',
  'admin.js',
  'memory-store.js',
  'semantic.js',
  'semantic-worker.js',
  'backups.js',
  'performance.js',
  'scripts/setup-semantic.mjs',
  'scripts/restore.mjs',
  'test/features.test.mjs',
  'models.js',
  'test/memory.test.mjs',
  'setup.js',
  'doctor.js',
  'test/smoke.test.mjs',
  'test/optimize.test.mjs',
  'test/web.test.mjs',
  'scripts/optimize.mjs',
  'scripts/bench-memory.mjs',
  'scripts/check-docs.mjs',
  'config.example.json',
  'config.example.en.json',
  'owner-profile.example.txt',
  'download-model.sh',
  'start-bot.sh',
  'start-llama.sh',
  'start-bot.cmd',
  'start-llama.cmd',
  'start-bot-hidden.vbs',
  'start-llama-hidden.vbs',
  'install-autostart.ps1',
  'ai-wa-api.service',
  'llama-server.service',
  'ai-wa-api.plist',
  'llama-server.plist',
  '.github/workflows/ci.yml',
  'SECURITY.md',
];
const docProblems = [];
for (const file of documentedFiles) {
  if (!exists(file)) docProblems.push(`missing file ${file}`);
  const inEn = en.includes(file);
  const inTr = tr.includes(file);
  if (!inEn || !inTr) docProblems.push(`${file} mentioned (en=${inEn}, tr=${inTr})`);
}
check(
  docProblems.length === 0,
  `${documentedFiles.length} repo files exist and are mentioned in both READMEs`,
  `File mention problems: ${docProblems.join('; ')}`
);

// 4. Example configs and config documentation.
let cfgTr = null;
let cfgEn = null;
try {
  cfgTr = JSON.parse(read('config.example.json'));
  cfgEn = JSON.parse(read('config.example.en.json'));
  pass('Both example configs are valid JSON');
} catch (e) {
  fail(`Example config is not valid JSON: ${e.message}`);
}
if (cfgTr && cfgEn) {
  const keysTr = Object.keys(cfgTr);
  const keysEn = Object.keys(cfgEn);
  const missingKeys = keysTr.filter((key) => !keysEn.includes(key));
  const extraKeys = keysEn.filter((key) => !keysTr.includes(key) && key !== 'texts');
  check(
    missingKeys.length === 0 && extraKeys.length === 0,
    'Example configs have the same top-level keys (English adds texts)',
    `Top-level key mismatch: missing in English=[${missingKeys}], extra in English=[${extraKeys}]`
  );

  const missingDocs = [];
  for (const key of keysTr) {
    for (const [name, text] of [['README.md', en], ['README.tr.md', tr]]) {
      if (!text.includes(`\`${key}\``) && !text.includes(`\`${key}.`)) missingDocs.push(`${name}:${key}`);
    }
  }
  check(
    missingDocs.length === 0,
    `All ${keysTr.length} top-level config keys are documented in both READMEs`,
    `Config keys missing from docs: ${missingDocs.join(', ')}`
  );

  // Compare texts keys in config.example.en.json with DEFAULT_TEXTS in index.js.
  const tmpDir = fs.mkdtempSync(path.join(repoRoot, 'test', '.tmp-docs-'));
  try {
    for (const file of ['index.js', 'web.js', 'admin.js', 'admin-page.js', 'admin-messages.js', 'admin-config.js', 'admin-ftp.js', 'models.js', 'memory-store.js', 'semantic.js', 'semantic-worker.js', 'performance.js', 'backups.js', 'doctor.js', 'terminal.js', 'ftp.js', 'ftp-tls.js', 'package.json']) {
      fs.copyFileSync(path.join(repoRoot, file), path.join(tmpDir, file));
    }
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ model: 'docs-check', serverUrl: 'http://127.0.0.1:8080', owner: { name: 'Docs Check' } })
    );
    const mod = await import(pathToFileURL(path.join(tmpDir, 'index.js')).href);
    mod.store.close();
    const flatten = (obj, prefix = '') =>
      Object.entries(obj || {}).flatMap(([key, value]) =>
        value && typeof value === 'object' ? flatten(value, `${prefix}${key}.`) : [`${prefix}${key}`]
      );
    const defaultKeys = new Set(flatten(mod.DEFAULT_TEXTS));
    const textKeys = new Set(flatten(cfgEn.texts));
    const missingInEn = [...defaultKeys].filter((key) => !textKeys.has(key));
    const extraInEn = [...textKeys].filter((key) => !defaultKeys.has(key));
    check(
      missingInEn.length === 0 && extraInEn.length === 0,
      `config.example.en.json texts covers all ${defaultKeys.size} default text keys`,
      `texts key mismatch: missing in English=[${missingInEn}], extra in English=[${extraInEn}]`
    );
  } catch (e) {
    fail(`Could not load DEFAULT_TEXTS from index.js (run npm install first): ${e.message}`);
  } finally {
    process.chdir(repoRoot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 5. Service and launchd example basics.
for (const [file, label] of [
  ['ai-wa-api.plist', 'ai-wa-api'],
  ['llama-server.plist', 'llama-server'],
]) {
  const text = read(file);
  const ok =
    text.startsWith('<?xml') &&
    text.includes('<!DOCTYPE plist') &&
    text.includes('<plist version="1.0">') &&
    text.trimEnd().endsWith('</plist>') &&
    new RegExp(`<key>Label</key>\\s*<string>${label}</string>`).test(text);
  check(ok, `${file} is a plist with Label ${label}`, `${file} is missing plist basics or Label ${label}`);
}
for (const file of ['ai-wa-api.service', 'llama-server.service']) {
  const text = read(file);
  const parts = ['[Unit]', '[Service]', '[Install]', 'ExecStart=', 'Restart='];
  const missing = parts.filter((part) => !text.includes(part));
  check(missing.length === 0, `${file} has Unit, Service, Install and ExecStart`, `${file} is missing: ${missing.join(', ')}`);
}

// 6. CI workflow runs tests and docs checks on push and pull requests.
const workflow = read('.github/workflows/ci.yml');
const ciMissing = ['push:', 'pull_request:', 'npm ci', 'npm test', 'npm run docs:check'].filter((part) => !workflow.includes(part));
check(
  ciMissing.length === 0,
  'CI workflow runs tests and documentation checks on push and pull_request',
  `CI workflow is missing: ${ciMissing.join(', ')}`
);

console.log('');
console.log(`Documentation checks: ${passed} passed, ${failed} failed.`);
if (failed) {
  console.log('Fix the failed checks above.');
  process.exit(1);
}
console.log('All documentation checks passed.');
