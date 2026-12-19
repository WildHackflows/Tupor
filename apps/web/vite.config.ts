import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { precacheManifest } from './precache-plugin.js'

export default defineConfig({
  plugins: [vue(), precacheManifest()],
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:4310', changeOrigin: false } } },
  build: { outDir: 'dist', sourcemap: true, target: 'es2022' },
})
