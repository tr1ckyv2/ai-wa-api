// FTP routes for the admin panel HTTP server.
import fs from 'node:fs';

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 512 * 1024) {
        const err = new Error('Request body is too large.');
        err.status = 413;
        err.code = 'bodyTooLarge';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function handleFtpRequest({ req, res, url, ftp, lang, readBody, sendJson, sendApiError }) {
  const body = readBody || readJsonBody;
  if (url.pathname === '/api/ftp/status' && req.method === 'GET') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    const rel = url.searchParams.get('path') || '/';
    sendJson(res, 200, { ok: true, ...ftp.status(rel) });
    return true;
  }
  if (url.pathname === '/api/ftp/settings' && req.method === 'POST') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    let input;
    try {
      input = JSON.parse(await body(req));
    } catch {
      sendJson(res, 400, { ok: false, error: 'Gecersiz istek.' });
      return true;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      sendJson(res, 400, { ok: false, error: 'Gecersiz istek.' });
      return true;
    }
    sendJson(res, 200, { ok: true, settings: ftp.updateSettings(input) });
    return true;
  }
  if (url.pathname === '/api/ftp/run' && req.method === 'POST') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    let input;
    try {
      input = JSON.parse(await body(req));
    } catch {
      sendJson(res, 400, { ok: false, error: 'Gecersiz istek.' });
      return true;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.path !== 'string' || !input.path.trim()) {
      sendJson(res, 400, { ok: false, error: 'Dosya yolu gerekli.' });
      return true;
    }
    try {
      const result = await ftp.run(input.path, typeof input.trusted === 'boolean' ? input.trusted : undefined);
      sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendJson(res, e?.status || 400, { ok: false, error: e?.message || 'Dosya calistirilamadi.' });
    }
    return true;
  }
  if ((url.pathname === '/api/ftp/mkdir' || url.pathname === '/api/ftp/rename') && req.method === 'POST') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    let input;
    try {
      input = JSON.parse(await body(req));
    } catch {
      sendApiError(res, 400, lang, 'bodyNotJson');
      return true;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      sendJson(res, 400, { ok: false, error: 'Gecersiz istek.' });
      return true;
    }
    try {
      if (url.pathname === '/api/ftp/mkdir') {
        if (typeof ftp.createFolder !== 'function') throw Object.assign(new Error('Klasor olusturma kullanilamiyor.'), { status: 501 });
        sendJson(res, 200, { ok: true, ...ftp.createFolder(input.path) });
      } else {
        if (typeof ftp.renamePath !== 'function') throw Object.assign(new Error('Yeniden adlandirma kullanilamiyor.'), { status: 501 });
        sendJson(res, 200, { ok: true, ...ftp.renamePath(input.path, input.name) });
      }
    } catch (e) {
      sendJson(res, e?.status || 400, { ok: false, error: e?.message || 'Islem basarisiz.' });
    }
    return true;
  }
  if (url.pathname === '/api/ftp/file' && req.method === 'PUT') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    const rel = url.searchParams.get('path') || '';
    try {
      const result = await ftp.uploadFromRequest(rel, req);
      sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      if (!res.headersSent) sendJson(res, e?.status || 400, { ok: false, error: e?.message || 'Yukleme basarisiz.' });
    }
    return true;
  }
  if (url.pathname === '/api/ftp/file' && req.method === 'DELETE') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    const rel = url.searchParams.get('path') || '';
    const recursive = url.searchParams.get('recursive') === '1';
    try {
      const result = recursive && typeof ftp.deletePath === 'function' ? ftp.deletePath(rel, true) : ftp.deleteFile(rel);
      sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendJson(res, e?.status || 400, { ok: false, error: e?.message || 'Dosya silinemedi.' });
    }
    return true;
  }
  if (url.pathname === '/api/ftp/download' && req.method === 'GET') {
    if (!ftp) {
      sendJson(res, 501, { ok: false, error: 'FTP kullanilamiyor.' });
      return true;
    }
    const rel = url.searchParams.get('path') || '';
    try {
      const info = ftp.downloadPath(rel);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(info.name)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      fs.createReadStream(info.absolute)
        .on('error', () => { try { res.destroy(); } catch {} })
        .pipe(res);
    } catch (e) {
      sendJson(res, e?.status || 400, { ok: false, error: e?.message || 'Dosya indirilemedi.' });
    }
    return true;
  }
  return false;
}
