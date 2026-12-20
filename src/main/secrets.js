'use strict';
// ============================================================================
// Secrets (WP5, ТЗ 4.3): API-ключи никогда не попадают в БД (решение схемы №2).
// Хранение — зашифрованный blob через Electron safeStorage (на Windows это
// DPAPI). Файл <userData>/secrets.json: { "<name>": "<base64 шифротекста>" }.
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');

let safeStorage = null;
let filePath = null;
let cache = null; // Map<name, string-шифротекст(base64)> — только шифротексты

function configure({ userDataDir }) {
  filePath = path.join(userDataDir, 'secrets.json');
  cache = null;
}

function getSafeStorage() {
  if (!safeStorage) {
    try {
      safeStorage = require('electron').safeStorage;
    } catch {
      safeStorage = null;
    }
  }
  return safeStorage;
}

function isEncryptionAvailable() {
  const ss = getSafeStorage();
  return !!ss && ss.isEncryptionAvailable();
}

function loadCache() {
  if (cache) return cache;
  cache = new Map();
  try {
    if (filePath && fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === 'string') cache.set(k, v);
        }
      }
    }
  } catch (e) {
    console.error('secrets: не удалось прочитать хранилище секретов:', e.message);
  }
  return cache;
}

function saveCache() {
  if (!filePath) throw new Error('secrets: не настроен (configure не вызван)');
  const obj = Object.fromEntries(cache || []);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

/**
 * Сохраняет секрет (шифрует через safeStorage/DPAPI).
 * @param {string} name имя ключа, напр. 'openrouter'
 * @param {string} value открытый текст (ключ API)
 */
function setSecret(name, value) {
  const ss = getSafeStorage();
  if (!ss || !ss.isEncryptionAvailable()) {
    throw new Error('Шифрование недоступно в этой ОС — ключи не могут быть сохранены безопасно');
  }
  const n = String(name || '').trim();
  const v = String(value ?? '');
  if (!n) throw new Error('Пустое имя секрета');
  if (v === '') {
    // Пустое значение = удаление (если ключ был)
    return deleteSecret(n);
  }
  const encrypted = ss.encryptString(v);
  loadCache().set(n, encrypted.toString('base64'));
  saveCache();
  return true;
}

/**
 * Читает секрет (расшифровка). Возвращает null, если ключа нет.
 * @param {string} name
 * @returns {string|null}
 */
function getSecret(name) {
  const n = String(name || '').trim();
  const blob = loadCache().get(n);
  if (!blob) return null;
  const ss = getSafeStorage();
  if (!ss || !ss.isEncryptionAvailable()) return null;
  try {
    return ss.decryptString(Buffer.from(blob, 'base64'));
  } catch (e) {
    console.error(`secrets: расшифровка «${n}» не удалась:`, e.message);
    return null;
  }
}

/** Удаляет секрет. */
function deleteSecret(name) {
  const n = String(name || '').trim();
  const c = loadCache();
  if (!c.has(n)) return false;
  c.delete(n);
  saveCache();
  return true;
}

/** Список имён секретов (без значений). */
function listSecrets() {
  return Array.from(loadCache().keys());
}

module.exports = {
  configure,
  isEncryptionAvailable,
  setSecret,
  getSecret,
  deleteSecret,
  listSecrets
};