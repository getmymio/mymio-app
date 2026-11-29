import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';

// Prefer an installed browser on desktop checkouts; Linux CI can use Playwright Chromium.
const installedChannel = process.platform === 'win32'
  ? existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'chrome'
    : existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ? 'msedge' : undefined
  : undefined;

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    ...devices['Desktop Chrome'],
    channel: process.env.PLAYWRIGHT_CHANNEL || installedChannel,
    baseURL: 'http://127.0.0.1:3000',
    viewport: { width: 1512, height: 982 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: process.platform === 'win32' ? 'npm.cmd run dev' : 'npm run dev',
    url: 'http://127.0.0.1:3000',
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
