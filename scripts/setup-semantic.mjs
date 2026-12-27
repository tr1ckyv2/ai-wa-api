// Model downloads are explicit. No chat data or server configuration is read here.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../semantic-model/', import.meta.url));
const revision = '2c4055b12046f11709e9df2c122e59ffbdc2f900';
const base = 'https://huggingface.co/Xenova/paraphrase-multilingual-MiniLM-L12-v2/resolve/' + revision;
const files = {
  'tokenizer_config.json': '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2',
  'tokenizer.json': 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441',
  'onnx/model_quantized.onnx': '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc',
};

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

await mkdir(root, { recursive: true });
for (const [name, hash] of Object.entries(files)) {
  const file = path.join(root, path.basename(name));
  if (await digest(file).catch(() => '') === hash) continue;
  const tmp = file + '.' + randomUUID() + '.part';
  try {
    console.log('Downloading', name);
    await promisify(execFile)(process.platform === 'win32' ? 'curl.exe' : 'curl',
      ['-q', '--proto', '=https', '--fail', '--silent', '--show-error', '--location', '--retry', '2',
        '--max-time', '600', '--output', tmp, base + '/' + name]);
    if (await digest(tmp) !== hash) throw new Error('Checksum mismatch for ' + name);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
console.log('Multilingual MiniLM files verified. Restart the bot to start local indexing.');
