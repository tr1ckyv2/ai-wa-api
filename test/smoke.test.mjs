// Basic smoke tests with a fake local LLM server. No model, GPU or WhatsApp account is needed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { cacheTag } from '../models.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(check, timeoutMs = 2000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return true;
    await sleep(stepMs);
  }
  return check();
}

const requests = [];
const saves = [];
const restores = [];
let slotStatus = 200;
let holdPrefetch = false;
let prefetchAborted = false;
let active = 0;
let maxActive = 0;

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model', aliases: ['fake-model', 'light-model'] }] }));
    return;
  }
  if (req.url.startsWith('/slots/')) {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      if (req.url.endsWith('action=save')) saves.push(JSON.parse(raw).filename);
      if (req.url.endsWith('action=restore')) restores.push(JSON.parse(raw).filename);
      res.writeHead(slotStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ n_saved: 1, n_restored: 1 }));
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const userMessage = [...body.messages].reverse().find((m) => m.role === 'user');
      const text = typeof userMessage?.content === 'string' ? userMessage.content : '';
      const delay = text.includes('cokyavas') ? 1600 : text.includes('yavas') ? 300 : 20;
      const userTexts = body.messages
        .filter((m) => m.role === 'user' && typeof m.content === 'string')
        .map((m) => m.content)
        .join('\n');
      const isRetryNote = text.includes('etiketi yazma');
      let reply = 'echo:' + text;
      if (userTexts.includes('ekran-etiket-hep')) reply = '<pc_screenshot />\nHemen alıyorum güzelim.';
      else if (userTexts.includes('ekran-etiket-once')) reply = isRetryNote ? 'Bunu yapamıyorum canım.' : '<pc_screenshot />\nHemen alıyorum güzelim.';
      requests.push({
        text,
        prefetch: body.max_tokens === 1,
        model: body.model,
        cachePrompt: body.cache_prompt,
        tools: (body.tools || []).map((tool) => tool.function.name),
        assistantHasTag: body.messages.some((m) => m.role === 'assistant' && /<\s*pc_screenshot\b/i.test(String(m.content || ''))),
      });
      if (body.stream && text === 'speed') {
        const event = data => res.write('data: ' + JSON.stringify(data) + '\n\n');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        event({ choices: [{ delta: { role: 'assistant' } }] });
        setTimeout(() => {
          event({ choices: [{ delta: { content: 'echo:' } }] });
          event({ choices: [{ delta: { content: text }, finish_reason: 'stop' }],
            timings: { prompt_ms: 17, predicted_ms: 80, predicted_per_second: 12.5, prompt_n: 41, cache_n: 123 } });
          res.end('data: [DONE]\n\n');
        }, 20);
        return;
      }
      if (body.stream && text === 'json-only') {
        res.writeHead(400);
        res.end('stream not supported');
        return;
      }
      if (body.max_tokens === 1 && holdPrefetch) {
        res.once('close', () => { prefetchAborted = true; });
        return;
      }
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active--;
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: reply } }],
            usage: { completion_tokens: 2 },
            timings: { prompt_ms: 17, predicted_ms: 80, predicted_n: 2, predicted_per_second: 12.5, cache_n: 123 },
          })
        );
      }, delay);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{}');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const tmpDir = fs.mkdtempSync(path.join(repoRoot, 'test', '.tmp-'));
fs.mkdirSync(path.join(tmpDir, 'slots'), { recursive: true });
for (const file of ['index.js', 'web.js', 'admin.js', 'admin-page.js', 'admin-messages.js', 'admin-config.js', 'admin-ftp.js', 'models.js', 'memory-store.js', 'semantic.js', 'semantic-worker.js', 'performance.js', 'backups.js', 'doctor.js', 'terminal.js', 'ftp.js', 'ftp-tls.js', 'package.json']) {
  fs.copyFileSync(path.join(repoRoot, file), path.join(tmpDir, file));
}

const baseConfig = {
  model: 'fake-model',
  serverUrl: `http://127.0.0.1:${port}`,
  slotDir: path.join(tmpDir, 'slots'),
  owner: { name: 'Alex Smith' },
  opContactName: 'Jordan',
  contacts: { 111: 'partner', 222: 'friend', 333: 'friend', 555: 'friend' },
  allowedIds: ['111', '222', '333', '555'],
  opIds: ['111'],
  opChatIds: ['111', '444'],
  replyInGroups: false,
  replyToSelfChat: true,
  enablePcTools: false,
  maxHistoryMessages: 8,
  opMaxHistoryMessages: 20,
  maxReplyTokens: 50,
  mergeDelayMs: 100,
  llmTimeoutMs: 900,
};
const configFile = path.join(tmpDir, 'config.json');
let current;
async function importIndex(v) {
  current?.store.close();
  fs.rmSync(path.join(tmpDir, 'memory.sqlite'), { force: true });
  current = await import(`${pathToFileURL(path.join(tmpDir, 'index.js')).href}?v=${v}`);
  return current;
}

