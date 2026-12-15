// maintainer-key.mjs — откуда брать приватный ключ подписи обновлений (В14, аудит 2026-09-19).
// Порядок: PRIZRAK_UPDATE_KEY (64 hex) → PRIZRAK_UPDATE_KEY_FILE → ~/.prizrak-keys/update-maintainer.key
// (ВНЕ папки проекта: она подключена к агентным сессиям и попадает в бэкапы) → update-maintainer.key
// в корне проекта — работает, но с предупреждением: перенесите его.
//   mkdir -p ~/.prizrak-keys && mv update-maintainer.key ~/.prizrak-keys/ && chmod 600 ~/.prizrak-keys/update-maintainer.key
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function loadMaintainerKey(root, { quiet = false } = {}) {
  const tryFile = (p) => { try { return existsSync(p) ? readFileSync(p, 'utf8').trim() : ''; } catch { return ''; } };
  const candidates = [
    ['PRIZRAK_UPDATE_KEY', (process.env.PRIZRAK_UPDATE_KEY || '').trim()],
    ['PRIZRAK_UPDATE_KEY_FILE', process.env.PRIZRAK_UPDATE_KEY_FILE ? tryFile(process.env.PRIZRAK_UPDATE_KEY_FILE) : ''],
    ['~/.prizrak-keys/update-maintainer.key', tryFile(join(homedir(), '.prizrak-keys', 'update-maintainer.key'))],
    ['update-maintainer.key (в проекте)', tryFile(join(root, 'update-maintainer.key'))],
  ];
  for (const [src, hex] of candidates) {
    if (/^[0-9a-f]{64}$/i.test(hex)) {
      if (src.includes('в проекте') && !quiet) console.error('⚠️  Ключ подписи лежит в папке проекта. Перенесите: mkdir -p ~/.prizrak-keys && mv update-maintainer.key ~/.prizrak-keys/ && chmod 600 ~/.prizrak-keys/update-maintainer.key');
      return hex.toLowerCase();
    }
  }
  return '';
}
