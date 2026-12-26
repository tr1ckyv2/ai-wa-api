#!/usr/bin/env node
// Interactive setup wizard: answers create config.json from an example config.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const EXAMPLES = { en: 'config.example.en.json', tr: 'config.example.json' };

// Piped input (for example tests or scripts) is read line by line; a terminal uses readline.
const piped = !process.stdin.isTTY;
const pipeLines = piped ? fs.readFileSync(0, 'utf8').split(/\r?\n/) : [];
if (piped && pipeLines.length && pipeLines[pipeLines.length - 1] === '') pipeLines.pop();
let pipeIndex = 0;
const rl = piped ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
if (rl) {
  rl.on('SIGINT', () => {
    console.log('\nCancelled. config.json was not changed.');
    process.exit(130);
  });
}
const closeInput = () => {
  if (rl) rl.close();
};

async function ask(question, fallback = '') {
  const suffix = fallback !== '' ? ` [${fallback}]` : '';
  const label = `${question}${suffix}: `;
  let answer = '';
  if (piped) {
    process.stdout.write(label);
    const line = pipeIndex < pipeLines.length ? pipeLines[pipeIndex++] : '';
    console.log(line);
    answer = line.trim();
  } else {
    try {
      answer = (await rl.question(label)).trim();
    } catch {
      answer = '';
    }
  }
  return answer === '' ? fallback : answer;
}

const yes = (value) => ['y', 'yes', 'e', 'evet', '1', 'true'].includes(String(value).trim().toLowerCase());
const digits = (value) => String(value || '').replace(/\D/g, '');
const unique = (list) => [...new Set(list.filter(Boolean))];

function applyNames(cfg, ownerLabel, opName) {
  const swap = (text) =>
    text.replace(/\b(Alex|Jordan)\b/g, (name) => (name === 'Alex' ? ownerLabel : opName));
  for (const key of ['systemPrompt', 'opSystemPrompt', 'selfSystemPrompt', 'opTurnNote']) {
    if (typeof cfg[key] === 'string') cfg[key] = swap(cfg[key]);
  }
}

console.log('ai-wa-api setup wizard');
console.log('Press Enter to accept the value in brackets.\n');

const langAnswer = (await ask('Prompt language: en (English) or tr (Turkish)', 'en')).toLowerCase();
const lang = ['tr', 't', '2', 'turkish', 'türkçe', 'turkce'].includes(langAnswer) ? 'tr' : 'en';
const templateFile = path.join(ROOT, EXAMPLES[lang]);
if (!fs.existsSync(templateFile)) {
  console.error(`Example config not found: ${templateFile}`);
  closeInput();
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(templateFile, 'utf8'));

const model = await ask('Model alias passed to llama-server (--alias)', cfg.model || 'gemma4-26b');
const serverUrl = (await ask('llama-server URL', cfg.serverUrl || 'http://127.0.0.1:8080')).replace(/\/+$/, '');
const slotDir = await ask('Slot cache folder (--slot-save-path)', cfg.slotDir || '');
let ownerName = '';
while (!ownerName) ownerName = await ask('Your name (the first word is used as the message tag)', (cfg.owner && cfg.owner.name) || 'Alex');
let opName = '';
while (!opName) opName = await ask('Name of the OP contact', cfg.opContactName || 'Jordan');

let opPhone = '';
for (let tries = 0; tries < 5; tries++) {
  const raw = await ask('OP contact phone number (country code + number, digits only)');
  opPhone = digits(raw);
  if (/^\d{6,15}$/.test(opPhone)) break;
  console.log('Please enter digits only, for example 905551112233.');
  opPhone = '';
}
if (!opPhone) {
  console.error('No valid OP phone number was entered. config.json was not changed.');
  closeInput();
  process.exit(1);
}

const opLidRaw = digits(await ask('OP contact LID (optional, digits only)', ''));
const opLid = /^\d{6,20}$/.test(opLidRaw) ? opLidRaw : '';
if (opLidRaw && !opLid) console.log('LID looks invalid; leaving it out. You can add it to opChatIds later.');

const othersRaw = await ask('Other allowed phone numbers (comma separated, optional)', '');
const others = othersRaw.split(',').map(digits).filter((x) => /^\d{6,15}$/.test(x));
const enablePcTools = yes(await ask('Enable PC tools (pc_run, pc_screenshot)? (y/N)', 'n'));

cfg.model = model;
cfg.serverUrl = serverUrl;
cfg.slotDir = slotDir;
cfg.owner = { ...(cfg.owner || {}), name: ownerName };
if (!cfg.owner.profileFile) cfg.owner.profileFile = 'owner-profile.txt';
cfg.opContactName = opName;
cfg.contacts = { [opPhone]: lang === 'tr' ? 'sevgilisi' : 'partner' };
cfg.allowedIds = unique([opPhone, ...others]);
cfg.opIds = [opPhone];
cfg.opChatIds = unique([opPhone, opLid]);
delete cfg.semaChatIds;
cfg.enablePcTools = enablePcTools;
cfg.replyInGroups = false;
cfg.replyToSelfChat = cfg.replyToSelfChat !== false;

const ownerLabel = ownerName.trim().split(/\s+/)[0];
applyNames(cfg, ownerLabel, opName);

console.log('');
if (fs.existsSync(CONFIG_FILE)) {
  if (!yes(await ask('config.json already exists. Overwrite? (y/N)', 'n'))) {
    console.log('Cancelled. config.json was not changed.');
    closeInput();
    process.exit(0);
  }
  fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.bak`);
  console.log('Old config saved as config.json.bak.');
}

fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`);
closeInput();

console.log(`Wrote ${CONFIG_FILE}`);
console.log(`- tag for you: [${ownerLabel}] (owner.name: ${ownerName})`);
console.log(`- tag for OP contact: [${opName}]`);
console.log(`- allowedIds: ${cfg.allowedIds.join(', ')}`);
console.log(`- opChatIds: ${cfg.opChatIds.join(', ')}`);
console.log(`- PC tools: ${enablePcTools ? 'ON' : 'off'}`);
console.log('');
console.log('Next steps:');
console.log('1. Start llama-server (README section 2).');
console.log('2. Run: npm run doctor');
console.log('3. Start the bot: npm start (scan qr.png on first start).');
if (ownerName !== 'Alex' || opName !== 'Jordan') {
  console.log('The example prompts use the first word of your name. Review the prompts in config.json if you want changes.');
}
