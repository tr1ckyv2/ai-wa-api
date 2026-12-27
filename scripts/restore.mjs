import { fileURLToPath } from 'node:url';
import { restoreBackup } from '../backups.js';

try {
  await restoreBackup(fileURLToPath(new URL('../', import.meta.url)), process.argv[2]);
  console.log('Restored memory.sqlite. Start the bot and check the archive.');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
