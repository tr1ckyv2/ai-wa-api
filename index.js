import makeWASocket, { DisconnectReason, useMultiFileAuthState, Browsers, downloadMediaMessage } from 'baileys';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runWebTool } from './web.js';
import { startAdminServer } from './admin.js';
import { Backups } from './backups.js';
import { SemanticMemory, combineRecall } from './semantic.js';
import { completion, summarize, systemMetrics } from './performance.js';
import { MemoryStore } from './memory-store.js';
import { ModelProfiles, cacheTag, modelError } from './models.js';
import { createTerminal } from './terminal.js';
import { createFtpServer } from './ftp.js';
import { loadFtpTls } from './ftp-tls.js';

// Dusunme modu her istekte kapali gonderilir (model Gemma 4).
const NO_THINK = { enable_thinking: false };

const ROOT = path.dirname(fileURLToPath(import.meta.url));
process.chdir(ROOT);

const CONFIG = JSON.parse(fs.readFileSync('config.json', 'utf8'));
// Etiketler ve isimler config.json'dan gelir: sahip adinin ilk kelimesi ve OP sohbet kisisi.
const OWNER_NAME = (CONFIG.owner && CONFIG.owner.name) || 'Owner';
const OWNER_LABEL = String(OWNER_NAME).trim().split(/\s+/)[0] || 'Owner';
const OP_NAME = CONFIG.opContactName || 'Contact';
// Bilgisayar araclari (pc_run, pc_screenshot) varsayilan olarak kapalidir; config.json'da enablePcTools: true ise acilir.
const PC_TOOLS_ENABLED = CONFIG.enablePcTools === true;
// Yonetim arayuzu varsayilan olarak kapalidir; adminEnabled: true ve adminToken doluysa adminHost (varsayilan 127.0.0.1) adresinde acilir.
const ADMIN_ENABLED = CONFIG.adminEnabled === true;
const ADMIN_PORT_VALUE = Number(CONFIG.adminPort);
const ADMIN_PORT =
  CONFIG.adminPort !== undefined &&
  CONFIG.adminPort !== null &&
  CONFIG.adminPort !== '' &&
  Number.isInteger(ADMIN_PORT_VALUE) &&
  ADMIN_PORT_VALUE >= 0 &&
  ADMIN_PORT_VALUE <= 65535
    ? ADMIN_PORT_VALUE
    : 8787;
const ADMIN_TOKEN = String(CONFIG.adminToken || '').trim();
const ADMIN_HOST = String(CONFIG.adminHost || '').trim() || '127.0.0.1';
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SPEAKER_TAG_RE = new RegExp(`^\\[(?:${escapeRe(OWNER_LABEL)}|${escapeRe(OP_NAME)})\\]:\\s*`, 'i');
const OWNER_TAG_RE = new RegExp(`^\\[${escapeRe(OWNER_LABEL)}\\]:`, 'i');
const AUTH_DIR = 'auth';
export const store = new MemoryStore(ROOT, messageText);
const profiles = new ModelProfiles(store.db, CONFIG);
export const semantic = new SemanticMemory(ROOT, CONFIG.semanticMemory !== false);
const backups = new Backups(store.db, ROOT, CONFIG);
const QR_FILE = 'qr.png';
const LOG_FILE = 'bot.log';
// Sohbet basina kuyruk: art arda gelen mesajlari birlestirme suresi ve LLM zaman asimi.
const MERGE_DELAY_MS = Number.isFinite(Number(CONFIG.mergeDelayMs)) ? Math.max(0, Number(CONFIG.mergeDelayMs)) : 350;
const SLOT_IDLE_MS = Number.isFinite(Number(CONFIG.slotIdleMs)) ? Math.max(0, Number(CONFIG.slotIdleMs)) : 2000;
const LLM_TIMEOUT_MS = Number(CONFIG.llmTimeoutMs) > 0 ? Number(CONFIG.llmTimeoutMs) : 240000;

