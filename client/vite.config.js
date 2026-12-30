import { defineConfig } from 'vite'
import basicSsl from '@vitejs/plugin-basic-ssl'

export default defineConfig({
  base: '/',

  plugins: [basicSsl()],

  server: {
    host: '0.0.0.0',
    port: 5173,
    https: true,

    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:4000',
        ws: true,
        changeOrigin: true,
      },
    },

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