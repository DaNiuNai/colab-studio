import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  main: { build: { externalizeDeps: false } },
  preload: {},
  renderer: { plugins: [react(), tailwind()] }
})
