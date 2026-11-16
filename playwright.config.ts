import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: 'http://localhost:8788' },
  webServer: {
    command: 'npx tsx packages/server/src/node.ts',
    url: 'http://localhost:8788/health',
    reuseExistingServer: false,
    env: { PORT: '8788', SWITCHMAN_DB: ':memory:', SWITCHMAN_STATIC: 'examples/demo', SWITCHMAN_ADMIN_KEY: 'test-admin' },
  },
});
