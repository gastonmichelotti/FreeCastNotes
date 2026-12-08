import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// The Hub serves this bundle with @fastify/static under /_static/ (see sync-hub/src/server.js),
// so production asset URLs must carry that prefix. The dev server keeps '/' so /:slug routes work.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/_static/' : '/',
  plugins: [react()],
  resolve: {
    // The editor reuses the app's Markdown converters from ../../src/lib; make sure any
    // shared import resolves to this package's single copy of React / TipTap.
    dedupe: ['react', 'react-dom', '@tiptap/react', '@tiptap/pm', '@tiptap/core'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5174,
    fs: {
      allow: [fileURLToPath(new URL('../..', import.meta.url))],
    },
    proxy: {
      '/api': 'http://localhost:8787',
    },
  },
  define: {
    'import.meta.env.VITE_HUB_URL': JSON.stringify(
      process.env.VITE_HUB_URL ?? ''
    ),
  },
}))
