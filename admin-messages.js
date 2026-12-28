// Localized admin API messages and small HTTP response helpers.
export const ADMIN_MESSAGES = {
  en: {
    semanticUnavailable: 'Semantic search unavailable. Check the model and index status.',
    badBackup: 'Set backupIntervalHours to 0–168 and backupKeep to 1–90 (whole numbers).',
    backupFailed: 'Could not access or verify backups. Check available space and folder permissions.',
    badModel: 'Enter a name, an alias and a local HTTP(S) server URL without a path.',
    modelMissing: 'Profile not found.',
    modelLocked: 'Switch models before editing. Edit the default in Settings.',
    modelOffline: 'Cannot reach the model list on this server.',
    wrongAlias: 'The server does not list this alias.',
    invalidSearch: 'Enter a valid chat and a search under 257 characters.',
    forbiddenHost: 'Forbidden host.',
    notFound: 'Not found.',
    unauthorized: 'Unauthorized.',
    bodyTooLarge: 'Request body is too large.',
    invalidChatId: 'Invalid chat ID.',
    clearNotAvailable: 'Clearing chat memory is not available.',
    restartNotAvailable: 'Restarting is not available.',
    bodyNotJson: 'Body is not valid JSON.',
    serverError: 'Server error.',
    serverErrorDetail: 'Server error: {error}',
    configNotObject: 'Config must be a JSON object.',
    keyMustBeString: '"{key}" must be a string.',
    keyRequiredString: '"{key}" is required and must be a non-empty string.',
    ownerMustBeObject: '"owner" must be an object.',
    keyMustBeArray: '"{key}" must be an array.',
    keyMustBeBoolean: '"{key}" must be true or false.',
    adminPortInvalid: '"adminPort" must be an integer between 0 and 65535.',
    adminHostInvalid: '"adminHost" must be an IPv4 address (for example 127.0.0.1 or 192.168.1.198).',
    adminTokenRequired: '"adminToken" is required when "adminEnabled" is true.',
    ftpPortInvalid: '"ftpPort" must be an integer between 1 and 65535.',
    ftpPasswordSameAsAdmin: '"ftpPassword" must be different from "adminToken".',
  },
  tr: {
    semanticUnavailable: 'Anlam araması kullanılamıyor. Model ve dizin durumunu kontrol edin.',
    badBackup: 'backupIntervalHours için 0–168, backupKeep için 1–90 arasında tam sayı girin.',
    backupFailed: 'Yedeklere erişilemedi veya doğrulama başarısız. Boş alanı ve klasör izinlerini kontrol edin.',
    badModel: 'Ad, model takma adı ve yol içermeyen yerel HTTP(S) sunucu adresi girin.',
    modelMissing: 'Profil bulunamadı.',
    modelLocked: 'Önce başka bir modele geçin. Varsayılan profili Ayarlar bölümünden düzenleyin.',
    modelOffline: 'Sunucunun model listesine ulaşılamadı.',
    wrongAlias: 'Bu takma ad sunucunun model listesinde yok.',
    invalidSearch: 'Geçerli bir sohbet ve en fazla 256 karakterlik bir arama girin.',
    forbiddenHost: 'Bu Host başlığına izin verilmiyor.',
    notFound: 'Bulunamadı.',
    unauthorized: 'Yetkisiz.',
    bodyTooLarge: 'İstek gövdesi çok büyük.',
    invalidChatId: 'Geçersiz sohbet kimliği.',
    clearNotAvailable: 'Sohbet hafızasını silme kullanılamıyor.',
    restartNotAvailable: 'Yeniden başlatma kullanılamıyor.',
    bodyNotJson: 'Gövde geçerli JSON değil.',
    serverError: 'Sunucu hatası.',
    serverErrorDetail: 'Sunucu hatası: {error}',
    configNotObject: 'Ayar bir JSON nesnesi olmalı.',
    keyMustBeString: '"{key}" bir metin olmalı.',
    keyRequiredString: '"{key}" gerekli ve boş olmayan bir metin olmalı.',
    ownerMustBeObject: '"owner" bir nesne olmalı.',
    keyMustBeArray: '"{key}" bir dizi olmalı.',
    keyMustBeBoolean: '"{key}" true veya false olmalı.',
    adminPortInvalid: '"adminPort" 0 ile 65535 arasında bir tam sayı olmalı.',
    adminHostInvalid: '"adminHost" bir IPv4 adresi olmalı (örneğin 127.0.0.1 veya 192.168.1.198).',
    adminTokenRequired: '"adminEnabled" true ise "adminToken" gerekli.',
    ftpPortInvalid: '"ftpPort" 1 ile 65535 arasında bir tam sayı olmalı.',
    ftpPasswordSameAsAdmin: '"ftpPassword" değeri "adminToken" değerinden farklı olmalı.',
  },
};

export function adminText(lang, key, vars = {}) {
  const table = ADMIN_MESSAGES[lang] || ADMIN_MESSAGES.en;
  let text = table[key] || ADMIN_MESSAGES.en[key] || key;
  for (const [name, value] of Object.entries(vars)) {
    text = text.split(`{${name}}`).join(String(value ?? ''));
  }
  return text;
}

export function requestLang(req) {
  const explicit = String(req.headers['x-admin-lang'] || '').trim().toLowerCase();
  if (explicit) return explicit.startsWith('tr') ? 'tr' : 'en';
  const header = String(req.headers['accept-language'] || '').toLowerCase();
  const first = header.split(',')[0].trim();
  if (first.startsWith('tr')) return 'tr';
  if (first) return 'en';
  return header.split(',').some((part) => part.trim().startsWith('tr')) ? 'tr' : 'en';
}

export function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

export function sendApiError(res, status, lang, key, vars = {}, extraHeaders = {}) {
  const data = { ok: false, error: adminText(lang, key, vars), code: key };
  if (vars && Object.keys(vars).length) data.vars = vars;
  sendJson(res, status, data, extraHeaders);
}
