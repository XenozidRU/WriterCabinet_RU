// ============================================================================
// Синхронизация схемы: эталон ..\schema_library.sql → app/schema/library.sql.
// Запуск: npm run sync-schema
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.resolve(root, '..', 'schema_library.sql');
const dst = path.join(root, 'schema', 'library.sql');

if (!fs.existsSync(src)) {
  console.error('Эталон схемы не найден:', src);
  process.exit(1);
}

fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.copyFileSync(src, dst);
console.log(`Схема синхронизирована:\n  ${src}\n  → ${dst}`);