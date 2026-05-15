import { defineConfig } from 'vite'
import basicSsl from '@vitejs/plugin-basic-ssl'

export default defineConfig({
  base: '/',

  plugins: [basicSsl()],

  server: {
    host: '0.0.0.0',
    port: 5173,
    https: true,

    hmr: {
      overlay: false,
      protocol: 'wss',
      host: 'localhost',
      port: 5173,
    },
  },

  build: {
    outDir: 'dist',
    assetsDir: 'assets',
  },
})