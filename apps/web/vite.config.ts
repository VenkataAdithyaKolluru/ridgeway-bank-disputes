import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// API_PROXY_TARGET lets the end-to-end tests run their own API beside a developer's session.
const target = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react()],
  server: { host: true, port: 5173, strictPort: true, proxy: { '/v1': target } },
  preview: { host: true, port: 5173, strictPort: true, proxy: { '/v1': target } },
});
