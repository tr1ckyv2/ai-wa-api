// Self-signed TLS certificate helper for the FTP server.
// Uses the system openssl binary once and caches key.pem/cert.pem in the given folder.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function localIpv4s() {
  const addrs = new Set(['127.0.0.1']);
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const info of list || []) {
        if (info && info.family === 'IPv4' && !info.internal) addrs.add(info.address);
      }
    }
  } catch {}
  return [...addrs];
}

function openssl(args) {
  return execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
}

function generate(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const configFile = path.join(dir, 'openssl.cnf');
  const san = ['DNS:localhost', ...localIpv4s().map((ip) => `IP:${ip}`)].join(',');
  const host = os.hostname() || 'localhost';
  fs.writeFileSync(
    configFile,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = ext',
      'prompt = no',
      '[dn]',
      `CN = ${host}`,
      'O = WhatsApp Asistan FTP',
      '[ext]',
      `subjectAltName = ${san}`,
      'basicConstraints = CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      '',
    ].join('\n'),
    'utf8',
  );
  try {
    openssl([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile, '-out', certFile,
      '-days', '3650', '-config', configFile,
    ]);
    try { fs.chmodSync(keyFile, 0o600); } catch {}
  } finally {
    try { fs.rmSync(configFile, { force: true }); } catch {}
  }
  return { keyFile, certFile };
}

export function loadFtpTls({ dir, forceNew = false } = {}) {
  if (!dir) throw new Error('TLS cert folder is required.');
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  let files;
  if (!forceNew && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    files = { keyFile: keyPath, certFile: certPath };
  } else {
    files = generate(dir);
  }
  const key = fs.readFileSync(files.keyFile, 'utf8');
  const cert = fs.readFileSync(files.certFile, 'utf8');
  return { key, cert, keyPath: files.keyFile, certPath: files.certFile };
}
