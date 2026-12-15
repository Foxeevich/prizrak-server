// tls-cert.js — TLS-ключ и сертификат для stealth-транспорта и реле звонков.
// Аудит 2026-09-19 (К7): раньше ВСЕ серверы работали на одном ключе из архива (packages/transport/certs),
// и цензор узнавал реле по отпечатку сертификата. Теперь каждый сервер при первом запуске делает свою
// пару в <data>/tls (openssl, EC P-256, 10 лет), имя в сертификате — случайное. Встроенная пара —
// только запасной вариант, если openssl нет (например, Windows).
import { existsSync, mkdirSync, readFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', 'certs');

/** Создать (однажды) собственную пару в dir. Возвращает dir или null. */
export function ensureOwnCert(dir) {
  try {
    const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
    if (existsSync(key) && existsSync(cert)) return dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cn = randomBytes(5).toString('hex') + '.' + ['cdn', 'edge', 'static', 'media'][randomBytes(1)[0] % 4] + '.net';
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', key, '-out', cert, '-days', '3650', '-subj', '/CN=' + cn], { stdio: 'ignore', timeout: 20000 });
    try { chmodSync(key, 0o600); } catch {}
    return existsSync(key) && existsSync(cert) ? dir : null;
  } catch { return null; }
}

/** Пара для tls.createServer: собственная (PRIZRAK_TLS_DIR) или встроенная. */
export function tlsPair() {
  const own = process.env.PRIZRAK_TLS_DIR;
  for (const d of [own, BUNDLED]) {
    if (!d) continue;
    try { return { key: readFileSync(join(d, 'key.pem')), cert: readFileSync(join(d, 'cert.pem')) }; } catch {}
  }
  throw new Error('нет TLS-сертификата для реле: установите openssl или положите key.pem/cert.pem в ' + (own || BUNDLED));
}
