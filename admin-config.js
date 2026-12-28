// Validation for config.json updates from the admin panel.
export function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { key: 'configNotObject' };
  for (const key of ['model', 'serverUrl', 'adminToken', 'adminHost', 'ftpHost', 'ftpUser', 'ftpPassword']) {
    if (key in cfg && typeof cfg[key] !== 'string') return { key: 'keyMustBeString', vars: { key } };
  }
  if ('adminHost' in cfg && cfg.adminHost !== '') {
    const parts = cfg.adminHost.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) {
      return { key: 'adminHostInvalid' };
    }
  }
  for (const key of ['model', 'serverUrl']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) return { key: 'keyRequiredString', vars: { key } };
  }
  if ('owner' in cfg && (!cfg.owner || typeof cfg.owner !== 'object' || Array.isArray(cfg.owner))) {
    return { key: 'ownerMustBeObject' };
  }
  for (const key of ['allowedIds', 'opIds', 'opChatIds']) {
    if (key in cfg && !Array.isArray(cfg[key])) return { key: 'keyMustBeArray', vars: { key } };
  }
  for (const [key, min, max] of [['backupIntervalHours', 0, 168], ['backupKeep', 1, 90]]) {
    if (key in cfg && (!Number.isInteger(cfg[key]) || cfg[key] < min || cfg[key] > max)) return { key: 'badBackup' };
  }
  for (const key of ['semanticMemory', 'streamMetrics', 'adminEnabled', 'enablePcTools', 'replyInGroups', 'replyToSelfChat', 'ftpEnabled', 'ftpTls', 'ftpRequireTls']) {
    if (key in cfg && typeof cfg[key] !== 'boolean') return { key: 'keyMustBeBoolean', vars: { key } };
  }
  if ('adminPort' in cfg && !(Number.isInteger(cfg.adminPort) && cfg.adminPort >= 0 && cfg.adminPort <= 65535)) {
    return { key: 'adminPortInvalid' };
  }
  if ('ftpPort' in cfg && !(Number.isInteger(cfg.ftpPort) && cfg.ftpPort >= 1 && cfg.ftpPort <= 65535)) {
    return { key: 'ftpPortInvalid' };
  }
  if (cfg.adminEnabled === true && !String(cfg.adminToken || '').trim()) {
    return { key: 'adminTokenRequired' };
  }
  const ftpPassword = String(cfg.ftpPassword || '').trim();
  const adminToken = String(cfg.adminToken || '').trim();
  if (ftpPassword && adminToken && ftpPassword === adminToken) {
    return { key: 'ftpPasswordSameAsAdmin' };
  }
  return null;
}
