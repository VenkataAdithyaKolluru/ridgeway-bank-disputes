import { defineConfig, devices } from '@playwright/test';

// End-to-end tests use ports 8091 and 5174 so they can run beside a developer's 8080/5173 session.
// They run the real API (in-process engine, in-memory PGlite, stub LLM) and the Vite app.
// CONFIDENCE_THRESHOLD=0.99 routes every case through H1 so the analyst confirmation is exercised.
const apiEnv = {
  APPROVAL_TOKEN_SECRET: 'e2e-only-secret-e2e-only-secret-000000',
  LLM_PRIMARY_PROVIDER: 'stub',
  LLM_SECONDARY_PROVIDER: 'stub',
  CONFIDENCE_THRESHOLD: '0.99',
  AT_RISK_WINDOW_HOURS: '2400',
  API_PORT: '8091',
  PGLITE_DIR: '', // always a fresh in-memory database, never the developer's .data/pg
  OBJECT_STORE_DIR: '.data/e2e-objects',
  FILING_STAGING_DIR: '.data/e2e-staging',
};

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: { baseURL: 'http://localhost:5174', trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop-1280', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'mobile-375', use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 740 }, isMobile: false }, grep: /@layout/ },
  ],
  webServer: [
    { command: 'npx tsx packages/api/src/main.ts', url: 'http://127.0.0.1:8091/v1/health', env: apiEnv, reuseExistingServer: false, timeout: 120_000 },
    { command: 'npm run dev -w @rw/web -- --port 5174', url: 'http://localhost:5174', env: { API_PROXY_TARGET: 'http://127.0.0.1:8091' }, reuseExistingServer: false, timeout: 120_000 },
  ],
});