test('smoke tests with a fake LLM', async (t) => {
  try {
    fs.writeFileSync(configFile, JSON.stringify(baseConfig));
    let m = await importIndex(1);

    const sent = [];
    let msgN = 0;
    let outN = 0;
    const sock = {
      user: { id: '905000000000:1@s.whatsapp.net' },
      async sendMessage(jid, content, opts) {
        sent.push({
          jid,
          at: Date.now(),
          text: typeof content === 'string' ? content : content.text || content.caption || '[image]',
          quoted: opts?.quoted?.key?.id || null,
        });
        return { key: { id: 'out' + ++outN } };
      },
      async sendPresenceUpdate() {},
      async updateMediaMessage() {},
    };
    const sentTo = (num) => sent.filter((item) => item.jid === `${num}@s.whatsapp.net`);
    const send = (num, text, opts = {}) =>
      m.handleMessage(sock, {
        key: {
          remoteJid: `${num}@s.whatsapp.net`,
          id: opts.id || 'm' + ++msgN,
          fromMe: !!opts.fromMe,
        },
        message: { conversation: '.' + text },
        pushName: opts.pushName || 'User' + num,
      });
    const names = (tools) => tools.map((tool) => tool.function.name);

    await t.test('tools and config notices', async () => {
      const disabled = m;
      assert.deepEqual(names(disabled.toolsFor(false, true)), ['web_search']);
      assert.deepEqual(names(disabled.toolsFor(true, false)), ['web_search', 'recall_memory']);
      assert.deepEqual(names(disabled.toolsFor(false, false)), ['web_search']);
      assert.equal(disabled.parseCommand('YARDIM').name, 'help');
      assert.equal(disabled.parseCommand('hafiza sil onayla').name, 'clearConfirm');
      assert.equal(disabled.parseCommand('merhaba'), null);
      const offNotices = disabled.configNotices();
      assert.ok(offNotices.some((line) => line.includes('Bilgisayar araclari kapali')));

      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, enablePcTools: true }));
      const enabled = await importIndex(2);
      assert.deepEqual(enabled.configNotices(), []);
      assert.deepEqual(names(enabled.toolsFor(false, true)), ['web_search', 'pc_run', 'pc_screenshot']);
      assert.deepEqual(names(enabled.toolsFor(true, false)), ['web_search', 'recall_memory', 'pc_run', 'pc_screenshot']);
      assert.deepEqual(names(enabled.toolsFor(false, false)), ['web_search']);

      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, allowedIds: [] }));
      const warn = await importIndex(3);
      assert.ok(warn.configNotices().some((line) => line.includes('allowedIds bos')));

      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig }));
      m = await importIndex(4);
    });

    await t.test('inline screenshot tags and identity guard', async () => {
      assert.deepEqual(m.extractInlinePcCalls('ekranı göster <pc_screenshot />'), {
        text: 'ekranı göster',
        calls: [{ name: 'pc_screenshot', args: {} }],
      });
      assert.deepEqual(m.extractInlinePcCalls('<PC_SCREENSHOT data-x="1"></PC_SCREENSHOT>'), {
        text: '',
        calls: [{ name: 'pc_screenshot', args: {} }],
      });
      assert.deepEqual(m.extractInlinePcCalls('normal <pc_screenshotx>'), {
        text: 'normal <pc_screenshotx>',
        calls: [],
      });
      for (const args of [['Alex Smith', [], true], ['User222', ['222'], false], ['Jordan', ['111'], false]]) {
        const prompt = m.buildSystemContent(...args);
        assert.ok(prompt.includes('Kimlik kuralı (her zaman geçerli)'));
        assert.ok(!prompt.includes('{ownerLabel}'));
        assert.ok(!prompt.includes('{op}'));
      }
    });

    await t.test('normal contact reply and non-dot message is ignored', async () => {
      requests.length = 0;
      sent.length = 0;
      await send(222, 'merhaba', { id: 'n1' });
      assert.ok(await waitFor(() => sentTo(222).length === 1));
      assert.equal(sentTo(222)[0].text, 'echo:merhaba');
      assert.equal(sentTo(222)[0].quoted, 'n1');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].text, 'merhaba');
      assert.equal(requests[0].model, 'fake-model');
      assert.deepEqual(requests[0].tools, ['web_search']);

      await m.handleMessage(sock, {
        key: { remoteJid: '222@s.whatsapp.net', id: 'n2', fromMe: false },
        message: { conversation: 'dotsuz mesaj' },
        pushName: 'User222',
      });
      await sleep(250);
      assert.equal(sentTo(222).length, 1);
      assert.equal(requests.length, 1);
    });

    await t.test('redelivered IDs do not trigger another model call or pollute merged text', async () => {
      requests.length = sent.length = 0;
      await send(222, 'test', { id: 'delivery' });
      await send(222, 'test', { id: 'delivery' });
      assert.ok(await waitFor(() => sentTo(222).length === 1));
      assert.equal(requests[0].text, 'test');
      await send(222, 'test', { id: 'delivery' });
      await send(333, 'test', { id: 'delivery' });
      await send(222, 'test', { id: 'new-delivery' });
      assert.ok(await waitFor(() => sentTo(222).length === 2 && sentTo(333).length === 1));
      assert.deepEqual(requests.map(r => r.text), ['test', 'test', 'test']);
    });

    await t.test('OP chat tags and no PC tools when disabled', async () => {
      requests.length = 0;
      sent.length = 0;
      await send(111, 'selam', { id: 'op1' });
      assert.ok(await waitFor(() => sentTo(111).length === 1));
      assert.ok(requests[0].text.startsWith('[Jordan]: selam'));
      assert.ok(!requests[0].tools.includes('pc_run'));

      await send(111, 'naber', { id: 'own1', fromMe: true });
      assert.ok(await waitFor(() => requests.length === 2 && sentTo(111).length === 2));
      assert.ok(requests[1].text.startsWith('[Alex]: naber'));
    });

    await t.test('Sema inline screenshot tag is retried then falls back safely', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, enablePcTools: true }));
      m = await importIndex('sema-tag');
      try {
        await m.clearChatFromAdmin('111@s.whatsapp.net');
        requests.length = sent.length = 0;
        await send(111, 'ekran-etiket-once ekran görüntüsü al', { id: 'tag1', pushName: 'Jordan' });
        assert.ok(await waitFor(() => sentTo(111).length === 1));
        const first = requests.filter((r) => !r.prefetch);
        assert.equal(first.length, 2);
        assert.ok(first[0].text.includes('ekran-etiket-once'));
        assert.ok(first[1].text.includes('etiketi yazma'));
        assert.ok(first.every((r) => !r.assistantHasTag));
        assert.equal(sentTo(111)[0].text, 'Bunu yapamıyorum canım.');
        assert.ok(!sentTo(111)[0].text.includes('<pc_screenshot'));

        await m.clearChatFromAdmin('111@s.whatsapp.net');
        requests.length = sent.length = 0;
        await send(111, 'ekran-etiket-hep ekran görüntüsü al', { id: 'tag2', pushName: 'Jordan' });
        assert.ok(await waitFor(() => sentTo(111).length === 1));
        const second = requests.filter((r) => !r.prefetch);
        assert.equal(second.length, 2);
        assert.ok(second[1].text.includes('etiketi yazma'));
        assert.equal(sentTo(111)[0].text, 'Bilgisayarla ilgili bu isteği şu an yerine getiremiyorum, kusura bakma.');
        assert.ok(!sentTo(111)[0].text.includes('<pc_screenshot'));
      } finally {
        fs.writeFileSync(configFile, JSON.stringify(baseConfig));
        m = await importIndex('after-sema-tag');
      }
    });

    await t.test('rapid OP and owner messages keep separate authors and permissions', async () => {
      // A fresh history avoids triggering the anti-repeat retry on the fake LLM's echoed OP note.
      await m.clearChatFromAdmin('111@s.whatsapp.net');
      requests.length = sent.length = 0;
      await send(111, 'ilk');
      await send(111, 'ikinci', { fromMe: true });
      assert.ok(await waitFor(() => sentTo(111).length === 2));
      assert.equal(requests.length, 2);
      assert.ok(requests[0].text.startsWith('[Jordan]: ilk'));
      assert.ok(!requests[0].text.includes('ikinci'));
      assert.equal(requests[1].text, '[Alex]: ikinci');
    });

    await t.test('chat commands work without the LLM', async () => {
      requests.length = 0;
      sent.length = 0;
      await send(222, 'yardim');
      await send(222, 'durum');
      assert.ok(await waitFor(() => sentTo(222).length === 2));
      assert.equal(requests.length, 0);
      assert.ok(sentTo(222)[0].text.includes('.hafiza sil'));
      assert.ok(sentTo(222)[1].text.includes('Model: fake-model'));
      assert.ok(sentTo(222)[1].text.includes('llama-server: açık'));
      assert.ok(!sentTo(222)[1].text.includes('Bilgisayar araçları'));

      sent.length = 0;
      await send(222, 'hafiza sil');
      assert.ok(await waitFor(() => sentTo(222).length === 1));
      assert.ok(sentTo(222)[0].text.includes('yalnızca hesap sahibinin'));

      sent.length = 0;
      await send('905000000000', 'hafiza sil', { fromMe: true });
      assert.ok(await waitFor(() => sentTo('905000000000').length === 1));
      assert.ok(sentTo('905000000000')[0].text.includes('.hafiza sil onayla'));
      await send('905000000000', 'hafiza sil onayla', { fromMe: true });
      assert.ok(await waitFor(() => sentTo('905000000000').length === 2));
      assert.ok(sentTo('905000000000')[1].text.includes('silindi'));
      assert.equal(requests.length, 0);
    });

    await t.test('rapid messages merge and chats do not block each other', async () => {
      requests.length = 0;
      sent.length = 0;
      await send(222, 'bir');
      await sleep(30);
      await send(222, 'iki');
      assert.ok(await waitFor(() => requests.length === 1 && sentTo(222).length === 1));
      assert.equal(requests[0].text, 'bir\niki');
      assert.equal(sentTo(222)[0].text, 'echo:bir\niki');

      requests.length = 0;
      sent.length = 0;
      maxActive = 0;
      await send(333, 'yavas');
      assert.ok(await waitFor(() => requests.length === 1));
      const t0 = Date.now();
      await send(555, 'yardim');
      assert.ok(await waitFor(() => sentTo(555).length === 1, 600));
      assert.ok(Date.now() - t0 < 300, 'command in another chat should answer while the slow LLM call runs');
      assert.ok(await waitFor(() => sentTo(333).some((item) => item.text === 'echo:yavas'), 1500));
      assert.equal(maxActive, 1);
    });

    await t.test('LLM timeout sends the fallback reply and the queue recovers', async () => {
      requests.length = 0;
      sent.length = 0;
      await send(333, 'cokyavas');
      assert.ok(await waitFor(() => sentTo(333).some((item) => item.text.includes('cevap veremiyorum')), 1800));
      assert.equal(requests.length, 1);
      assert.ok(fs.readFileSync(path.join(tmpDir, 'bot.log'), 'utf8').includes('LLM zaman asimi'));
      await sleep(850);
      sent.length = 0;
      await send(333, 'sonra');
      assert.ok(await waitFor(() => sentTo(333).some((item) => item.text === 'echo:sonra'), 1500));
      await m.clearChatFromAdmin('333@s.whatsapp.net');
    });

    await t.test('bursts coalesce saves, trim in pairs and persist the full archive', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, slotIdleMs: 100 }));
      const bot = await importIndex('cache');
      const jid = '222@s.whatsapp.net';
      const ask = (id, text) => bot.askLLM(id + '@s.whatsapp.net', 'friend', text, [String(id)], false);
      saves.length = requests.length = 0;
      for (let i = 0; i < 10; i++) await ask(222, 'test' + i);
      assert.equal(requests.length, 10);
      assert.equal(saves.length, 0);
      assert.equal(bot.store.history(jid).length, 8);
      assert.equal(bot.store.chat(jid).archived, 20);
      assert.ok(await waitFor(() => saves.length === 1));
      await bot.slotChain;
      assert.equal(saves.length, 1);
      assert.match(saves[0], /^slot-222-[a-f0-9]{16}\.bin$/);
      assert.equal(requests[0].cachePrompt, true);
      fs.writeFileSync(path.join(tmpDir, 'slots', saves[0]), 'slot');
      restores.length = 0;
      await ask(333, 'switch');
      assert.equal(saves.length, 1, 'a clean slot should not be saved again');
      await ask(222, 'return');
      assert.deepEqual(restores, [saves[0]]);
      assert.equal(saves.length, 2);
      assert.match(saves[1], /^slot-333-/);
      assert.equal(bot.store.history(jid).length, 6);
      assert.ok(await waitFor(() => saves.length === 3));
      await bot.slotChain;
      assert.equal(requests.filter(r => r.prefetch).length, 2);
      assert.equal(saves[2], saves[0]);
      await ask(222, 'clear');
      await bot.clearChatFromAdmin(jid);
      await sleep(150);
      assert.equal(saves.length, 3, 'cleared slots must not be recreated by a timer');
      assert.ok(!bot.store.chat(jid));
    });

    await t.test('startup slot cleanup removes legacy, other-model and stale slot files', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, slotIdleMs: 100 }));
      const bot = await importIndex('prune');
      const slotsDir = path.join(tmpDir, 'slots');
      const tag = cacheTag({ id: 'default', serverUrl: baseConfig.serverUrl, model: baseConfig.model });
      const legacy = ['slot-self.bin', 'slot-905433211462.bin', 'warmup.bin'];
      for (const name of legacy) fs.writeFileSync(path.join(slotsDir, name), 'legacy');
      fs.writeFileSync(path.join(slotsDir, 'slot-other-0000000000000000.bin'), 'old-model');
      fs.writeFileSync(path.join(slotsDir, 'warmup-0000000000000000.bin'), 'old-model');
      const keepFresh = path.join(slotsDir, `slot-keep-${tag}.bin`);
      const dropStale = path.join(slotsDir, `slot-drop-${tag}.bin`);
      fs.writeFileSync(keepFresh, 'fresh');
      fs.writeFileSync(dropStale, 'stale');
      const past = new Date(Date.now() - 60000);
      fs.utimesSync(dropStale, past, past);
      const result = bot.pruneSlotFiles();
      assert.ok(result.count >= 6);
      for (const name of [...legacy, 'slot-other-0000000000000000.bin', 'warmup-0000000000000000.bin']) {
        assert.ok(!fs.existsSync(path.join(slotsDir, name)), `${name} should be removed`);
      }
      assert.ok(!fs.existsSync(dropStale), 'stale current-tag slot should be removed');
      assert.ok(fs.existsSync(keepFresh), 'fresh current-tag slot should be kept');
      fs.rmSync(keepFresh, { force: true });
    });

    await t.test('slots saved before a config change are not restored', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, slotIdleMs: 100 }));
      const bot = await importIndex('stale-config');
      const ask = (id, text) => bot.askLLM(id + '@s.whatsapp.net', 'friend', text, [String(id)], false);
      const before = saves.length;
      await ask(222, 'seed');
      assert.ok(await waitFor(() => saves.length > before));
      await bot.slotChain;
      const file = saves[saves.length - 1];
      const slotPath = path.join(tmpDir, 'slots', file);
      fs.writeFileSync(slotPath, 'slot');
      const past = new Date(Date.now() - 60000);
      fs.utimesSync(slotPath, past, past);
      fs.utimesSync(configFile, new Date(), new Date());
      const next = await importIndex('stale-config-next');
      restores.length = 0;
      requests.length = 0;
      await next.askLLM('222@s.whatsapp.net', 'friend', 'after', ['222'], false);
      await next.slotChain;
      assert.equal(requests.length, 1);
      assert.ok(!restores.includes(file), 'stale slot must not be restored');
      const afterSaves = saves.length;
      assert.ok(await waitFor(() => saves.length > afterSaves));
      await next.clearChatFromAdmin('222@s.whatsapp.net');
    });

    await t.test('a missing slot API pauses disk requests while chat generation continues', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, slotIdleMs: 5000 }));
      const bot = await importIndex('no-slots');
      saves.length = 0;
      slotStatus = 405;
      try {
        for (const id of ['222', '333', '555']) {
          const result = await bot.askLLM(id + '@s.whatsapp.net', 'friend', 'ok', [id], false);
          assert.equal(result.text, 'echo:ok');
        }
        assert.equal(saves.length, 1);
        await bot.clearChatFromAdmin('555@s.whatsapp.net');
      } finally {
        slotStatus = 200;
      }
    });

    await t.test('foreground requests interrupt speculative generation without saving partial KV', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, slotIdleMs: 60, maxHistoryMessages: 2 }));
      const bot = await importIndex('interrupt');
      requests.length = saves.length = 0;
      holdPrefetch = true;
      try {
        const ask = (id, text) => bot.askLLM(id + '@s.whatsapp.net', 'friend', text, [String(id)], false);
        await ask(222, 'first');
        await ask(222, 'second');
        assert.ok(await waitFor(() => requests.some(r => r.prefetch)));
        const result = await ask(333, 'next');
        assert.equal(result.text, 'echo:next');
        assert.ok(await waitFor(() => prefetchAborted));
        assert.ok(!saves.some(file => file.startsWith('slot-222-')));
        await bot.clearChatFromAdmin('333@s.whatsapp.net');
      } finally {
        holdPrefetch = false;
      }
    });

    await t.test('a deferred OP summary is retried even without another trim', async () => {
      const cfg = { ...baseConfig, maxHistoryMessages: 2, opMaxHistoryMessages: 6,
        opTrimBatch: 4, opSummaryBatch: 4, slotIdleMs: 100 };
      fs.writeFileSync(configFile, JSON.stringify(cfg));
      const bot = await importIndex('summary');
      const jid = '111@s.whatsapp.net';
      const ask = text => bot.askLLM(jid, 'Alex', text, ['111'], false, '', true);
      for (let i = 1; i <= 4; i++) await ask('turn ' + i);
      const pending = () => bot.store.notes('111').pending;
      assert.equal(pending().length, 6);
      await ask('follow up');
      assert.equal(bot.store.history(jid).length, 4);
      assert.ok(await waitFor(() => bot.store.notes('111').summary));
      await bot.slotChain;
      assert.deepEqual(pending(), []);
      assert.ok(bot.store.notes('111').summary.includes('turn 1'));
      await bot.clearChatFromAdmin(jid);
    });

    await t.test('an explicit rejection of streaming retries as JSON without inventing TTFT', async () => {
      const bot = await importIndex('stream-rejection');
      requests.length = 0;
      const result = await bot.askLLM('222@s.whatsapp.net', 'friend', 'json-only', ['222'], false);
      assert.equal(result.text, 'echo:json-only');
      assert.equal(result.metrics.firstTokenMs, null);
      assert.equal(requests.length, 2);
      await bot.clearChatFromAdmin('222@s.whatsapp.net');
    });

    await t.test('group messages from different participants do not merge', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, replyInGroups: true }));
      const bot = await importIndex('group');
      const jid = '555@g.us';
      requests.length = sent.length = 0;
      for (const participant of ['222@s.whatsapp.net', '333@s.whatsapp.net']) {
        await bot.handleMessage(sock, {
          key: { remoteJid: jid, participant, id: 'g' + ++msgN },
          message: { conversation: '.hello' },
        });
      }
      assert.ok(await waitFor(() => sent.length === 2));
      assert.deepEqual(requests.map(r => r.text), ['hello', 'hello']);
      await bot.clearChatFromAdmin(jid);
    });

    await t.test('Turkish archive ranking keeps recent ties and strong older matches', async () => {
      const m = await importIndex('recall');
      const jid = 'test@s.whatsapp.net';
      const messages = [{ role: 'user', content: 'İZMİR çok güzel' }];
      for (let i = 0; i < 15; i++) messages.push({ role: 'user', content: 'İzmir kayıt-' + i + '.' });
      m.store.append(jid, 'test', messages, []);
      const found = m.recallArchive(jid, 'İzmir güzel');
      assert.equal(found.split('\n').length, 10);
      assert.ok(found.includes('İZMİR çok güzel'));
      assert.ok(!found.includes('kayıt-5.'));
      assert.ok(found.endsWith('kayıt-14.'));
      assert.equal(m.recallArchive(jid, 'İzmir güzel'), found);
      m.store.clear(jid, 'test');
    });

    await t.test('admin panel is off by default and needs a token', async () => {
      fs.writeFileSync(configFile, JSON.stringify({ ...baseConfig, adminEnabled: true, adminToken: '' }));
      const noToken = await importIndex(5);
      assert.equal(noToken.startAdmin(), null);
      assert.ok(fs.readFileSync(path.join(tmpDir, 'bot.log'), 'utf8').includes('adminToken bos'));

      fs.writeFileSync(
        configFile,
        JSON.stringify({ ...baseConfig, adminEnabled: true, adminPort: 0, adminToken: 'test-admin-token' })
      );
      m = await importIndex(6);
      const admin = m.startAdmin();
      assert.ok(admin);
      try {
        const port = await admin.ready;
        assert.ok(port > 0);
        assert.equal(admin.server.address().address, '127.0.0.1');
        assert.ok(fs.readFileSync(path.join(tmpDir, 'bot.log'), 'utf8').includes('Yonetim arayuzu hazir'));

        const page = await fetch(`http://127.0.0.1:${port}/`);
        assert.equal(page.status, 200);
        const pageText = await page.text();
        assert.ok(pageText.includes('ai-wa-api admin'));
        assert.ok(pageText.includes('Clear memory'));
        assert.ok(pageText.includes('Restart bot'));
        assert.ok(pageText.includes('id="lang"'));
        assert.ok(pageText.includes('<option value="en">English</option>'));
        assert.ok(pageText.includes('<option value="tr">Türkçe</option>'));
        assert.ok(pageText.includes("'X-Admin-Lang': lang"));
        assert.ok(
          pageText.includes('Geçersiz JSON. Hiçbir şey kaydedilmedi; virgül, tırnak ve parantezleri kontrol et.')
        );

        const noAuth = await fetch(`http://127.0.0.1:${port}/api/status`);
        assert.equal(noAuth.status, 401);
        const badAuth = await fetch(`http://127.0.0.1:${port}/api/status`, {
          headers: { Authorization: 'Bearer wrong-token' },
        });
        assert.equal(badAuth.status, 401);

        sent.length = 0;
        await send(222, 'speed');
        assert.ok(await waitFor(() => sentTo(222).length === 1));
        m.store.setNotes('222', 'old summary', []);
        fs.writeFileSync(path.join(tmpDir, 'slots', 'slot-222.bin'), 'slot');
        const auth = { Authorization: 'Bearer test-admin-token' };
        const goodAuth = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: auth });
        assert.equal(goodAuth.status, 200);
        const status = await goodAuth.json();
        assert.equal(status.status.model, 'fake-model');
        assert.equal(status.status.serverUrl, baseConfig.serverUrl);
        assert.equal(status.status.memoryChats, 1);
        assert.equal(status.status.lastPerformance.tokensPerSecond, 12.5);
        assert.equal(status.status.lastPerformance.promptMs, 17);
        assert.equal(status.status.lastPerformance.cachedTokens, 123);
        assert.equal(status.status.lastPerformance.promptTokens, 41);
        assert.ok(status.status.lastPerformance.firstTokenMs >= 10);
        assert.equal(status.status.performance.firstTokenP95Ms, status.status.lastPerformance.firstTokenMs);
        assert.equal(status.status.performance.samples, 1);
        assert.ok(status.status.system.totalBytes > 0);
        assert.equal(status.status.semantic.state, 'missing');
        assert.ok(status.status.lastPerformance.totalMs >= 100);

        const chats = await (await fetch(`http://127.0.0.1:${port}/api/chats`, { headers: auth })).json();
        assert.equal(chats.chats[0].jid, '222@s.whatsapp.net');
        assert.equal(chats.chats[0].archived, 2);
        assert.equal(chats.chats[0].lastMessage, 'echo:speed');

        const post = (endpoint, input) => fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
          method: 'POST', headers: auth, body: JSON.stringify(input),
        });
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/models`)).status, 401);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/memory/search`, { method: 'POST' })).status, 401);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/backups`, { method: 'POST' })).status, 401);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/backups`)).status, 401);
        const snapshot = await (await post('backups', {})).json();
        assert.equal(snapshot.files.length, 1);
        assert.equal(snapshot.keep, 7);
        assert.equal(snapshot.interval, 24);
        assert.equal((await post('memory/search', { query: 'speed', mode: 'semantic' })).status, 503);
        assert.equal((await post('memory/search', { mode: 'bad' })).status, 400);
        assert.equal((await post('memory/search', { query: 'speed' })).status, 200);
        const found = await (await post('memory/search', { query: 'speed' })).json();
        assert.equal(found.messages.length, 2);
        assert.equal(found.messages[0].content, 'echo:speed');
        assert.equal((await post('memory/search', { before: -1 })).status, 400);
        const discovery = await post('models/discover', { serverUrl: baseConfig.serverUrl });
        assert.deepEqual((await discovery.json()).aliases, ['fake-model', 'light-model']);
        assert.equal((await post('models/discover', { serverUrl: 'https://example.com' })).status, 400);
        const newProfile = { model: 'unavailable', name: 'Mini', serverUrl: baseConfig.serverUrl, cache: true };
        const added = await (await post('models/save', newProfile)).json();
        const id = added.profiles[1].id;
        assert.equal((await post('models/activate', { id })).status, 409);
        assert.equal((await post('models/activate', { id: 'unknown' })).status, 404);
        assert.equal((await post('models/save', { ...newProfile, id, model: 'light-model' })).status, 200);
        assert.equal((await post('models/check', { id })).status, 200);
        requests.length = saves.length = 0;
        const inflight = m.askLLM('222@s.whatsapp.net', 'User222', 'yavas', ['222'], false);
        assert.ok(await waitFor(() => requests.length === 1));
        const switched = await (await post('models/activate', { id })).json();
        await inflight;
        assert.equal(switched.active, id);
        assert.equal(requests[0].model, 'fake-model');
        assert.equal((await post('models/remove', { id })).status, 409);
        assert.equal(saves.length, 1);
        await m.askLLM('222@s.whatsapp.net', 'User222', 'new turn', ['222'], false);
        assert.equal(requests[1].model, 'light-model');
        assert.equal((await post('models/activate', { id: 'default' })).status, 200);
        assert.equal(saves.length, 2);
        assert.notEqual(saves[0], saves[1]);
        for (const name of saves) fs.writeFileSync(path.join(tmpDir, 'slots', name), 'slot');
        assert.equal((await post('models/reset', { id: 'default' })).status, 200);
        assert.ok(!fs.existsSync(path.join(tmpDir, 'slots', saves[0])));
        assert.ok(fs.existsSync(path.join(tmpDir, 'slots', saves[1])));
        assert.equal(m.store.chat('222@s.whatsapp.net').archived, 6);
        assert.equal((await post('models/remove', { id })).status, 200);
        const delChat = await fetch(`http://127.0.0.1:${port}/api/chats/${encodeURIComponent('222@s.whatsapp.net')}`, {
          method: 'DELETE',
          headers: auth,
        });
        assert.equal(delChat.status, 200);
        assert.equal((await delChat.json()).ok, true);
        assert.equal(m.store.chat('222@s.whatsapp.net'), undefined);
        assert.deepEqual(m.store.notes('222'), { summary: '', pending: [] });
        for (const file of ['slots/slot-222.bin', 'slots/' + saves[1]]) {
          assert.equal(fs.existsSync(path.join(tmpDir, file)), false, file);
        }
        assert.ok(
          fs
            .readFileSync(path.join(tmpDir, 'bot.log'), 'utf8')
            .includes('Sohbet hafizasi yonetim arayuzunden silindi: 222@s.whatsapp.net')
        );
        const chatsAfter = await (await fetch(`http://127.0.0.1:${port}/api/chats`, { headers: auth })).json();
        assert.equal(chatsAfter.chats.some((c) => c.jid === '222@s.whatsapp.net'), false);
      } finally {
        await admin.stop();
      }
      fs.writeFileSync(configFile, JSON.stringify(baseConfig));
      m = await importIndex(7);
    });

    await t.test('admin module endpoints, host check and config saving', async () => {
      const { startAdminServer } = await import(`${pathToFileURL(path.join(tmpDir, 'admin.js')).href}?v=admin`);
      const adminConfig = path.join(tmpDir, 'admin-config.json');
      const adminLog = path.join(tmpDir, 'admin.log');
      fs.writeFileSync(adminConfig, JSON.stringify({ ...baseConfig, adminToken: 'module-token' }, null, 2));
      fs.writeFileSync(adminLog, 'line1\nline2\nline3\n');
      const logs = [];
      const cleared = [];
      let restarts = 0;
      const admin = startAdminServer({
        port: 0,
        token: 'module-token',
        configPath: adminConfig,
        logFile: adminLog,
        getStatus: () => ({ model: 'fake-model' }),
        getChats: () => [{ jid: '222@s.whatsapp.net', recent: 2, archived: 4, lastRole: 'assistant', lastMessage: 'hi' }],
        clearChat: async (jid) => {
          cleared.push(jid);
        },
        restartBot: () => {
          restarts++;
        },
        onLog: (key) => logs.push(key),
      });
      try {
        const port = await admin.ready;
        const base = `http://127.0.0.1:${port}`;
        const auth = { Authorization: 'Bearer module-token' };

        const chats = await (await fetch(`${base}/api/chats`, { headers: auth })).json();
        assert.equal(chats.chats[0].jid, '222@s.whatsapp.net');
        const delNoAuth = await fetch(`${base}/api/chats/${encodeURIComponent('222@s.whatsapp.net')}`, {
          method: 'DELETE',
        });
        assert.equal(delNoAuth.status, 401);
        const delBadId = await fetch(`${base}/api/chats/bad%2Fid`, { method: 'DELETE', headers: auth });
        assert.equal(delBadId.status, 400);
        const delBadIdBody = await delBadId.json();
        assert.equal(delBadIdBody.error, 'Invalid chat ID.');
        assert.equal(delBadIdBody.code, 'invalidChatId');
        const delBadIdTr = await fetch(`${base}/api/chats/bad%2Fid`, {
          method: 'DELETE',
          headers: { ...auth, 'X-Admin-Lang': 'tr' },
        });
        assert.equal(delBadIdTr.status, 400);
        const delBadIdTrBody = await delBadIdTr.json();
        assert.equal(delBadIdTrBody.error, 'Geçersiz sohbet kimliği.');
        assert.equal(delBadIdTrBody.code, 'invalidChatId');
        const del = await fetch(`${base}/api/chats/${encodeURIComponent('222@s.whatsapp.net')}`, {
          method: 'DELETE',
          headers: auth,
        });
        assert.equal(del.status, 200);
        assert.deepEqual(await del.json(), { ok: true, jid: '222@s.whatsapp.net' });
        assert.deepEqual(cleared, ['222@s.whatsapp.net']);

        const restartNoAuth = await fetch(`${base}/api/restart`, { method: 'POST' });
        assert.equal(restartNoAuth.status, 401);
        const restartRes = await fetch(`${base}/api/restart`, { method: 'POST', headers: auth });
        assert.equal(restartRes.status, 200);
        assert.deepEqual(await restartRes.json(), { ok: true, restarting: true });
        for (let i = 0; i < 50 && restarts === 0; i++) await sleep(20);
        assert.equal(restarts, 1);
        const logData = await (await fetch(`${base}/api/logs?lines=2`, { headers: auth })).json();
        assert.deepEqual(logData.lines, ['line2', 'line3']);
        const longLine = 'İzmir🛠️'.repeat(3000);
        fs.writeFileSync(adminLog, 'eski\r\n'.repeat(8000) + longLine + '\r\nson');
        const tail = await (await fetch(`${base}/api/logs?lines=2`, { headers: auth })).json();
        assert.deepEqual(tail.lines, [longLine, 'son']);
        fs.writeFileSync(adminLog, '');
        const empty = await (await fetch(`${base}/api/logs`, { headers: auth })).json();
        assert.deepEqual(empty.lines, []);
        const cfgData = await (await fetch(`${base}/api/config`, { headers: auth })).json();
        assert.equal(cfgData.path, 'admin-config.json');
        assert.equal(cfgData.config.model, 'fake-model');

        const badJson = await fetch(`${base}/api/config`, { method: 'PUT', headers: auth, body: '{bad' });
        assert.equal(badJson.status, 400);
        const badJsonBody = await badJson.json();
        assert.equal(badJsonBody.error, 'Body is not valid JSON.');
        assert.equal(badJsonBody.code, 'bodyNotJson');
        const badJsonTr = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers: { ...auth, 'X-Admin-Lang': 'tr' },
          body: '{bad',
        });
        assert.equal(badJsonTr.status, 400);
        assert.deepEqual(await badJsonTr.json(), {
          ok: false,
          error: 'Gövde geçerli JSON değil.',
          code: 'bodyNotJson',
        });
        const noTokenCfg = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers: auth,
          body: JSON.stringify({ ...baseConfig, adminEnabled: true, adminToken: '' }),
        });
        assert.equal(noTokenCfg.status, 400);
        const noTokenCfgBody = await noTokenCfg.json();
        assert.equal(noTokenCfgBody.error, '"adminToken" is required when "adminEnabled" is true.');
        assert.equal(noTokenCfgBody.code, 'adminTokenRequired');
        const noTokenCfgTr = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers: { ...auth, 'Content-Type': 'application/json', 'Accept-Language': 'tr-TR,tr;q=0.9' },
          body: JSON.stringify({ ...baseConfig, adminEnabled: true, adminToken: '' }),
        });
        assert.equal(noTokenCfgTr.status, 400);
        assert.deepEqual(await noTokenCfgTr.json(), {
          ok: false,
          error: '"adminEnabled" true ise "adminToken" gerekli.',
          code: 'adminTokenRequired',
        });
        const badFieldTr = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers: { ...auth, 'Content-Type': 'application/json', 'X-Admin-Lang': 'tr' },
          body: JSON.stringify({ ...baseConfig, adminToken: 'module-token', adminEnabled: 'yes' }),
        });
        assert.equal(badFieldTr.status, 400);
        assert.deepEqual(await badFieldTr.json(), {
          ok: false,
          error: '"adminEnabled" true veya false olmalı.',
          code: 'keyMustBeBoolean',
          vars: { key: 'adminEnabled' },
        });
        const badPortTr = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers: { ...auth, 'Content-Type': 'application/json', 'X-Admin-Lang': 'tr' },
          body: JSON.stringify({ ...baseConfig, adminToken: 'module-token', adminPort: -1 }),
        });
        assert.equal(badPortTr.status, 400);
        assert.equal((await badPortTr.json()).error, '"adminPort" 0 ile 65535 arasında bir tam sayı olmalı.');

        const oldText = fs.readFileSync(adminConfig, 'utf8');
        const saved = await fetch(`${base}/api/config`, {
          method: 'PUT',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...baseConfig, adminToken: 'module-token', mergeDelayMs: 250 }),
        });
        assert.equal(saved.status, 200);
        assert.equal((await saved.json()).restartRequired, true);
        assert.equal(JSON.parse(fs.readFileSync(adminConfig, 'utf8')).mergeDelayMs, 250);
        assert.equal(fs.readFileSync(`${adminConfig}.bak`, 'utf8'), oldText);
        assert.ok(logs.includes('logs.adminConfigSaved'));

        const noAuthTr = await fetch(`${base}/api/status`, { headers: { 'X-Admin-Lang': 'tr' } });
        assert.equal(noAuthTr.status, 401);
        assert.deepEqual(await noAuthTr.json(), { ok: false, error: 'Yetkisiz.', code: 'unauthorized' });
        const notFoundTr = await fetch(`${base}/api/nope`, { headers: { ...auth, 'X-Admin-Lang': 'tr' } });
        assert.equal(notFoundTr.status, 404);
        assert.deepEqual(await notFoundTr.json(), { ok: false, error: 'Bulunamadı.', code: 'notFound' });

        const wrongHost = await new Promise((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, path: '/api/status', method: 'GET', headers: { Host: 'evil.example' } },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode));
            }
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(wrongHost, 403);
      } finally {
        await admin.stop();
      }
    });

    await t.test('doctor admin panel checks', async () => {
      const bot = await importIndex('doctor-profile');
      // doctor checks for node_modules/baileys; a dummy folder is enough (no imports).
      fs.mkdirSync(path.join(tmpDir, 'node_modules', 'baileys'), { recursive: true });
      try {
        const closedPort = await getFreePort();
        const writeDoctorConfig = (name, extra) => {
          fs.writeFileSync(path.join(tmpDir, name), JSON.stringify({ ...baseConfig, ...extra }));
          return name;
        };
        const runDoctor = async (configName) => {
          try {
            const { stdout, stderr } = await execFileAsync(process.execPath, ['doctor.js', '--config', configName], {
              cwd: tmpDir,
              timeout: 15000,
            });
            return { code: 0, output: stdout + stderr };
          } catch (e) {
            return { code: typeof e.code === 'number' ? e.code : 1, output: `${e.stdout || ''}${e.stderr || ''}` };
          }
        };

        const off = await runDoctor(writeDoctorConfig('doctor-off.json', {}));
        assert.equal(off.code, 0, off.output);
        assert.ok(off.output.includes('[OK]   Admin panel is off'), off.output);
        assert.ok(!off.output.includes('Admin panel is ON'), off.output);

        assert.match(off.output, /SQLite archive and FTS5/);
        const profiles = await bot.manageModel('save', {
          name: 'Doctor', serverUrl: baseConfig.serverUrl, model: 'light-model', cache: false,
        });
        await bot.manageModel('activate', { id: profiles.profiles[1].id });
        const selected = await runDoctor(writeDoctorConfig('doctor-model.json', {
          model: 'not-running', serverUrl: 'http://127.0.0.1:' + closedPort, modelPath: 'other.gguf',
        }));
        assert.equal(selected.code, 0, selected.output);
        assert.match(selected.output, /Active model profile: Doctor/);
        assert.match(selected.output, /Model alias "light-model" is served/);
        await bot.manageModel('activate', { id: 'default' });

        const noToken = await runDoctor(
          writeDoctorConfig('doctor-no-token.json', { adminEnabled: true, adminPort: closedPort, adminToken: '' })
        );
        assert.equal(noToken.code, 1, noToken.output);
        assert.ok(noToken.output.includes('[OK]   Admin panel is ON'), noToken.output);
        assert.ok(
          noToken.output.includes('[FAIL] config.json: "adminToken" is empty while adminEnabled is true'),
          noToken.output
        );

        const badPort = await runDoctor(
          writeDoctorConfig('doctor-bad-port.json', { adminEnabled: true, adminPort: 99999, adminToken: 'a'.repeat(32) })
        );
        assert.equal(badPort.code, 1, badPort.output);
        assert.ok(
          badPort.output.includes('[FAIL] config.json: "adminPort" must be an integer between 1 and 65535 (got 99999)'),
          badPort.output
        );
        assert.ok(!badPort.output.includes('Admin panel is not listening'), badPort.output);

        const notListening = await runDoctor(
          writeDoctorConfig('doctor-not-listening.json', { adminEnabled: true, adminPort: closedPort, adminToken: 'b'.repeat(32) })
        );
        assert.equal(notListening.code, 1, notListening.output);
        assert.ok(notListening.output.includes(`[OK]   adminPort: ${closedPort}`), notListening.output);
        assert.ok(
          notListening.output.includes(`[FAIL] Admin panel is not listening on http://127.0.0.1:${closedPort}`),
          notListening.output
        );
        assert.ok(notListening.output.includes('Start or restart the bot'), notListening.output);
        assert.ok(!notListening.output.includes('adminToken" is empty'), notListening.output);

        const listeningToken = 'c'.repeat(32);
        const { startAdminServer } = await import(`${pathToFileURL(path.join(tmpDir, 'admin.js')).href}?v=doctor`);
        const listeningAdmin = startAdminServer({
          port: 0,
          token: listeningToken,
          configPath: path.join(tmpDir, 'doctor-listening.json'),
          logFile: path.join(tmpDir, 'doctor-listening.log'),
          onLog: () => {},
        });
        try {
          const listeningPort = await listeningAdmin.ready;
          const listening = await runDoctor(
            writeDoctorConfig('doctor-listening.json', {
              adminEnabled: true,
              adminPort: listeningPort,
              adminToken: listeningToken,
            })
          );
          assert.equal(listening.code, 0, listening.output);
          assert.ok(listening.output.includes(`[OK]   adminPort: ${listeningPort}`), listening.output);
          assert.ok(
            listening.output.includes(`[OK]   Admin panel is listening on http://127.0.0.1:${listeningPort}`),
            listening.output
          );
          assert.ok(!listening.output.includes('[FAIL]'), listening.output);
        } finally {
          await listeningAdmin.stop();
        }
      } finally {
        fs.rmSync(path.join(tmpDir, 'node_modules'), { recursive: true, force: true });
      }
    });
  } finally {
    current?.store.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    process.chdir(repoRoot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
