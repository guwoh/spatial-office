import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 47832,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:47831',
      '/ws': {
        target: 'ws://127.0.0.1:47831',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