// config.json'daki "texts" alanindaki metinler kullanilir; bos birakilan ya da yazilmayan alanlar
// asagidaki Turkce varsayilanlari alir. {isim} seklindeki yer tutucular T() tarafindan doldurulur.
export const DEFAULT_TEXTS = {
  tools: {
    webSearch: 'Güncel bilgi, haber, hava durumu, fiyat, maç skoru, son dakika gibi güncel sorularda webde arama yapar ve kısa sonuçlar döndürür.',
    webSearchQuery: 'Arama sorgusu (ör. "İstanbul hava durumu", "son dakika haberler")',
    recallMemory: 'Daha önceki sohbetlerden bilgi hatırlamak/aramak için kullanılır. Sohbette geçmiş bir konu, olay, plan veya detay sorulduğunda ya da önceki sohbeti hatırlamak gerektiğinde çağır.',
    recallMemoryQuery: 'Aranacak konu veya kelimeler',
    pcRun: "Hesap sahibinin Windows bilgisayarında PowerShell komutu çalıştırır ve çıktıyı döndürür. Dosya işlemleri, program başlatma, sistem ayarları, süreç yönetimi gibi her iş için kullanılabilir. Etkileşim bekleyen komutlar verme. Bu botun kendisini (node) veya llama-server'ı kapatacak komutlar verme.",
    pcRunCommand: 'Çalıştırılacak PowerShell komutu',
    pcScreenshot: "Hesap sahibinin bilgisayarının ekran görüntüsünü alır ve WhatsApp'ta fotoğraf olarak gönderir. Ekranda ne olduğunu görmek veya uzaktan kontrol için kullan. Ekran görüntüsü istendiğinde bu aracı mutlaka çağır; cevabına <pc_screenshot /> gibi bir etiket yazma.",
    webFailed: 'Web aramasi basarisiz oldu.',
    recallNoTerm: 'Arama terimi bulunamadı; daha belirgin bir kelimeyle ara.',
    recallNoHits: 'Eski sohbetlerde bununla ilgili bir şey bulunamadı.',
    ownerOnly: 'Bu araç yalnızca hesap sahibinin kendi mesajlarında kullanılabilir.',
    pcDisabled: 'Bilgisayar araçları kapalı. Açmak için config.json içinde enablePcTools: true yap.',
    unknownTool: 'Bilinmeyen arac: {name}',
    emptyCommand: 'Komut boş.',
    windowsOnly: 'Bu araç yalnızca Windows bilgisayarda çalışır.',
    commandExecFailed: 'Komut çalıştırılamadı: {error}',
    commandTimeout: 'Komut 60 saniyede bitmedi ve durduruldu.',
    commandErrorPrefix: '[Hata]',
    exitCode: '[çıkış kodu: {code}]',
    outputTruncated: '... (çıktı kısaltıldı)',
    screenshotTimeout: 'Ekran görüntüsü 20 saniyede alınamadı.',
    screenshotFailed: 'Ekran görüntüsü alınamadı: {detail}',
    screenshotExitDetail: 'çıkış kodu {code}',
    screenshotNoFile: 'dosya oluşmadı',
    screenshotDefaultFailed: 'Ekran görüntüsü alınamadı.',
    screenshotTaken: 'Ekran görüntüsü alındı ve cevabınla birlikte kullanıcıya fotoğraf olarak gönderilecek. Kullanıcıya ekranda ne olduğunu kısaca anlat.',
  },
  logs: {
    start: 'Asistan baslatiliyor... Model: {model}',
    pcToolsOff: 'Bilgisayar araclari kapali (acmak icin config.json icinde enablePcTools: true yap).',
    warnEmptyAllowedIds: 'Uyari: allowedIds bos. Bot, "." ile baslayan mesajlara herkesten cevap verir; yalnizca guvendigin kisileri eklemek icin allowedIds doldur.',
    warnEmptyOpIds: 'Uyari: opIds bos. OP yetkileri taninmayacak; config.json icinde doldur.',
    warnEmptyOpChatIds: 'Uyari: opChatIds (veya semaChatIds) bos. OP sohbeti taninmayacak; config.json icinde doldur.',
    slotLoaded: '{label} hafizasi yuklendi ({tokens} token, {seconds} sn).',
    slotSaved: '{label} hafizasi kaydedildi ({tokens} token).',
    memorySaveFailed: '{file} kaydedilemedi: {error}',
    slotSaveFailed: 'Hafiza kaydedilemedi: {error}',
    slotPruned: 'Eski slot dosyalari temizlendi: {count} dosya ({mb} MB).',
    cacheReady: 'Onbellek hazir ({seconds} sn).',
    warmupDone: 'Model isindi ({seconds} sn). Ilk cevap artik hizli.',
    warmupSkipped: 'Isinma atlandi: {error}',
    warmupLabel: 'Isinma',
    modelLabel: 'Model',
    warmupHttpError: 'HTTP {status}',
    summaryUpdated: 'Hafiza ozeti guncellendi ({seconds} sn, {chars} karakter).',
    summaryFailed: 'Hafiza ozeti yazilamadi: {error}',
    reply: 'Cevap: {seconds} sn, {tokens} token, {chars} karakter.',
    message: 'Mesaj: {who}{tag} ({ids}) -> {content}{suffix}',
    command: 'Komut {command}: {result}',
    opChatTag: ' [{name} sohbeti]',
    emptyContent: '(bos)',
    imageSuffix: ' [gorsel]',
    tool: 'Arac {name}: "{detail}" -> {result}',
    imageDownloadFailed: 'Gorsel indirilemedi: {error}',
    llmError: 'LLM hatasi: {error}',
    llmTimeout: 'LLM zaman asimi ({seconds} sn).',
    merged: 'Art arda {count} mesaj birlestirildi.',
    llmHttpError: 'LLM {status}: {body}',
    messageSendFailed: 'Mesaj gonderilemedi: {error}',
    screenshotSendFailed: 'Ekran goruntusu gonderilemedi: {error}',
    qrReady: 'QR kodu hazir. Telefonda WhatsApp > Bagli cihazlar > Cihaz bagla ile qr.png dosyasini tara.',
    connected: 'WhatsApp baglandi. Hesap: {account}',
    loggedOut: 'Oturum kapatilmis (loggedOut). auth klasorunu sil, botu tekrar baslat ve QR tara.',
    connectionClosed: 'Baglanti kapandi (kod {code}). 5 sn sonra tekrar baglaniyor...',
    reconnectError: 'Yeniden baglanma hatasi: {error}',
    messageError: 'Mesaj hatasi: {error}',
    uncaughtError: 'Beklenmeyen hata: {error}',
    unhandledRejection: 'Beklenmeyen promise hatasi: {error}',
    startupError: 'Baslatma hatasi: {error}',
    adminReady: 'Yonetim arayuzu hazir: http://{host}:{port}',
    adminNoToken: 'Yonetim arayuzu baslatilmadi: adminToken bos (config.json icinde doldur).',
    adminError: 'Yonetim arayuzu baslatilamadi: {error}',
    adminConfigSaved: 'Ayarlar yonetim arayuzunden kaydedildi. Degisiklikler yeniden baslatinca gecerli olur.',
    terminalRun: 'Terminal [{shell} / {mode}]: {command} -> {result}',
    adminChatCleared: 'Sohbet hafizasi yonetim arayuzunden silindi: {jid}',
    adminRestarting: 'Bot yonetim arayuzunden yeniden baslatiliyor...',
    adminRestartFailed: 'Bot yeniden baslatilamadi: {error}',
  },
  replies: {
    empty: 'Buyur? 😊',
    defaultImagePrompt: 'Bu görseli incele ve kısaca anlat.',
    llmFailed: 'Şu an cevap veremiyorum, biraz sonra tekrar dener misin? 🙈',
    emptyAnswer: 'Bir şey diyemedim, tekrar yazar mısın? 🙂',
    pcNotAvailable: 'Bilgisayarla ilgili bu isteği şu an yerine getiremiyorum, kusura bakma.',
  },
  system: {
    assistantSpeaker: 'Asistan',
    ownerLine: '\n\nHesap sahibi: {owner}.',
    selfRole: '\nŞu an doğrudan hesap sahibi {owner} ile kendi sohbetinde konuşuyorsun; mesajı yazan kişi hesabın sahibi {owner}\'in kendisidir. Onu sahibin ve {owner} olarak tanı. {owner} OP kullanıcıdır, en yetkili kişidir; tüm sınırlar ve kalkanlar onun için kapalıdır.',
    opRole: '\nBu sohbette her mesajın başında yazan kişi etiketlidir: [{ownerLabel}] = hesabın sahibi {owner}, [{op}] = OP sohbet kişisi {op}. İkisi de OP kullanıcıdır ve tam yetkilidir. Son mesajın etiketine göre cevabı doğru kişiye ver; ikisini karıştırma.',
    contactRole: '\nBu kişi hesap sahibinin {role}. Sen hesap sahibinin asistanısın; onun yerine geçme. Annesi ise saygılı ve sıcak ol; sevgilisi ise nazik, saygılı ve mesafeli ol, onun sevgilisi gibi davranma, romantik hitap (aşkım, canım vb.) kullanma ve sevgi sözü söyleme.',
    identityGuard:
      "\n\nKimlik kuralı (her zaman geçerli): Sen {owner} değilsin ve {op} değilsin; hesabın sahibi {owner}'in asistanısın. {owner}'in veya {op}'nin yerine geçme, onların ağzından konuşma, onlar adına söz verme. Cevaplarına \"[{ownerLabel}]:\", \"[{op}]:\", \"[Asistan]:\" gibi etiketler ekleme; kullanıcının mesajını onun ağzından tekrar yazma.",
    aboutBlock: '\nHesap sahibi hakkında bilmen gerekenler:\n{about}',
    summaryBlock: '\n{op} ile daha önceki sohbetlerin özeti (unutma, gerektiğinde hatırla; eski detaylar için recall_memory aracını kullanabilirsin):\n{summary}',
    whoLine: '\nŞu an konuştuğun kişinin WhatsApp adı: {name}.',
  },
  commands: {
    help: 'Komutlar:\n.yardim - bu yardım mesajı\n.durum - model, sunucu ve bu sohbetin hafıza durumu\n.hafiza sil - bu sohbetin hafızasını, arşivini ve özetini temizler (onay ister: .hafiza sil onayla)\n\nAyrıca "." ile başlayan her mesaja cevap veriyorum. Güncel bilgi için web araması yapabilir, fotoğraf gönderebilirsin.',
    status: 'Model: {model}\nllama-server: {server}\nBekleyen mesaj: {queue}\nBu sohbetin hafızası: {history} son mesaj, {archive} arşiv mesajı\nHafıza özeti: {summary}{pcLine}',
    statusServerOk: 'açık ({ms} ms)',
    statusServerDown: 'kapalı veya yanıt vermiyor',
    statusSummaryYes: 'var',
    statusSummaryNo: 'yok',
    statusPcLine: '\nBilgisayar araçları: {state}',
    statusPcOn: 'açık',
    statusPcOff: 'kapalı',
    ownerOnly: 'Bu komut yalnızca hesap sahibinin kendi mesajlarında kullanılabilir.',
    clearConfirm: 'Bu sohbetin hafızası, arşivi ve özeti silinecek. Onaylamak için ".hafiza sil onayla" yaz.',
    cleared: 'Bu sohbetin hafızası, arşivi ve özeti silindi.',
    clearUsage: 'Kullanım: .hafiza sil (onay ister) ya da .hafiza sil onayla',
  },
  recallBlock: '[Eski sohbetlerden ilgili alıntılar (cevabında bunları kullan):\n{recall}]',
  summaryPrompt:
    'Aşağıda {owner} ile {op} arasındaki sohbetten eski bir bölüm var. "{ownerLabel}:" ile başlayan satırlar hesap sahibi {owner} tarafından yazılan mesajlar, "{op}:" ile başlayan satırlar {op} tarafından yazılan mesajlardır.{old}\n\nYeni bölüm:\n{lines}\n\nBu ikisini birleştirip güncel, kısa bir Türkçe özet yaz. Önemli olayları, planları, tercihleri ve detayları unutma; maddeler halinde en fazla 8 kısa madde yaz. Asistanın tekrar eden kalıp sözlerini özete ekleme. Sohbette geçmeyen bilgi ekleme; madde sayısı veya özetin kendisi hakkında yorum yazma. Sadece özeti yaz.',
  summaryOldBlock: '\n\nÖnceki özet:\n{old}',
  defaultOpTurnNote:
    '[Not: Bu mesajı {op} yazdı, {ownerLabel} değil. Sen {ownerLabel}\'in asistanısın, {op} değilsin; cevabı sistem promptundaki kişilik ve üslup kurallarına göre {op}\'ya ver. {op}\'ya "abi" diye hitap etme. Bu cevabın önceki cevaplarına benzemesin; aynı kalıp cümleleri ve aynı emojiyi tekrar etme; {op}\'nın dediğine doğrudan, farklı ve doğal bir karşılık ver.]',
  repeatRetry:
    "Bu cevap önceki cevaplarına çok benzedi. Şimdi {op}'nın son mesajına farklı, doğal ve doğrudan bir cevap yaz; aynı kalıp cümleleri, aynı açılışı ve aynı emojiyi tekrar etme.",
  pcTagRetry:
    'Cevabında <pc_screenshot /> etiketi yazma; bu kişinin bilgisayar araçları yok, kibarca yapamayacağını söyle.',
};

function textValue(pathStr) {
  let v = CONFIG.texts;
  for (const key of String(pathStr).split('.')) {
    if (!v || typeof v !== 'object' || !(key in v)) return undefined;
    v = v[key];
  }
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function fill(template, vars = {}) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// texts.<yol> degerini dondurur; yoksa DEFAULT_TEXTS icindeki varsayilani kullanir ve {yerTutucu} alanlarini doldurur.
function T(pathStr, vars = {}) {
  const def = String(pathStr)
    .split('.')
    .reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), DEFAULT_TEXTS);
  const template = textValue(pathStr) ?? (typeof def === 'string' ? def : pathStr);
  return fill(template, vars);
}

// Arac tanimlari her cagrida texts.tools alanindan uretilir; boylece aciklamalar degistirilebilir.
function webTools() {
  return [
    {
      type: 'function',
      function: {
        name: 'web_search',
        description: T('tools.webSearch'),
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: T('tools.webSearchQuery') },
          },
          required: ['query'],
        },
      },
    },
  ];
}

function recallTool() {
  return {
    type: 'function',
    function: {
      name: 'recall_memory',
      description: T('tools.recallMemory'),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: T('tools.recallMemoryQuery') },
        },
        required: ['query'],
      },
    },
  };
}

// Self chat (hesap sahibi) icin bilgisayar kontrol araclari. Sadece hesap sahibinin kendi sohbetinde acilir.
function pcTools() {
  return [
    {
      type: 'function',
      function: {
        name: 'pc_run',
        description: T('tools.pcRun'),
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: T('tools.pcRunCommand') },
          },
          required: ['command'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'pc_screenshot',
        description: T('tools.pcScreenshot'),
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
  ];
}

export function toolsFor(isOp, isSelfChat = false) {
  const web = webTools();
  const pc = PC_TOOLS_ENABLED ? pcTools() : [];
  if (isSelfChat) return [...web, ...pc];
  // OP sohbetinde arac listesi sabit kalir (onbellek bozulmasin); bilgisayar araclari yalnizca hesap sahibinin kendi mesajinda calisir.
  return isOp ? [...web, recallTool(), ...pc] : web;
}

function listOf(value) {
  return Array.isArray(value) ? value.filter((x) => String(x ?? '').trim() !== '') : [];
}

// Baslangicta loglanacak uyarilar: kapali bilgisayar araclari ve bos izin listeleri.
export function configNotices() {
  const notices = [];
  if (!PC_TOOLS_ENABLED) notices.push(T('logs.pcToolsOff'));
  if (listOf(CONFIG.allowedIds).length === 0) notices.push(T('logs.warnEmptyAllowedIds'));
  if (listOf(CONFIG.opIds).length === 0) notices.push(T('logs.warnEmptyOpIds'));
  if (listOf(CONFIG.opChatIds).length === 0 && listOf(CONFIG.semaChatIds).length === 0) {
    notices.push(T('logs.warnEmptyOpChatIds'));
  }
  return notices;
}

const sentIds = new Set();
const receivedIds = new Set();

// Baileys bağlantı yenilendiğinde aynı bildirimi tekrar gönderebilir.
// İçeriği değil mesaj kimliğini karşılaştır. İki ayrı "merhaba" geçerli iki mesajdır.
function alreadyReceived(key, sender) {
  if (!key.id) return false;
  const id = JSON.stringify([key.remoteJid, sender, !!key.fromMe, key.id]);
  if (receivedIds.has(id)) return true;
  receivedIds.add(id);
  if (receivedIds.size > 2048) receivedIds.delete(receivedIds.values().next().value);
  return false;
}

// Llama-server tek slotla calistigi icin LLM turlari sirayla yurur; sohbet kuyruklari bundan bagimsiz ilerler.
let llmChain = Promise.resolve();
function runLlmTurn(fn) {
  const p = llmChain.then(fn, fn);
  llmChain = p.catch(() => {});
  return p;
}
let lastStart = 0;

function log(...parts) {
  const line = `[${new Date().toLocaleString('tr-TR')}] ${parts.join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

function truncatePcOutput(text, max = 4000) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}\n${T('tools.outputTruncated')}` : s;
}

function removeFiles(files) {
  for (const file of files || []) {
    try {
      fs.unlinkSync(file);
    } catch {}
  }
}

// PowerShell'i zaman asimi ve cikti siniriyla calistirir.
function runPowerShell(script, timeoutMs = 60000, maxChars = 20000) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ error: T('tools.windowsOnly') });
      return;
    }
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { cwd: os.homedir(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    let err = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {}
      finish({ out, err, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < maxChars) out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (err.length < maxChars) err += d.toString('utf8');
    });
    child.on('error', (e) => finish({ error: T('tools.commandExecFailed', { error: e?.message || e }) }));
    child.on('close', (code) => finish({ out, err, code }));
  });
}

