// accounts.js — аутентификация без телефона.
// Логин вида  user:domain  (двоеточие, как в Matrix; НЕ email со «собакой»).
// Пароль хранится как scrypt-хеш с солью. Телефон/почта не требуются.
import { scryptSync, scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
const scryptP = promisify(scrypt);

const LOCALPART_RE = /^[a-z0-9_.-]{1,64}$/;

/** Проверка и разбор идентификатора user:domain. */
export function parseUserId(userId, expectedDomain) {
  if (typeof userId !== 'string' || !userId.includes(':')) {
    throw new Error('userId должен быть вида user:domain (например alice:example.org)');
  }
  const parts = userId.split(':');
  // Ровно две части (аудит К2: «alice:домен:1» проходил проверку домена и получал права админа «alice»).
  if (parts.length !== 2 || !/^[a-z0-9.-]{1,253}$/.test(parts[1])) {
    throw new Error('userId должен быть вида user:domain (например alice:example.org)');
  }
  const [localpart, domain] = parts;
  if (!LOCALPART_RE.test(localpart)) {
    throw new Error('Недопустимое имя: разрешены a-z, 0-9, точка, дефис, подчёркивание');
  }
  if (expectedDomain && domain !== expectedDomain) {
    throw new Error(`Домен ${domain} не обслуживается этим сервером (${expectedDomain})`);
  }
  return { localpart, domain };
}

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Пароль должен быть не короче 8 символов');
  }
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

export function verifyPassword(password, record) {
  if (!record?.salt || !record?.hash) return false;
  const hash = scryptSync(password, Buffer.from(record.salt, 'hex'), 64);
  const expected = Buffer.from(record.hash, 'hex');
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}

// Асинхронные варианты для обработчиков запросов (аудит 2026-09-19, средние сервера): синхронный scrypt
// на ~100 мс держал event loop — серия неверных паролей замораживала сервер для всех. Работа уходит в пул libuv.
export async function hashPasswordAsync(password) {
  if (typeof password !== 'string' || password.length < 8) throw new Error('Пароль должен быть не короче 8 символов');
  const salt = randomBytes(16);
  const hash = await scryptP(password, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}
export async function verifyPasswordAsync(password, record) {
  if (!record?.salt || !record?.hash || typeof password !== 'string') return false;
  const hash = await scryptP(password, Buffer.from(record.salt, 'hex'), 64);
  const expected = Buffer.from(record.hash, 'hex');
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}

export function newToken() {
  return randomBytes(32).toString('hex');
}
