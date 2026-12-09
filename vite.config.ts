import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

let port = process.env.PORT;
if (!port) {
  try { port = parseEnv(readFileSync('.env', 'utf8')).PORT; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
const backend = `ws://127.0.0.1:${port || 5231}`;

export default defineConfig({
  plugins: [react()],
  envDir: false,
  worker: { format: 'es' },
  server: {
    host: '127.0.0.1',
    proxy: { '/stream': { target: backend, ws: true }, '/api': { target: backend.replace('ws:', 'http:') } },
  },
  build: { outDir: 'dist/web' },
});
