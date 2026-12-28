import { defineConfig, devices } from '@playwright/test';
import { MOBILE_LEGACY } from './tools/test-plan-map.ts';

/** Dev server port; E2E_PORT overrides it when 4173 is taken on a shared machine (as E2E_PROD_PORT does for the production config). */
const port = Number(process.env.E2E_PORT ?? 4173);

export default defineConfig({
  grep: process.env.CIV_E2E_SUITE === 'mobile' ? MOBILE_LEGACY : undefined,
  grepInvert: process.env.CIV_E2E_SUITE === 'desktop' ? MOBILE_LEGACY : undefined,
  testDir: './tests/browser',
  // Queue long files first. Each spec belongs to exactly one group, sharing the global worker cap.
  projects: [
    { name: 'canvas', testMatch: '**/performance.spec.ts' },
    // The first networkFixture() searches real AI games synchronously before opening the page.
    { name: 'city-network', testMatch: '**/city-network.spec.ts', timeout: 60_000 },
    { name: 'web', testIgnore: ['**/performance.spec.ts', '**/city-network.spec.ts'] },
  ],
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 900 },
  },
  webServer: {
    command: `npm run dev -- --host 127.0.0.1 --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
  },
});