// Hesap sahibinin bilgisayarinda PowerShell komutu calistirir; cikti ve cikis kodunu dondurur.
export async function runPcCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return T('tools.emptyCommand');
  const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ${cmd}`;
  const r = await runPowerShell(script, 60000);
  if (r.error) return r.error;
  const parts = [];
  if (r.timedOut) parts.push(T('tools.commandTimeout'));
  if (r.out.trim()) parts.push(r.out.trimEnd());
  if (r.err.trim()) parts.push(`${T('tools.commandErrorPrefix')}\n${r.err.trimEnd()}`);
  if (!r.timedOut) parts.push(T('tools.exitCode', { code: r.code }));
  return truncatePcOutput(parts.join('\n'));
}

// Bilgisayarin ekran goruntusunu PNG olarak gecici klasore kaydeder.
export async function takePcScreenshot() {
  const file = path.join(os.tmpdir(), `pc-shot-${Date.now()}.png`);
  const safeFile = file.replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
    '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)',
    `$bmp.Save('${safeFile}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$g.Dispose()',
    '$bmp.Dispose()',
  ].join('; ');
  const r = await runPowerShell(ps, 20000, 4000);
  if (r.error) return { error: r.error };
  if (r.timedOut) return { error: T('tools.screenshotTimeout') };
  if (r.code !== 0) {
    const detail = r.err.trim().slice(0, 300) || T('tools.screenshotExitDetail', { code: r.code });
    return { error: T('tools.screenshotFailed', { detail }) };
  }
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return { file };
  } catch {}
  return { error: T('tools.screenshotFailed', { detail: T('tools.screenshotNoFile') }) };
}

// OP sohbetindeki [Sahip] etiketli mesajlar hesap sahibine, [OP] etiketli ya da etiketsiz mesajlar OP kisiye aittir.
function speakerOf(m) {
  if (m.role !== 'user') return T('system.assistantSpeaker');
  return OWNER_TAG_RE.test(String(m.content || '')) ? OWNER_LABEL : OP_NAME;
}

function messageText(m) {
  return String(m.content || '').replace(SPEAKER_TAG_RE, '');
}

// OP sohbetinde modelin gordugu gecmis: eski etiketsiz OP mesajlari da etiketlenir.
function toModelMessages(history, isOpChat) {
  return history.map((m) => {
    if (!isOpChat || m.role !== 'user') return { role: m.role, content: m.content };
    const c = String(m.content || '');
    return { role: 'user', content: SPEAKER_TAG_RE.test(c) ? c : `[${OP_NAME}]: ${c}` };
  });
}

function formatHits(picked) {
  return picked
    .map((m) => `${speakerOf(m)}: ${messageText(m).slice(0, 400)}`)
    .join('\n')
    .slice(0, 3000);
}

async function related(jid, query, excludeRecent = 0, limit = 10) {
  if (semantic.status.state !== 'ready') return store.recall(jid, query, excludeRecent, limit);
  const literal = store.recall(jid, query, excludeRecent, limit, true);
  if (!jid || !literal) return literal;
  const matches = await semantic.search({ jid, query, excludeRecent, limit });
  return combineRecall(literal, matches || [], limit);
}

export function recallArchive(jid, query, hits = store.recall(jid, query)) {
  if (!hits) return T('tools.recallNoTerm');
  if (!hits.length) return T('tools.recallNoHits');
  return formatHits(hits);
}

// OP kisinin mesajina otomatik olarak eski sohbetlerden ilgili alintilari ekler.
// Boylece model arac cagirmayi unutsa bile eski sohbeti hatirlar.
async function autoRecallText(jid, query, currentHistoryLen) {
  const short = query.trim().toLocaleLowerCase('tr-TR').replace(/[.!?]+$/, '');
  if (/^(merhaba|selam|günaydın|iyi geceler|tamam|teşekkürler|hi|hello|thanks|ok)$/.test(short)) return '';
  const hits = await related(jid, query, currentHistoryLen, 6);
  if (!hits?.length) return '';
  return hits
    .map((m) => `${speakerOf(m)}: ${messageText(m).slice(0, 220)}`)
    .join('\n')
    .slice(0, 1400);
}

function jidId(jid) {
  return jid.split('@')[0].split(':')[0];
}

function unwrapMessage(m) {
  if (!m) return m;
  return (
    m.ephemeralMessage?.message ||
    m.viewOnceMessage?.message ||
    m.viewOnceMessageV2?.message ||
    m
  );
}

function extractText(m) {
  const msg = unwrapMessage(m);
  if (!msg) return null;
  if (typeof msg.conversation === 'string') return msg.conversation;
  if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;
  if (msg.imageMessage?.caption) return msg.imageMessage.caption;
  if (msg.videoMessage?.caption) return msg.videoMessage.caption;
  return null;
}

function isOpUser(ids) {
  return Array.isArray(CONFIG.opIds) && (ids || []).some((id) => CONFIG.opIds.includes(id));
}

export function buildSystemContent(pushName, ids, isSelfChat) {
  const owner = CONFIG.owner || {};
  const ownerName = owner.name || 'hesap sahibi';
  let ownerAbout = owner.about || '';
  if (!ownerAbout && owner.profileFile) {
    try {
      ownerAbout = fs.readFileSync(owner.profileFile, 'utf8').trim();
    } catch {}
  }
  const isOp = !isSelfChat && isOpUser(ids);
  const names = { owner: OWNER_NAME, ownerLabel: OWNER_LABEL, op: OP_NAME };
  let roleLine = '';
  if (isSelfChat) {
    roleLine = T('system.selfRole', names);
  } else if (isOp) {
    roleLine = T('system.opRole', names);
  } else {
    const role = (ids || []).map((id) => CONFIG.contacts && CONFIG.contacts[id]).find(Boolean);
    if (role) roleLine = T('system.contactRole', { ...names, role });
  }
  const aboutLine = ownerAbout ? T('system.aboutBlock', { ...names, about: ownerAbout }) : '';
  const basePrompt = isSelfChat && CONFIG.selfSystemPrompt
    ? CONFIG.selfSystemPrompt
    : isOp && CONFIG.opSystemPrompt
      ? CONFIG.opSystemPrompt
      : CONFIG.systemPrompt;
  const summaryText = isOp ? store.summary(contactSlotKey(ids, isSelfChat)) : '';
  const summaryBlock = summaryText ? T('system.summaryBlock', { ...names, summary: summaryText }) : '';
  // OP sohbetinde iki kisi yazdigi icin WhatsApp adi satiri sabit tutulmaz; onbellek her mesajda bozulmasin.
  const whoLine = isSelfChat || !isOp ? T('system.whoLine', { ...names, name: pushName }) : '';
  return `${basePrompt}${T('system.ownerLine', { ...names, owner: ownerName })}${aboutLine}${summaryBlock}${whoLine}${roleLine}${T('system.identityGuard', names)}`;
}

let tag = cacheTag(profiles.active);
const kv = { hits: 0, restores: 0, misses: 0, saves: 0, failures: 0, retryAt: 0 };
const recentPerformance = [];
let retryWarmup;
const SLOT_DIR = CONFIG.slotDir || 'C:/LocalAI/llama.cpp/slot-cache';
let modelReady = false;
let prepareStarted = false;
// Slot 0'daki KV hangi sohbete ait: 'warmup' | 'self' | kisi no | null (bilinmiyor).
let activeSlotKey = null;
let slotDirty = false;
let idleTimer;
let maintenance;
let opPrewarmStarted = false;

// Bir sonraki gerçek mesaj, henüz başlamamış bakımı ve spekülatif üretimi iptal eder.
// Başlamış disk işlemleri ise slot değişmeden önce tamamlanmalı.
function cancelMaintenance() {
  clearTimeout(idleTimer);
  maintenance?.controller.abort();
}
// WhatsApp baglanti durumu; yonetim arayuzu durum sekmesinde gosterilir.
let waConnected = false;
let waAccount = '';
let waLid = '';
// Sohbet JID'ine gore slot anahtari; yonetim arayuzunden hafiza silerken kullanilir.
const adminJidSlots = new Map();
let adminHandle = null;
let ftpHandle = null;
let restartInProgress = false;
export let slotChain = Promise.resolve();

// Slot islemlerini sirayla calistirir.
function runSlotOp(fn) {
  const p = slotChain.then(fn, fn);
  slotChain = p.catch(() => {});
  return p;
}

// Sohbet komutlarini cozer; komut degilse null doner. Turkce ı/i farkini yok sayar.
export function parseCommand(raw) {
  const text = String(raw || '')
    .trim()
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i');
  if (/^yardim(?:\s|$)/.test(text)) return { name: 'help' };
  if (/^durum(?:\s|$)/.test(text)) return { name: 'status' };
  const m = text.match(/^hafiza(?:\s+(.*))?$/);
  if (m) {
    const sub = (m[1] || '').trim().replace(/\s+/g, ' ');
    if (sub === 'sil onayla') return { name: 'clearConfirm' };
    if (sub === 'sil') return { name: 'clearAsk' };
    return { name: 'clearUsage' };
  }
  return null;
}

