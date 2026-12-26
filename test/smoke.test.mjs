// Basic smoke tests with a fake local LLM server. No model, GPU or WhatsApp account is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 2000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return true;
    await sleep(stepMs);
  }
  return check();
}

const requests = [];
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
    res.end(JSON.stringify({ data: [{ id: 'fake-model', aliases: ['fake-model'] }] }));
    return;
  }
  if (req.url.startsWith('/slots/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ n_saved: 1, n_restored: 0 }));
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
      requests.push({
        text,
        model: body.model,
        tools: (body.tools || []).map((tool) => tool.function.name),
      });
      active++;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => {
        active--;
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'echo:' + text } }],
            usage: { completion_tokens: 2 },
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
for (const file of ['index.js', 'web.js', 'package.json']) {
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
const importIndex = (v) => import(`${pathToFileURL(path.join(tmpDir, 'index.js')).href}?v=${v}`);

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
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    process.chdir(repoRoot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
