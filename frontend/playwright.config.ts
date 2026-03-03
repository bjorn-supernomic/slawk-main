import { defineConfig, devices } from '@playwright/test';

const baseUrl = process.env.BASE_URL || 'http://localhost:5173';
const frontendPort = parseInt(new URL(baseUrl).port || '5173', 10);
const backendServerCommand = process.env.PW_BACKEND_COMMAND || 'bun run dev';
const frontendServerCommand = process.env.PW_FRONTEND_COMMAND || 'bun run dev';

export default defineConfig({
  testDir: './tests',
  globalSetup: './tests/global-setup.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 1,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  timeout: 30_000,

  use: {
    baseURL: baseUrl,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  webServer: [
    {
      command: backendServerCommand,
      cwd: '../backend',
      port: 3000,
      reuseExistingServer: !process.env.CI,
      timeout: 15_000,
    },
    {
      command: frontendServerCommand,
      port: frontendPort,
      reuseExistingServer: !process.env.CI,
      timeout: 15_000,
    },
  ],
});