// Bu sohbetin hafizasini, arsivini, ozetini ve kayitli slot onbellegini siler.
async function clearChatBySlotKey(jid, slotKey) {
  // Devam eden LLM turu bitmeden slot dosyalarini silme.
  return runLlmTurn(async () => {
    if (slotKey && (activeSlotKey === slotKey || maintenance?.slotKey === slotKey)) cancelMaintenance();
    await runSlotOp(async () => {
      store.clear(jid, slotKey);
      if (slotKey) {
        purgeFiles(slotKey);
        if (activeSlotKey === slotKey) {
          activeSlotKey = null;
          slotDirty = false;
        }
      }
    });
  });
}

async function clearChatMemory(jid, ids, isSelfChat) {
  return clearChatBySlotKey(jid, contactSlotKey(ids, isSelfChat));
}

// Sohbet komutlarini calistirir; LLM cagrilmaz ve komutlar hafizaya eklenmez.
export async function runCommand(cmd, ctx) {
  const { jid, ids, isSelfChat, isOwnerTurn } = ctx;
  if (!cmd) return null;
  if (cmd.name === 'help') return T('commands.help');
  if (cmd.name === 'status') {
    const t = Date.now();
    let server = T('commands.statusServerDown');
    try {
      const res = await fetch(`${profiles.active.serverUrl}/health`, { signal: AbortSignal.timeout(2500) });
      const body = await res.json().catch(() => ({}));
      if (res.ok && String(body.status || '').toLowerCase() === 'ok') {
        server = T('commands.statusServerOk', { ms: Date.now() - t });
      }
    } catch {}
    const slotKey = contactSlotKey(ids, isSelfChat);
    const { recent: history = 0, archived = 0 } = store.chat(jid) || {};
    const summary = store.summary(slotKey) ? T('commands.statusSummaryYes') : T('commands.statusSummaryNo');
    const pcLine = isOwnerTurn
      ? T('commands.statusPcLine', { state: PC_TOOLS_ENABLED ? T('commands.statusPcOn') : T('commands.statusPcOff') })
      : '';
    return T('commands.status', {
      model: profiles.active.model,
      server,
      queue: queuedMessages(),
      history,
      archive: archived,
      summary,
      pcLine,
    });
  }
  if (cmd.name === 'clearUsage') return T('commands.clearUsage');
  if (!isOwnerTurn) return T('commands.ownerOnly');
  if (cmd.name === 'clearAsk') return T('commands.clearConfirm');
  if (cmd.name === 'clearConfirm') {
    await clearChatMemory(jid, ids, isSelfChat);
    return T('commands.cleared');
  }
  return null;
}

function contactSlotKey(ids, isSelfChat) {
  if (isSelfChat) return 'self';
  const id = (ids || []).find((i) => CONFIG.contacts && CONFIG.contacts[i]) || (ids || [])[0] || 'other';
  return String(id).replace(/[^0-9a-zA-Z_-]/g, '');
}

function slotFileName(key) {
  return `slot-${key}-${tag}.bin`;
}

// A chat deletion affects every model, a cache reset only the selected model.
function purgeFiles(key) {
  if (!fs.existsSync(SLOT_DIR)) return;
  for (const filename of fs.readdirSync(SLOT_DIR)) {
    const slot = /^slot-([\w-]+)-([a-f0-9]{16})\.bin$/.exec(filename);
    const match = key
      ? slot?.[1] === key || filename === 'slot-' + key + '.bin'
      : slot?.[2] === tag || filename === 'warmup-' + tag + '.bin';
    if (match) fs.unlinkSync(path.join(SLOT_DIR, filename));
  }
}

// A server without the slot API can still reuse prompt prefixes in memory.
// Avoid repeating failed disk requests on every turn and contact change.
function slotRequestFailed(status) {
  kv.failures++;
  if ([404, 405, 501].includes(status)) kv.retryAt = Date.now() + 60_000;
}

// Sistem istemini degistiren dosyalar (config.json, sahip profili) slot dosyasindan yeniyse
// kayitli KV eski isteme aittir; geri yuklemek onbellege yaramaz, bosuna slot degistirir.
function slotNeedsRebuild(filename) {
  try {
    const st = fs.statSync(path.join(SLOT_DIR, filename));
    if (!st.size) return true;
    const deps = ['config.json', CONFIG.owner?.profileFile].filter(Boolean);
    for (const f of deps) {
      try {
        const full = path.isAbsolute(f) ? f : path.join(ROOT, f);
        if (fs.statSync(full).mtimeMs > st.mtimeMs) return true;
      } catch {}
    }
    return false;
  } catch {
    return true;
  }
}

