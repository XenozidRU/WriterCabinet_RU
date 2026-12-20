import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Интерфейс (renderer) собирается в dist/renderer;
// main-процесс (src/main) — чистый CommonJS, сборки не требует.
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  server: { port: 5173, strictPort: true },
  build: { outDir: '../../dist/renderer', emptyOutDir: true }
});