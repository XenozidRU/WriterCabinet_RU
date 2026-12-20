// ============================================================================
// Dev-режим: Vite (интерфейс с hot reload) + Electron (оболочка).
// Запуск: npm run dev
// ============================================================================

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = 'http://127.0.0.1:5173';

let viteExited = false;
let electronProc = null;

const viteJs = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const vite = spawn(process.execPath, [viteJs], { cwd: root, stdio: 'inherit' });

vite.on('exit', (code) => {
  viteExited = true;
  if (!electronProc) process.exit(code ?? 0);
});

// Ждём готовности dev-сервера (максимум ~60 с).
for (let i = 0; i < 120 && !viteExited; i++) {
  try {
    const r = await fetch(url);
    if (r.status < 500) break;
  } catch {
    /* сервер ещё поднимается */
  }
  await sleep(500);
}

if (viteExited) process.exit(1);

const electronBin = path.join(
  root,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron.cmd' : 'electron'
);

electronProc = spawn(electronBin, ['.'], {
  cwd: root,
  env: { ...process.env, VITE_DEV_SERVER_URL: url },
  stdio: 'inherit',
  shell: process.platform === 'win32'
});

electronProc.on('error', (e) => {
  console.error('Не удалось запустить Electron:', e.message);
  vite.kill();
  process.exit(1);
});

electronProc.on('exit', (code) => {
  vite.kill();
  process.exit(code ?? 0);
});