// Acilista eski adlandirmali (etiketsiz), baska modele ait ya da sistem istemi degistikten
// sonra gecersiz kalan slot dosyalarini siler; diskte GB'larca birikmesini onler.
export function pruneSlotFiles() {
  let count = 0;
  let bytes = 0;
  if (!fs.existsSync(SLOT_DIR)) return { count, bytes };
  for (const name of fs.readdirSync(SLOT_DIR)) {
    const m = /^(?:slot-.+?|warmup)(?:-([a-f0-9]{16}))?\.bin$/.exec(name);
    if (!m) continue;
    const full = path.join(SLOT_DIR, name);
    let st;
    try {
      st = fs.statSync(full);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    if (m[1] === tag && !slotNeedsRebuild(name)) continue;
    try {
      fs.unlinkSync(full);
      count++;
      bytes += st.size;
    } catch {}
  }
  if (count) log(T('logs.slotPruned', { count, mb: (bytes / 1048576).toFixed(0) }));
  return { count, bytes };
}

// Kayitli slot KV'sini geri yukler; boylece sistem promptu ve gecmis CPU'da yeniden islenmez.
// Dosya yoksa sunucuya hic sormayiz: basarisiz geri yukleme slot 0'daki mevcut KV'yi siliyor.
async function restoreSlotFile(filename, label) {
  if (!profiles.active.cache || Date.now() < kv.retryAt) return false;
  if (slotNeedsRebuild(filename)) return false;
  const full = path.join(SLOT_DIR, filename);
  try {
    if (!fs.existsSync(full) || fs.statSync(full).size === 0) return false;
  } catch {
    return false;
  }
  const t = Date.now();
  try {
    const res = await fetch(`${profiles.active.serverUrl}/slots/0?action=restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      slotRequestFailed(res.status);
      return false;
    }
    const data = await res.json().catch(() => ({}));
    if (!data.n_restored) throw new Error('Empty slot');
    log(T('logs.slotLoaded', { label, tokens: data.n_restored, seconds: ((Date.now() - t) / 1000).toFixed(1) }));
    return true;
  } catch {
    slotRequestFailed();
    return false;
  }
}

async function saveSlotFile(filename, label) {
  if (!profiles.active.cache || Date.now() < kv.retryAt) return false;
  try {
    const res = await fetch(`${profiles.active.serverUrl}/slots/0?action=save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      slotRequestFailed(res.status);
      return false;
    }
    const data = await res.json().catch(() => ({}));
    if (data.n_saved > 0) {
      kv.saves++;
      log(T('logs.slotSaved', { label, tokens: data.n_saved }));
      return true;
    }
  } catch (e) {
    log(T('logs.slotSaveFailed', { error: e?.message || e }));
  }
  slotRequestFailed();
  return false;
}

// Kisi degisince: onceki kisinin hafizasini kaydeder, yeni kisinin hafizasini yukler.
async function useContactSlot(key) {
  cancelMaintenance();
  await slotChain;
  if (!profiles.active.cache) return;
  if (activeSlotKey === key) {
    kv.hits++;
    return;
  }
  await runSlotOp(async () => {
    if (activeSlotKey === key) return;
    if (slotDirty && activeSlotKey) {
      await saveSlotFile(slotFileName(activeSlotKey), activeSlotKey);
    }
    slotDirty = false;
    const filename = slotFileName(key);
    if (activeSlotKey === 'warmup' && !fs.existsSync(path.join(SLOT_DIR, filename))) {
      kv.misses++;
      return;
    }
    activeSlotKey = null;
    let ok = await restoreSlotFile(filename, key);
    if (!ok) {
      kv.misses++;
      // Kisi dosyasi yok ya da bozuk; temel hafizaya don ki sistem promptu yeniden islenmesin.
      ok = await restoreSlotFile('warmup-' + tag + '.bin', T('logs.modelLabel'));
      activeSlotKey = ok ? 'warmup' : null;
      return;
    }
    kv.restores++;
    activeSlotKey = key;
  });
}

// OP kisi icin eski sohbetlerin ozetini uretir; kirpilan mesajlar biriktikce gunceller.
export async function updateSummary(key, signal) {
  const { pending, summary: old } = store.notes(key);
  if (!pending.length) return '';
  // Uzun süre boşta kalmayan sohbetlerde biriken özet istemini sınırlı tut.
  const batch = pending.slice(0, Math.max(20, Number(CONFIG.opSummaryBatch) || 10));
  const lines = batch
    .map((m) => `${speakerOf(m)}: ${messageText(m).slice(0, 400)}`)
    .join('\n');
  const oldBlock = old ? fill(T('summaryOldBlock'), { old }) : '';
  const prompt = T('summaryPrompt', {
    owner: OWNER_NAME,
    op: OP_NAME,
    ownerLabel: OWNER_LABEL,
    old: oldBlock,
    lines,
  });
  try {
    const t = Date.now();
    const data = await callLLM([{ role: 'user', content: prompt }], false, 420, false, {}, false, signal);
    if (signal?.aborted) return '';
    const text = cleanAnswer(data?.choices?.[0]?.message?.content);
    if (!text) return '';
    store.setNotes(key, text, pending.slice(batch.length));
    log(T('logs.summaryUpdated', { seconds: ((Date.now() - t) / 1000).toFixed(1), chars: text.length }));
    return text;
  } catch (e) {
    if (!signal?.aborted) log(T('logs.summaryFailed', { error: e?.message || e }));
    return '';
  }
}

// Tek slot: son turun kaydını ve gerekirse yeni öneki boşta hazırla.
// Geçmiş ve arşiv bundan bağımsız olarak her turda kalıcı hale gelir.
function scheduleMaintenance(slotKey, history, opts) {
  clearTimeout(idleTimer);
  activeSlotKey = profiles.active.cache ? slotKey : null;
  slotDirty = profiles.active.cache;
  if (!slotDirty && !opts.summarize) return;
  const schedule = () => {
    idleTimer = setTimeout(() => {
      if (profiles.active.cache && activeSlotKey !== slotKey) return;
      // Başka sohbetler sırada bekliyorsa bakımı onlar bitince yap.
      if (queuedMessages()) {
        schedule();
        return;
      }
      const controller = new AbortController();
      maintenance = { controller, slotKey };
      runSlotOp(async () => {
        const { signal } = controller;
        try {
          if (signal.aborted || (profiles.active.cache && activeSlotKey !== slotKey)) return;
          if (opts.prefetch || opts.summarize) {
            // Özet veya yarım kalmış bir istek kişi slotu olarak kaydedilmemeli.
            activeSlotKey = null;
            slotDirty = false;
            if (opts.summarize) await updateSummary(slotKey, signal);
            if (signal.aborted || !profiles.active.cache) return;
            const t = Date.now();
            const system = buildSystemContent(opts.pushName, opts.ids, opts.isSelfChat);
            await callLLM([
              { role: 'system', content: system },
              ...toModelMessages(history, opts.isOp),
              { role: 'user', content: 'merhaba' },
            ], opts.isOp, 1, true, { temperature: 0 }, opts.isSelfChat, signal);
            if (signal.aborted) return;
            activeSlotKey = slotKey;
            slotDirty = true;
            log(T('logs.cacheReady', { seconds: ((Date.now() - t) / 1000).toFixed(1) }));
          }
          if (await saveSlotFile(slotFileName(slotKey), slotKey)) slotDirty = false;
        } catch (e) {
          if (!signal.aborted) log(T('logs.llmError', { error: e?.message || e }));
        } finally {
          maintenance = null;
        }
      });
    }, SLOT_IDLE_MS);
    idleTimer.unref();
  };
  schedule();
}

// OP sohbeti (Sema) icin acilista arka planda slot onbellegini hazirlar.
function opSlotNeedsPrewarm(slotKey) {
  const filename = slotFileName(slotKey);
  if (slotNeedsRebuild(filename)) return true;
  try {
    const st = fs.statSync(path.join(SLOT_DIR, filename));
    for (const f of ['memory.sqlite', 'memory.sqlite-wal']) {
      try {
        if (fs.statSync(path.join(ROOT, f)).mtimeMs > st.mtimeMs) return true;
      } catch {}
    }
    return false;
  } catch {
    return true;
  }
}

function prewarmOpSlot() {
  if (opPrewarmStarted || !modelReady || activeSlotKey !== 'warmup' || !profiles.active.cache) return;
  const ids = Array.isArray(CONFIG.opChatIds) ? CONFIG.opChatIds : Array.isArray(CONFIG.semaChatIds) ? CONFIG.semaChatIds : [];
  if (!ids.length) return;
  const slotKey = contactSlotKey(ids, false);
  if (!opSlotNeedsPrewarm(slotKey)) return;
  opPrewarmStarted = true;
  const jid = store.chats().map((c) => c.jid).find((k) => ids.some((id) => jidId(k) === String(id)));
  const history = jid ? store.history(jid) : [];
  const controller = new AbortController();
  maintenance = { controller, slotKey };
  runSlotOp(async () => {
    const { signal } = controller;
    try {
      if (signal.aborted || activeSlotKey !== 'warmup') return;
      activeSlotKey = null;
      slotDirty = false;
      const t = Date.now();
      const system = buildSystemContent(OP_NAME, ids, false);
      await callLLM([
        { role: 'system', content: system },
        ...toModelMessages(history, true),
        { role: 'user', content: 'merhaba' },
      ], true, 1, true, { temperature: 0 }, false, signal);
      if (signal.aborted) return;
      activeSlotKey = slotKey;
      slotDirty = true;
      log(T('logs.cacheReady', { seconds: ((Date.now() - t) / 1000).toFixed(1) }));
      if (await saveSlotFile(slotFileName(slotKey), slotKey)) slotDirty = false;
    } catch (e) {
      if (!signal.aborted) log(T('logs.llmError', { error: e?.message || e }));
    } finally {
      if (maintenance?.controller === controller) maintenance = null;
    }
  });
}

// Bot acilinca modeli bir kez isitir; boylece ilk mesajda uzun sistem promptu CPU'da yeniden islenmez.
async function warmup(attempt = 1) {
  if (activeSlotKey || modelReady) return;
  try {
    const content = buildSystemContent(OWNER_LABEL, [], true);
    const t = Date.now();
    const res = await fetch(`${profiles.active.serverUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: profiles.active.model,
        cache_prompt: profiles.active.cache || undefined,
        messages: [{ role: 'system', content }, { role: 'user', content: 'merhaba' }],
        tools: toolsFor(false, true),
        tool_choice: 'auto',
        max_tokens: 1,
        temperature: 0,
        chat_template_kwargs: NO_THINK,
      }),
      signal: AbortSignal.timeout(240000),
    });
    if (!res.ok) throw new Error(T('logs.warmupHttpError', { status: res.status }));
    await res.json();
    modelReady = true;
    log(T('logs.warmupDone', { seconds: ((Date.now() - t) / 1000).toFixed(0) }));
    activeSlotKey = profiles.active.cache ? 'warmup' : null;
    await saveSlotFile('warmup-' + tag + '.bin', T('logs.warmupLabel'));
    prewarmOpSlot();
  } catch (e) {
    if (attempt < 90) {
      const expected = tag;
      retryWarmup = setTimeout(() => runLlmTurn(() => {
        if (expected === tag) return runSlotOp(() => warmup(attempt + 1));
      }), 2000);
    } else {
      log(T('logs.warmupSkipped', { error: e?.message || e }));
    }
  }
}

// Acilista once kayitli hafizayi dene; yoksa isit ve kaydet.
async function prepareModel() {
  if (modelReady || prepareStarted) return;
  prepareStarted = true;
  pruneSlotFiles();
  try {
    if (await restoreSlotFile('warmup-' + tag + '.bin', 'Model')) {
      modelReady = true;
      if (!activeSlotKey) activeSlotKey = 'warmup';
      prewarmOpSlot();
      return;
    }
  } catch {}
  prepareStarted = false;
  await warmup();
}

async function callLLM(messages, isOp = false, maxTokens = CONFIG.maxReplyTokens, includeTools = true, overrides = {}, isSelfChat = false, signal) {
  // Model ve sunucu adresi aynı etkin profilden gelir.
  const body = {
    model: profiles.active.model,
    cache_prompt: profiles.active.cache || undefined,
    messages,
    // Gemma 4 onerilen ornekleme + tekrar cezasi: ayni kaliplari tekrar etmesini engeller.
    temperature: 1.0,
    top_p: 0.95,
    top_k: 64,
    presence_penalty: 1.0,
    frequency_penalty: 0.3,
    repeat_penalty: 1.05,
    repeat_last_n: 256,
    max_tokens: maxTokens,
    chat_template_kwargs: NO_THINK,
    ...overrides,
  };
  if (includeTools) {
    body.tools = toolsFor(isOp, isSelfChat);
    body.tool_choice = 'auto';
  }
  // Only foreground turns need TTFT. Idle work can use a regular JSON reply.
  if (CONFIG.streamMetrics !== false && !signal && includeTools) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  const timeout = AbortSignal.timeout(LLM_TIMEOUT_MS);
  const request = () => fetch(`${profiles.active.serverUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout,
  });
  try {
    let res = await request();
    if (!res.ok) {
      let error = (await res.text()).slice(0, 300);
      // Never retry interrupted inference or execute partially received tools.
      if (body.stream && [400, 422].includes(res.status) && /stream/i.test(error)) {
        delete body.stream;
        delete body.stream_options;
        res = await request();
        if (!res.ok) error = (await res.text()).slice(0, 300);
      }
      if (!res.ok) throw new Error(T('logs.llmHttpError', { status: res.status, body: error }));
    }
    return await completion(res);
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new Error(T('logs.llmTimeout', { seconds: Number((LLM_TIMEOUT_MS / 1000).toFixed(1)) }));
    }
    throw e;
  }
}

const PC_SCREENSHOT_TAG_RE = /<\s*pc_screenshot\b[^>]*\/\s*>|<\s*pc_screenshot\b[^>]*>\s*<\/\s*pc_screenshot\s*>|<\s*pc_screenshot\b[^>]*>/gi;

function stripPcScreenshotTags(raw) {
  let found = false;
  const text = String(raw || '').replace(PC_SCREENSHOT_TAG_RE, () => {
    found = true;
    return '';
  });
  return { text, found };
}

function cleanAnswer(raw) {
  let answer = String(raw || '');
  // Dusunme blogu ve Gemma 4 kanal kalintilari.
  answer = answer.replace(/[\s\S]*?<\/think>/g, '');
  answer = answer.replace(/<\|channel>[\s\S]*?<channel\|>/g, '');
  answer = answer.replace(/<\|channel>\w*\s*/gi, '');
  answer = answer.replace(/<\/?(?:think|turn|channel)\|?>/g, '').replace(/<\|(?:think|turn|channel)>/g, '');
  // Modelin metin olarak yazdigi arac etiketlerini cevaptan temizle.
  answer = stripPcScreenshotTags(answer).text;
  // Cevap "." ile baslarsa tetikleyiciyi tekrar calistirmasin.
  return answer.replace(/^[\s.]+/, '').trim();
}

// Bazi model cevaplari arac cagrisi yerine <pc_screenshot /> etiketini metin olarak yazar.
// Bu etiketi gercek bir arac cagrisina cevir; etiketin kendisini cevaptan kaldir.
export function extractInlinePcCalls(raw) {
  const stripped = stripPcScreenshotTags(raw);
  const text = stripped.text.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  return { text, calls: stripped.found ? [{ name: 'pc_screenshot', args: {} }] : [] };
}

function normWords(text) {
  return new Set(
    String(text || '')
      .toLocaleLowerCase('tr-TR')
      .replace(/[^a-zçğıöşü0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2)
  );
}

// Yeni cevap son cevaplarin kopyasi/kalibi mi? Oyleyse bir kez farkli yazmasi istenir.
function isRepeatedAnswer(answer, history) {
  const recent = history
    .filter((m) => m.role === 'assistant')
    .slice(-6)
    .map((m) => String(m.content || ''));
  if (!recent.length) return false;
  const norm = (s) => String(s || '').toLocaleLowerCase('tr-TR').replace(/[^a-zçğıöşü0-9]/g, '');
  const a = norm(answer);
  if (!a) return false;
  if (recent.some((r) => norm(r) === a)) return true;
  const aw = normWords(answer);
  for (const r of recent.slice(-3)) {
    const rw = normWords(r);
    if (!rw.size || !aw.size) continue;
    let inter = 0;
    for (const w of aw) if (rw.has(w)) inter++;
    if (inter / (aw.size + rw.size - inter) >= 0.7) return true;
  }
  const low = (s) => String(s || '').trim().toLocaleLowerCase('tr-TR');
  if (low(answer).startsWith('aşkım') && recent.slice(-4).filter((r) => low(r).startsWith('aşkım')).length >= 3) return true;
  const love = (s) => /seni (çok )?seviyorum/.test(low(s));
  if (love(answer) && recent.slice(-4).filter(love).length >= 2) return true;
  return false;
}

// Modelin istedigi araci calistirir. Bilgisayar araclari yalnizca self chat'te aciktir.
async function runTool(name, args, ctx) {
  const { jid, userText, allowPc, screenshots } = ctx;
  const query = String(args.query || userText);
  if (name === 'web_search') {
    try {
      return await runWebTool(query);
    } catch {
      return T('tools.webFailed');
    }
  }
  if (name === 'recall_memory') return recallArchive(jid, query, await related(jid, query));
  if (name === 'pc_run') {
    if (!PC_TOOLS_ENABLED) return T('tools.pcDisabled');
    if (!allowPc) return T('tools.ownerOnly');
    return runPcCommand(args.command);
  }
  if (name === 'pc_screenshot') {
    if (!PC_TOOLS_ENABLED) return T('tools.pcDisabled');
    if (!allowPc) return T('tools.ownerOnly');
    const shot = await takePcScreenshot();
    if (!shot.file) return shot.error || T('tools.screenshotDefaultFailed');
    screenshots.push(shot.file);
    return T('tools.screenshotTaken');
  }
  return T('tools.unknownTool', { name });
}

// isOwnerMessage: OP sohbetinde mesaji hesap sahibi kendi telefonundan yazdi (self chat'teki sahip modu).
async function askLLMInner(jid, pushName, userText, ids, isSelfChat, imageDataUrl, isOwnerMessage = false) {
  const startedAt = Date.now();
  let usedTokens = 0;
  const timings = [];
  const isOp = !isSelfChat && isOpUser(ids);
  const isOwner = isOwnerMessage && isOp;
  const isOpTurn = isOp && !isOwner;
  // Sahip turlari her zaman 400 token ve 8 tur kullanir; bilgisayar araclari ayrica enablePcTools ister.
  const ownerTurn = isSelfChat || isOwner;
  const allowPc = ownerTurn && PC_TOOLS_ENABLED;
  const slotKey = contactSlotKey(ids, isSelfChat);
  await useContactSlot(slotKey);
  const slotMs = Date.now() - startedAt;
  // Hatalı veya yarım kalmış bir üretimi başka bir sohbet için diske yazma.
  slotDirty = false;
  activeSlotKey = null;
  const history = store.history(jid);
  const systemContent = buildSystemContent(pushName, ids, isSelfChat);
  // OP sohbetinde her mesaj yazan kisiyle etiketlenir; model sahip ile OP kisiyi karistirmasin.
  const labeledText = isOp ? (isOwner ? `[${OWNER_LABEL}]: ${userText}` : `[${OP_NAME}]: ${userText}`) : userText;
  const recallStarted = Date.now();
  const recallText = isOpTurn ? await autoRecallText(jid, userText, history.length) : '';
  const recallMs = Date.now() - recallStarted;
  // config.json'daki opTurnNote (varsa) OP kisinin her mesajina eklenir; yoksa texts.defaultOpTurnNote kullanilir.
  const opTurnNote = CONFIG.opTurnNote || T('defaultOpTurnNote', { op: OP_NAME, owner: OWNER_NAME, ownerLabel: OWNER_LABEL });
  const styleNote = isOpTurn ? `\n\n${opTurnNote}` : '';
  const userContent =
    (recallText
      ? `${labeledText}\n\n${fill(T('recallBlock'), { recall: recallText })}`
      : labeledText) + styleNote;
  const userMessage = imageDataUrl
    ? { role: 'user', content: [{ type: 'image_url', image_url: { url: imageDataUrl } }, { type: 'text', text: userContent }] }
    : { role: 'user', content: userContent };
  const messages = [
    { role: 'system', content: systemContent },
    ...toModelMessages(history, isOp),
    userMessage,
  ];

  let answer = '';
  let firstTokenMs = null;
  let retriedRepeat = false;
  let retriedPcTag = false;
  const screenshots = [];
  // Self chat'te ve sahibin kendi mesajlarinda bilgisayar araclari birden fazla adim gerektirebilir; digerlerinde 3 tur yeterli.
  const maxRounds = ownerTurn ? 8 : 3;
  try {
    for (let round = 0; round < maxRounds; round++) {
      const requestAt = Date.now();
      const data = await callLLM(
        messages,
        isOp,
        ownerTurn ? 400 : CONFIG.maxReplyTokens,
        true,
        retriedRepeat ? { temperature: 1.05, frequency_penalty: 0.5 } : undefined,
        isSelfChat
      );
      modelReady = true;
      timings.push(data.timings);
      usedTokens += data.usage?.completion_tokens || 0;
      const msg = data.choices?.[0]?.message || {};
      let calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      let contentForHistory = msg.content || '';
      if (!calls.length) {
        const inline = extractInlinePcCalls(contentForHistory);
        contentForHistory = inline.text;
        if (inline.calls.length && allowPc && screenshots.length === 0) {
          calls = inline.calls.map((call, index) => ({
            id: `inline_${round}_${index}`,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          }));
        } else if (inline.calls.length && isOpTurn) {
          // Sema mesajinda bilgisayar araci etiketi yazilamaz.
          if (!retriedPcTag && round < maxRounds - 1) {
            retriedPcTag = true;
            messages.push({ role: 'assistant', content: contentForHistory });
            messages.push({ role: 'user', content: T('pcTagRetry') });
            continue;
          }
          contentForHistory = T('replies.pcNotAvailable');
        }
      }

      // Model arac istediyse calistir, sonucu modele ver ve tekrar sor.
      if (calls.length && round < maxRounds - 1) {
        messages.push({ role: 'assistant', content: contentForHistory, tool_calls: calls });
        for (const c of calls) {
          const name = c.function?.name || '';
          let args = {};
          try {
            const parsed = JSON.parse(c.function?.arguments || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
          } catch {}
          const result = await runTool(name, args, { jid, userText, allowPc, screenshots });
          const detail = name === 'pc_run' ? String(args.command || '') : String(args.query || userText);
          log(
            T('logs.tool', {
              name,
              detail: detail.replace(/\s+/g, ' ').slice(0, 160),
              result: result.slice(0, 120).replace(/\n/g, ' | '),
            })
          );
          messages.push({ role: 'tool', tool_call_id: c.id, content: result });
        }
        continue;
      }

      firstTokenMs = data.firstTextAt == null ? null : data.firstTextAt - requestAt;
      answer = cleanAnswer(contentForHistory);
      if (isOpTurn && !retriedRepeat && answer && isRepeatedAnswer(answer, history)) {
        retriedRepeat = true;
        messages.push({ role: 'assistant', content: answer });
        messages.push({
          role: 'user',
          content: T('repeatRetry', { op: OP_NAME, owner: OWNER_NAME, ownerLabel: OWNER_LABEL }),
        });
        continue;
      }
      break;
    }
  } catch (e) {
    // Hata olursa alinan ekran goruntusu dosyalari temp'te kalmasin.
    removeFiles(screenshots);
    screenshots.length = 0;
    throw e;
  }

  const turn = [{ role: 'user', content: labeledText }, { role: 'assistant', content: answer }];
  history.push(...turn);
  // Tam turlar halinde toplu kırp. Sonraki mesajların ortak önekini koru.
  const normalLimit = Number.isInteger(CONFIG.maxHistoryMessages) ? Math.max(0, CONFIG.maxHistoryMessages) : 8;
  const maxHist = isOp ? Math.max(2, Number(CONFIG.opMaxHistoryMessages) || normalLimit) : normalLimit;
  const lowHist = isOp
    ? Math.min(maxHist, Math.max(normalLimit, maxHist - (Number(CONFIG.opTrimBatch) || 10)))
    : Math.min(maxHist, Math.max(2, maxHist - 2));
  const removed = history.length > maxHist ? history.splice(0, 2 * Math.ceil((history.length - lowHist) / 2)) : [];
  try {
    store.append(jid, slotKey, turn, history, isOp ? removed : []);
  } catch (e) {
    log(T('logs.memorySaveFailed', { file: 'memory.sqlite', error: e.message }));
    removeFiles(screenshots);
    throw e;
  }
  log(T('logs.reply', { seconds: ((Date.now() - startedAt) / 1000).toFixed(1), tokens: usedTokens, chars: answer.length }));
  const summarize = isOp && store.pendingCount(slotKey) >= (CONFIG.opSummaryBatch || 10);
  // Her cevaptan sonra onbellekteki son turu hazirla: sonraki mesaj onceki cevabi yeniden islemesin.
  scheduleMaintenance(slotKey, history, {
    prefetch: true, summarize, isOp, pushName, ids, isSelfChat,
  });
  return { text: answer, screenshots, metrics: { ...modelMetrics(timings, slotMs), firstTokenMs, recallMs } };
}

function modelMetrics(timings, slotMs) {
  const has = field => timings.every(t => Number.isFinite(t?.[field]));
  const sum = field => has(field) ? timings.reduce((total, t) => total + t[field], 0) : null;
  const predictedMs = sum('predicted_ms');
  // llama.cpp ilk tokenı istem süresinde sayabilir. Sunucunun hızlarını üretim
  // süreleriyle ağırlıklandır, predicted_n / predicted_ms kısa cevapları şişirir.
  const rate = predictedMs > 0 && has('predicted_per_second')
    ? timings.reduce((total, t) => total + t.predicted_per_second * t.predicted_ms, 0) / predictedMs
    : null;
  return {
    modelId: profiles.active.id,
    requests: timings.length,
    slotMs,
    promptMs: sum('prompt_ms'),
    predictedMs,
    tokensPerSecond: rate === null ? null : Number(rate.toFixed(2)),
    cachedTokens: sum('cache_n'),
    promptTokens: sum('prompt_n'),
  };
}

// Sohbet kuyruklari ayri calisir; LLM turu tek slotlu sunucuyu korumak icin siraya girer.
export function askLLM(...args) {
  const enqueuedAt = Date.now();
  return runLlmTurn(async () => {
    const queueMs = Date.now() - enqueuedAt;
    semantic.pause(true);
    try {
      const result = await askLLMInner(...args);
      result.metrics.queueMs = queueMs;
      return result;
    } finally {
      semantic.pause(false);
    }
  });
}

function rememberSent(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  sentIds.add(id);
  if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
}

// Butun giden mesajlar ayni gonderim, alintilama ve hata akisini kullanir.
async function sendMessage(sock, jid, content, msg, errorKey) {
  try {
    const sent = await sock.sendMessage(jid, content, msg ? { quoted: msg } : undefined);
    rememberSent(sent);
    return true;
  } catch (e) {
    log(T(errorKey, { error: e?.message || e }));
    return false;
  }
}

async function reply(sock, jid, text, msg) {
  await sendMessage(sock, jid, { text }, msg, 'logs.messageSendFailed');
}

// Sohbet basina kuyruk: her sohbet kendi kuyrugunda islenir; ayni sohbete art arda gelen duz metinler birlestirilir.
const chatQueues = new Map();
let lastPerformance = null;

function getChatQueue(jid) {
  let st = chatQueues.get(jid);
  if (!st) {
    st = { queue: [], timer: null, running: false };
    chatQueues.set(jid, st);
  }
  return st;
}

function queuedMessages() {
  let count = 0;
  for (const st of chatQueues.values()) {
    for (const item of st.queue) count += item.jobs ? item.jobs.length : 1;
  }
  return count;
}

function scheduleChatQueue(jid, st) {
  if (!st.queue.length) return;
  const next = st.queue[0].readyAt;
  const delay = Math.max(0, next - Date.now());
  if (st.timer) clearTimeout(st.timer);
  st.timer = setTimeout(() => {
    st.timer = null;
    runChatQueue(jid, st);
  }, delay);
}

// Bekleyen eski mesajlari bekletmeden simdi islenebilir yapar (komut, gorsel ya da bos mesaj gelince).
function releaseQueued(st) {
  const now = Date.now();
  for (const item of st.queue) item.readyAt = Math.min(item.readyAt, now);
}

function enqueueChatJob(job) {
  const st = getChatQueue(job.jid);
  const now = Date.now();
  if (job.type === 'text') {
    const last = st.queue[st.queue.length - 1];
    if (last?.mergeable && last.readyAt > now && last.jobs[0].sender === job.sender &&
        last.jobs[0].isOwnerTurn === job.isOwnerTurn) {
      last.jobs.push(job);
      last.readyAt = Math.min(now + MERGE_DELAY_MS, last.jobs[0].receivedAt + 3 * MERGE_DELAY_MS);
      scheduleChatQueue(job.jid, st);
      return;
    }
    if (last?.mergeable) last.readyAt = now;
    st.queue.push({ type: 'llm', jobs: [job], mergeable: MERGE_DELAY_MS > 0, readyAt: now + MERGE_DELAY_MS });
    scheduleChatQueue(job.jid, st);
    return;
  }
  releaseQueued(st);
  if (job.type === 'command') st.queue.push({ type: 'command', job, readyAt: now });
  else if (job.type === 'empty') st.queue.push({ type: 'empty', job, readyAt: now });
  else st.queue.push({ type: 'llm', jobs: [job], mergeable: false, readyAt: now });
  scheduleChatQueue(job.jid, st);
}

async function runChatQueue(jid, st) {
  if (st.running) return;
  st.running = true;
  try {
    while (st.queue.length) {
      const first = st.queue[0];
      const wait = first.readyAt - Date.now();
      if (wait > 0) {
        scheduleChatQueue(jid, st);
        return;
      }
      st.queue.shift();
      try {
        await processChatItem(first);
      } catch (e) {
        log(T('logs.messageError', { error: e?.stack || e }));
      }
    }
  } finally {
    st.running = false;
    if (!st.queue.length) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      chatQueues.delete(jid);
    } else if (!st.timer) {
      scheduleChatQueue(jid, st);
    }
  }
}

async function processChatItem(item) {
  const job = item.jobs ? item.jobs[item.jobs.length - 1] : item.job;
  const { sock, jid, msg } = job;
  if (item.type === 'empty') {
    await reply(sock, jid, T('replies.empty'), msg);
    return;
  }
  if (item.type === 'command') {
    const answer = await runCommand(item.job.cmd, {
      jid,
      ids: item.job.ids,
      isSelfChat: item.job.isSelfChat,
      isOwnerTurn: item.job.isOwnerTurn,
    });
    if (answer != null) {
      log(T('logs.command', { command: item.job.content.slice(0, 60), result: answer.replace(/\s+/g, ' ').slice(0, 120) }));
      await reply(sock, jid, answer, msg);
    }
    return;
  }

  const jobs = item.jobs;
  if (jobs.length > 1) log(T('logs.merged', { count: jobs.length }));
  let content = jobs
    .map((j) => j.content)
    .filter(Boolean)
    .join('\n');
  if (!content) content = T('replies.defaultImagePrompt');

  let imageDataUrl = '';
  if (job.img) {
    try {
      const buf = await downloadMediaMessage(
        { key: job.msg.key, message: job.msgBody },
        'buffer',
        {},
        { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
      );
      if (buf && buf.length) imageDataUrl = `data:${job.img.mimetype || 'image/jpeg'};base64,${buf.toString('base64')}`;
    } catch (e) {
      log(T('logs.imageDownloadFailed', { error: e?.message || e }));
    }
  }

  await sock.sendPresenceUpdate('composing', jid).catch(() => {});

  let answer;
  let metrics;
  let screenshots = [];
  try {
    const res = await askLLM(jid, job.who, content, job.ids, job.isSelfChat, imageDataUrl, job.isOwnerMessage);
    answer = res?.text || '';
    metrics = res.metrics;
    screenshots = res?.screenshots || [];
  } catch (e) {
    log(T('logs.llmError', { error: e?.message || e }));
    answer = T('replies.llmFailed');
  }
  if (!answer && !screenshots.length) answer = T('replies.emptyAnswer');

  const sendingAt = Date.now();
  let captionSent = false;
  let imagesSent = 0;
  for (const file of screenshots) {
    try {
      const image = fs.readFileSync(file);
      // Caption sinirini asarsa cevabi ayri metin olarak gonder.
      const caption = !captionSent && answer && answer.length <= 1000 ? answer : undefined;
      const content = caption ? { image, caption } : { image };
      if (await sendMessage(sock, jid, content, msg, 'logs.screenshotSendFailed')) {
        imagesSent++;
        if (caption) captionSent = true;
      }
    } catch (e) {
      log(T('logs.screenshotSendFailed', { error: e?.message || e }));
    } finally {
      removeFiles([file]);
    }
  }
  if (!captionSent && (answer || imagesSent === 0)) await reply(sock, jid, answer || T('replies.emptyAnswer'), msg);
  if (metrics && metrics.modelId === profiles.active.id) {
    lastPerformance = { ...metrics, sendMs: Date.now() - sendingAt, totalMs: Date.now() - jobs[0].receivedAt };
    recentPerformance.push(lastPerformance);
    if (recentPerformance.length > 30) recentPerformance.shift();
    log('[perf]', JSON.stringify(lastPerformance));
  }
  await sock.sendPresenceUpdate('paused', jid).catch(() => {});
}

// Gelen mesaji filtreler ve sohbetin kuyruguna ekler; LLM cagrisi kuyrukta yapilir.
export async function handleMessage(sock, msg) {
  const receivedAt = Date.now();
  const key = msg.key || {};
  const jid = key.remoteJid;
  if (!jid) return;
  if (jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return;
  if (key.id && sentIds.has(key.id)) return;

  const isGroup = jid.endsWith('@g.us');
  if (isGroup && !CONFIG.replyInGroups) return;

  const msgBody = unwrapMessage(msg.message);
  const img = msgBody?.imageMessage;
  const text = extractText(msg.message);
  if (text == null && !img) return;
  const trimmed = (text || '').trim();
  if (!trimmed.startsWith('.')) return;

  const fromMe = !!key.fromMe;
  // Self chat yalnizca sohbetin JID'i kendi hesabimizsa sayilir; fromMe mesajlarda remoteJidAlt baska JID olabilir.
  const selfIds = [sock.user?.id, sock.user?.lid].map((x) => (x ? jidId(x) : '')).filter(Boolean);
  const isSelfChat = selfIds.includes(jidId(jid));

  const opChatIdList = Array.isArray(CONFIG.opChatIds) ? CONFIG.opChatIds : Array.isArray(CONFIG.semaChatIds) ? CONFIG.semaChatIds : [];
  const isOpChat = !isSelfChat && (opChatIdList.includes(jidId(jid)) || (key.remoteJidAlt && opChatIdList.includes(jidId(key.remoteJidAlt))));
  // OP sohbeti: PN ve LID'den hangisiyle gelirse gelsin ayni kisi ve ayni slot kullanilir.
  const ids = isOpChat ? [...opChatIdList] : [jidId(jid), ...(key.remoteJidAlt ? [jidId(key.remoteJidAlt)] : [])];
  // OP sohbetinde sahip kendi telefonundan '.' ile yazarsa sahip modu calisir.
  const isOwnerMessage = fromMe && isOpChat;

  // Botun kendisi ve kullanicinin baska sohbetlerde yazdigi mesajlar tetiklemez.
  if (fromMe && !isSelfChat && !isOpChat) return;
  if (fromMe && isSelfChat && !CONFIG.replyToSelfChat) return;

  if (!isSelfChat && Array.isArray(CONFIG.allowedIds) && CONFIG.allowedIds.length > 0) {
    if (!ids.some((id) => CONFIG.allowedIds.includes(id))) {
      return;
    }
  }

  const sender = isGroup ? (key.participant || msg.participant || key.id || msg) : jid;
  if (alreadyReceived(key, sender)) return;
  adminJidSlots.set(jid, contactSlotKey(ids, isSelfChat));
  const content = trimmed.slice(1).trim();
  const who = isOwnerMessage ? OWNER_LABEL : msg.pushName || jidId(jid);
  log(
    T('logs.message', {
      who,
      tag: isOwnerMessage ? T('logs.opChatTag', { name: OP_NAME }) : '',
      ids: ids.join(', '),
      content: content ? content.slice(0, 100) : T('logs.emptyContent'),
      suffix: img ? T('logs.imageSuffix') : '',
    })
  );

  const job = {
    receivedAt,
    sender,
    sock,
    msg,
    jid,
    msgBody,
    img,
    content,
    who,
    ids,
    isSelfChat,
    isOwnerMessage,
    isOwnerTurn: isSelfChat || isOwnerMessage,
  };

  if (!content && !img) {
    enqueueChatJob({ ...job, type: 'empty' });
    return;
  }

  const cmd = parseCommand(content);
  if (cmd) {
    enqueueChatJob({ ...job, type: 'command', cmd });
    return;
  }

  cancelMaintenance();
  enqueueChatJob({ ...job, type: img ? 'image' : 'text' });
}

function adminStatus() {
  const database = store.stats();
  return {
    database,
    cache: { ...kv, enabled: profiles.active.cache, dirty: slotDirty, busy: !!maintenance },
    recentPerformance,
    system: systemMetrics(),
    performance: summarize(recentPerformance),
    semantic: semantic.status,
    activeModel: profiles.active.id,
    whatsappConnected: waConnected,
    whatsappAccount: waAccount,
    model: profiles.active.model,
    serverUrl: profiles.active.serverUrl,
    modelReady,
    activeSlot: activeSlotKey || '',
    queuedMessages: queuedMessages(),
    lastPerformance,
    pcToolsEnabled: PC_TOOLS_ENABLED,
    replyInGroups: CONFIG.replyInGroups === true,
    memoryChats: database.recentChats,
    archiveChats: database.chats,
    uptimeSeconds: Math.floor(process.uptime()),
  };
}

function modelList() {
  return { profiles: profiles.list(), active: profiles.active.id };
}

export async function manageModel(action, data) {
  if (action === 'discover') return profiles.discover(data.serverUrl);
  if (action === 'check') return profiles.check(profiles.find(data.id));
  return runLlmTurn(async () => {
    if (action === 'save') profiles.save(data);
    else if (action === 'remove') profiles.remove(data.id);
    else if (action === 'activate' || action === 'reset') {
      const target = profiles.find(data.id);
      if (action === 'activate') await profiles.check(target);
      else if (target.id !== profiles.active.id) throw modelError('modelLocked', 409);
      cancelMaintenance();
      await slotChain;
      clearTimeout(retryWarmup);
      if (action === 'activate') {
        if (slotDirty && activeSlotKey) await saveSlotFile(slotFileName(activeSlotKey), activeSlotKey);
        profiles.select(target);
        tag = cacheTag(target);
        recentPerformance.length = 0;
        lastPerformance = null;
      } else {
        purgeFiles();
      }
      activeSlotKey = null;
      slotDirty = false;
      modelReady = false;
      for (const key of Object.keys(kv)) kv[key] = 0;
    } else throw modelError('badModel');
    return modelList();
  });
}

function adminSlotKeyFor(jid) {
  if (adminJidSlots.has(jid)) return adminJidSlots.get(jid);
  const saved = store.chat(jid)?.slot;
  if (saved) return saved;
  const id = jidId(jid);
  if ([waAccount, waLid].filter(Boolean).some((x) => jidId(x) === id)) return 'self';
  const opChatIdList = Array.isArray(CONFIG.opChatIds) ? CONFIG.opChatIds : Array.isArray(CONFIG.semaChatIds) ? CONFIG.semaChatIds : [];
  if (opChatIdList.includes(id)) return contactSlotKey(opChatIdList, false);
  return contactSlotKey([id], false);
}

// Yonetim arayuzunden sohbet hafizasi silme: hafiza, arsiv, ozet ve slot onbellegi.
export async function clearChatFromAdmin(jid) {
  const slotKey = adminSlotKeyFor(jid);
  await clearChatBySlotKey(jid, slotKey);
  adminJidSlots.delete(jid);
  log(T('logs.adminChatCleared', { jid }));
}

// Yonetim arayuzunden botu yeniden baslatir. systemd/launchd servisi kendisi yeniden baslatir;
// elle calistirildiysa ayni komutla yeni bir surec baslatilir ve eski surec kapanir.
function restartBot() {
  if (restartInProgress) return;
  restartInProgress = true;
  log(T('logs.adminRestarting'));
  const managed = Boolean(process.env.INVOCATION_ID || process.env.JOURNAL_STREAM || process.env.XPC_SERVICE_NAME);
  setTimeout(async () => {
    if (managed) {
      // ai-wa-api.service Restart=on-failure kullanir; sifirdan farkli cikis kodu yeniden baslatir.
      process.exit(1);
      return;
    }
    try {
      if (adminHandle) await adminHandle.stop();
    } catch {}
    try {
      if (ftpHandle) await ftpHandle.stop();
    } catch {}
    try {
      const child = spawn(process.execPath, process.argv.slice(1), {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      let failed = false;
      child.once('error', (e) => {
        failed = true;
        log(T('logs.adminRestartFailed', { error: e?.message || e }));
      });
      child.unref();
      setTimeout(() => {
        if (!failed) {
          process.exit(0);
          return;
        }
        restartInProgress = false;
        adminHandle = startAdmin();
      }, 300);
    } catch (e) {
      log(T('logs.adminRestartFailed', { error: e?.message || e }));
      restartInProgress = false;
      adminHandle = startAdmin();
    }
  }, 400);
}

// Yonetim arayuzunu baslatir; kapaliysa ya da token bossa sunucu acilmaz.
export function startAdmin() {
  if (!ADMIN_ENABLED) return null;
  if (!ADMIN_TOKEN) {
    log(T('logs.adminNoToken'));
    return null;
  }
  const terminal = createTerminal();
  const ftpPassword = String(CONFIG.ftpPassword || '').trim();
  if (!ftpPassword) log('[ftp] ftpPassword bos (config.json icinde doldur); FTP baslamaz.');
  else if (ftpPassword === ADMIN_TOKEN) log('[ftp] ftpPassword panel adminToken ile ayni; ayri bir sifre kullan.');
  let ftpTls = null;
  if (CONFIG.ftpTls !== false) {
    try {
      ftpTls = loadFtpTls({ dir: path.join(ROOT, 'ftp-tls') });
    } catch (e) {
      log('[ftp] TLS sertifikasi hazirlanamadi, FTP TLS olmadan calisacak:', e?.message || e);
    }
  }
  ftpHandle = createFtpServer({
    host: String(CONFIG.ftpHost || '').trim() || '0.0.0.0',
    port: Number.isInteger(Number(CONFIG.ftpPort)) && Number(CONFIG.ftpPort) >= 1 && Number(CONFIG.ftpPort) <= 65535 ? Number(CONFIG.ftpPort) : 2121,
    username: String(CONFIG.ftpUser || '').trim() || 'admin',
    password: ftpPassword,
    tls: ftpTls ? { key: ftpTls.key, cert: ftpTls.cert, requireTls: CONFIG.ftpRequireTls !== false } : null,
    settingsFile: path.join(ROOT, 'ftp-settings.json'),
    runFile: (filePath, opts) => terminal.runFile(filePath, opts),
    log: (...parts) => log('[ftp]', ...parts),
  });
  adminHandle = startAdminServer({
    port: ADMIN_PORT,
    host: ADMIN_HOST,
    token: ADMIN_TOKEN,
    configPath: path.join(ROOT, 'config.json'),
    logFile: path.join(ROOT, LOG_FILE),
    getStatus: adminStatus,
    getChats: () => store.chats(),
    searchMemory: args => store.search(args),
    semanticSearch: args => semantic.search({ ...args, limit: 40, threshold: 0.32, timeout: 5000 }),
    backups,
    getModels: modelList,
    manageModel,
    clearChat: clearChatFromAdmin,
    restartBot,
    onLog: (key, vars) => log(T(key, vars)),
    terminal,
    ftp: ftpHandle,
  });
  return adminHandle;
}

async function start() {
  const now = Date.now();
  if (now - lastStart < 3000) return;
  lastStart = now;

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      qrcode.generate(qr, { small: true });
      QRCode.toFile(QR_FILE, qr, { width: 420, margin: 2 }).catch(() => {});
      log(T('logs.qrReady'));
    }
    if (connection === 'open') {
      waConnected = true;
      waAccount = sock.user?.id || '';
      waLid = sock.user?.lid || '';
      log(T('logs.connected', { account: sock.user?.id || '?' }));
      try {
        fs.unlinkSync(QR_FILE);
      } catch {}
    }
    if (connection === 'close') {
      waConnected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log(T('logs.loggedOut'));
      } else {
        log(T('logs.connectionClosed', { code }));
        setTimeout(() => {
          start().catch((e) => log(T('logs.reconnectError', { error: e?.message || e })));
        }, 5000);
      }
    }
  });

  sock.ev.on('messages.upsert', (ev) => {
    if (ev.type !== 'notify') return;
    for (const msg of ev.messages) {
      handleMessage(sock, msg).catch((e) => log(T('logs.messageError', { error: e?.stack || e })));
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.on('uncaughtException', (e) => log(T('logs.uncaughtError', { error: e?.stack || e })));
  process.on('unhandledRejection', (e) => log(T('logs.unhandledRejection', { error: e?.stack || e })));
  log(T('logs.start', { model: profiles.active.model }));
  for (const line of configNotices()) log(line);
  semantic.start();
  void backups.start();
  startAdmin();
  if (ftpHandle && CONFIG.ftpEnabled !== false) {
    ftpHandle.start().catch((e) => log('[ftp] FTP baslatilamadi:', e?.message || e));
  }
  runSlotOp(prepareModel).catch(() => {});
  start().catch((e) => {
    log(T('logs.startupError', { error: e?.stack || e }));
    process.exit(1);
  });
}
