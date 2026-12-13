import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';
import { twelveDataAdapter } from './server/twelveDataAdapter';

export default defineConfig(({ mode }) => {
  // Server-only env (no VITE_ prefix → never exposed to the browser bundle).
  const env = loadEnv(mode, process.cwd(), '');
  return {
    root: 'playground',
    publicDir: false,
    server: { host: '127.0.0.1', port: 5173, strictPort: true },
    preview: { host: '127.0.0.1', port: 4173, strictPort: true },
    plugins: [twelveDataAdapter(() => env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_API_KEY)],
    build: {
      outDir: resolve(__dirname, 'dist'),
      emptyOutDir: true,
      rollupOptions: {
        input: { main: resolve(__dirname, 'playground/index.html'), harness: resolve(__dirname, 'playground/harness.html') },
      },
    },
    test: {
      root: '.',
      include: ['tests/**/*.test.ts'],
      environment: 'node',
    },
  };
});
